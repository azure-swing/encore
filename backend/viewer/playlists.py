"""Multi-platform public playlist parser and local library matcher (zero login, zero extra deps).

Supports public playlists from:
  - NetEase Cloud Music (netease)  -- public v6/v3 web API
  - QQ Music (qq)                  -- public fcg_ucc_getcdinfo_byids_cp API
  - Kugou Music (kugou)            -- public mobilecdn special/song API (with m.kugou.com fallback)
  - Spotify (spotify)              -- public embed page __NEXT_DATA__ JSON (up to 100 tracks)
  - Apple Music (apple)            -- public playlist page serialized-server-data JSON

Matches remote tracks against Encore's local index using:
  - Level 1 (exact): proprietary header musicId == NetEase track id (netease only, when plugin present)
  - Level 2 (meta):  normalized title + overlapping artist + duration within 6s
  - Level 3 (fuzzy): core title + artist/missing-artist + duration within 3.5s
"""

from __future__ import annotations

from viewer.i18n import msg

import html as html_lib
import ipaddress
import json
import math
import re
import socket
import threading
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urljoin, urlparse

import httpx

from audio_decrypt import has_decryptor, is_common_audio_ext, read_proprietary_metadata

_DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)
NETEASE_HEADERS = {"User-Agent": _DEFAULT_UA, "Referer": "https://music.163.com/"}
QQ_HEADERS = {"User-Agent": _DEFAULT_UA, "Referer": "https://y.qq.com/"}
KUGOU_HEADERS = {"User-Agent": _DEFAULT_UA, "Referer": "https://m.kugou.com/"}
SPOTIFY_HEADERS = {"User-Agent": _DEFAULT_UA, "Accept-Language": "en-US,en;q=0.9"}
APPLE_HEADERS = {"User-Agent": _DEFAULT_UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"}

_DETAIL_URL = "https://music.163.com/api/v6/playlist/detail"
_SONGS_URL = "https://music.163.com/api/v3/song/detail"
_QQ_DETAIL_URL = "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg"
_KUGOU_SONGS_URL = "https://mobilecdn.kugou.com/api/v3/special/song"
_KUGOU_INFO_URL = "https://mobilecdn.kugou.com/api/v3/special/info"
_KUGOU_FALLBACK_URL = "https://m.kugou.com/plist/list/{special_id}?json=true"

_SHORT_HOSTS = {"163cn.tv", "163cn.link"}
_QQ_SHORT_HOSTS = {"c6.y.qq.com", "c.y.qq.com"}
_QQ_ALLOWED_DOMAINS = ("y.qq.com",)
_KUGOU_SHORT_HOSTS = {"t1.kugou.com", "t2.kugou.com", "t3.kugou.com", "t4.kugou.com"}
_KUGOU_ALLOWED_DOMAINS = ("kugou.com",)
_SPOTIFY_SHORT_HOSTS = {"spotify.link", "spoti.fi"}
_APPLE_ALLOWED_DOMAINS = ("music.apple.com",)

_MAX_REDIRECT_HOPS = 5
_REDIRECT_STATUS_CODES = frozenset({301, 302, 303, 307, 308})

DOMESTIC_SOURCES = frozenset({"netease", "qq", "kugou"})

_ncm_cache_lock = threading.Lock()
_ncm_id_cache: dict[str, tuple[int, str]] = {}  # path_str -> (mtime_ns, music_id)


def _extract_id_from_text(text: str) -> str | None:
    s = text.strip()
    if re.fullmatch(r"\d{4,20}", s):
        return s
    # Match query/fragment id=123456
    m = re.search(r"[?&#]id=(\d{4,20})", s)
    if m:
        return m.group(1)
    # Match path like /playlist/123456
    m2 = re.search(r"/playlist/(\d{4,20})", s)
    if m2:
        return m2.group(1)
    return None


def _extract_first_url(raw: str) -> str | None:
    m = re.search(r"https?://[^\s]+", raw or "")
    if not m:
        return None
    return m.group(0).rstrip(".,;，。；）》】'\"")


def _normalize_host(hostname: str | None) -> str:
    return (hostname or "").strip().rstrip(".").lower()


def _host_matches_allowlist(
    host: str,
    allowed_hosts: set[str] | frozenset[str],
    allowed_domains: tuple[str, ...] = (),
) -> bool:
    norm = _normalize_host(host)
    if not norm:
        return False
    if norm in allowed_hosts:
        return True
    for domain in allowed_domains:
        d = _normalize_host(domain)
        if d and (norm == d or norm.endswith("." + d)):
            return True
    return False


def _is_disallowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
        or not ip.is_global
    )


def _parse_ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    clean = host.split("%", 1)[0]
    try:
        return ipaddress.ip_address(clean)
    except ValueError:
        pass
    try:
        return ipaddress.IPv4Address(socket.inet_aton(clean))
    except OSError:
        return None


def _is_disallowed_hostname(host: str) -> bool:
    if not host:
        return True
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local"):
        return True
    ip = _parse_ip_literal(host)
    if ip is not None:
        return _is_disallowed_ip(ip)
    return False


def _validate_redirect_url(url: str, *, resolve_dns: bool) -> str:
    raw = (url or "").strip()
    if not raw or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("Invalid redirect URL")
    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Disallowed redirect URL scheme: {scheme or '<empty>'}")
    if "\\" in (parsed.netloc or ""):
        raise ValueError("Invalid redirect URL authority")
    host = _normalize_host(parsed.hostname)
    if _is_disallowed_hostname(host):
        raise ValueError(f"Disallowed redirect target host: {host or '<empty>'}")
    if resolve_dns and _parse_ip_literal(host) is None:
        port = parsed.port or (443 if scheme == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ValueError(f"Failed to resolve redirect target host: {host}") from exc
        if not infos:
            raise ValueError(f"No DNS records for redirect target host: {host}")
        for _family, _socktype, _proto, _canonname, sockaddr in infos:
            addr_str = str(sockaddr[0]).split("%", 1)[0]
            try:
                ip = ipaddress.ip_address(addr_str)
            except ValueError as exc:
                raise ValueError(f"Invalid resolved IP for host {host}: {addr_str}") from exc
            if _is_disallowed_ip(ip):
                raise ValueError(f"Redirect target resolves to disallowed IP: {addr_str}")
    return raw


def _sanitize_cover_url(url: str) -> str:
    raw = str(url or "").strip()
    if not raw or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return ""
    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return ""
    if "\\" in (parsed.netloc or ""):
        return ""
    host = _normalize_host(parsed.hostname)
    if _is_disallowed_hostname(host):
        return ""
    return raw


def _get_header_ci(headers: Any, name: str) -> str:
    if not headers:
        return ""
    val = headers.get(name)
    if val is not None:
        return str(val)
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v)
    return ""


def _probe_redirect_hop(client: httpx.Client, url: str) -> tuple[int, str]:
    resp = client.head(url)
    status = int(resp.status_code)
    location = _get_header_ci(resp.headers, "location")
    if status in (405, 501):
        with client.stream("GET", url) as stream_resp:
            status = int(stream_resp.status_code)
            location = _get_header_ci(stream_resp.headers, "location")
    return status, location


def _follow_redirect(url: str, headers: dict[str, str], proxy_url: str | None) -> str:
    proxy = (proxy_url or "").strip() or None
    resolve_dns = proxy is None
    current_url = _validate_redirect_url(url, resolve_dns=resolve_dns)
    with httpx.Client(
        headers=headers,
        timeout=12.0,
        follow_redirects=False,
        proxy=proxy,
        trust_env=False,
    ) as client:
        hops = 0
        while True:
            status, location = _probe_redirect_hop(client, current_url)
            if status in _REDIRECT_STATUS_CODES and location:
                if hops >= _MAX_REDIRECT_HOPS:
                    raise ValueError(f"Too many redirects (exceeded {_MAX_REDIRECT_HOPS} hops)")
                next_url = urljoin(current_url, location.strip())
                current_url = _validate_redirect_url(next_url, resolve_dns=resolve_dns)
                hops += 1
                continue
            return current_url


def detect_playlist_source(raw: str) -> str:
    """Detect playlist platform from a URL, URI, share snippet, or numeric ID."""
    s = (raw or "").strip()
    low = s.lower()
    if "music.apple.com" in low or re.search(r"\bpl\.[a-z0-9._-]{8,}", low):
        return "apple"
    if "open.spotify.com" in low or "spotify:playlist:" in low or "spotify.link" in low or "spoti.fi" in low:
        return "spotify"
    if "y.qq.com" in low or "qqmusic" in low or "disstid=" in low:
        return "qq"
    if "kugou.com" in low or "specialid=" in low:
        return "kugou"
    if "163.com" in low or "163cn.tv" in low or "163cn.link" in low or re.fullmatch(r"\d{4,20}", s):
        return "netease"
    raise ValueError(
        msg("api.playlists.001")
    )


def _extract_qq_playlist_id(raw: str, proxy_url: str | None = None) -> str:
    s = (raw or "").strip()
    if not s:
        raise ValueError(msg("api.playlists.002"))
    if re.fullmatch(r"\d{4,20}", s):
        return s
    candidates = [s]
    url = _extract_first_url(s)
    if url:
        host = _normalize_host(urlparse(url).hostname)
        if host in _QQ_SHORT_HOSTS or (
            _host_matches_allowlist(host, _QQ_SHORT_HOSTS, _QQ_ALLOWED_DOMAINS)
            and ("fcg_u_jump" in url or "base.fcgi" in url)
        ):
            try:
                candidates.insert(0, _follow_redirect(url, QQ_HEADERS, proxy_url))
            except Exception:
                pass
    for text in candidates:
        for pat in (
            r"[?&#](?:disstid|id)=(\d{4,20})",
            r"/playlist/(\d{4,20})",
            r"/playsquare/(\d{4,20})",
        ):
            m = re.search(pat, text)
            if m:
                return m.group(1)
    raise ValueError(msg("api.playlists.003"))


def fetch_qq_playlist(raw_url_or_id: str, proxy_url: str | None = None) -> dict[str, Any]:
    """Fetch track metadata of a public QQ Music playlist without login."""
    disstid = _extract_qq_playlist_id(raw_url_or_id, proxy_url=proxy_url)
    proxy = (proxy_url or "").strip() or None
    params = {
        "type": "1",
        "json": "1",
        "utf8": "1",
        "onlysong": "0",
        "disstid": disstid,
        "format": "json",
        "platform": "yqq.json",
        "g_tk": "5381",
    }
    with httpx.Client(headers=QQ_HEADERS, timeout=20.0, proxy=proxy, trust_env=False) as client:
        resp = client.get(_QQ_DETAIL_URL, params=params)
        if resp.status_code != 200:
            raise RuntimeError(msg("api.playlists.004", resp.status_code))
        data = _parse_json_or_jsonp(resp.text)

    if int(data.get("code") or 0) != 0:
        raise RuntimeError(msg("api.playlists.005", data.get('code')))
    cdlist = data.get("cdlist") or []
    if not cdlist or not isinstance(cdlist[0], dict):
        raise RuntimeError(msg("api.playlists.006"))
    pl = cdlist[0]
    name = html_lib.unescape(str(pl.get("dissname") or msg("api.playlists.007", disstid)).strip())
    cover_url = str(pl.get("logo") or pl.get("picurl") or "").strip()
    if cover_url.startswith("http://"):
        cover_url = "https://" + cover_url[7:]
    songlist = pl.get("songlist") or []
    if not songlist:
        raise RuntimeError(msg("api.playlists.008"))

    tracks: list[dict[str, Any]] = []
    for s in songlist:
        if not isinstance(s, dict):
            continue
        title = html_lib.unescape(str(s.get("name") or s.get("songname") or "").strip())
        if not title:
            continue
        singers = s.get("singer") or []
        artist = "/".join(html_lib.unescape(str(a.get("name") or "").strip()) for a in singers if isinstance(a, dict) and a.get("name"))
        album_obj = s.get("album")
        album = ""
        if isinstance(album_obj, dict):
            album = str(album_obj.get("name") or "").strip()
        else:
            album = str(s.get("albumname") or "").strip()
        dur_sec = float(s.get("interval") or 0.0)
        tracks.append({
            "source_id": str(s.get("mid") or s.get("songmid") or s.get("id") or s.get("songid") or ""),
            "title": title,
            "artist": artist,
            "album": html_lib.unescape(album),
            "duration_sec": round(dur_sec, 2) if dur_sec > 0 else 0.0,
        })

    return {
        "source": "qq",
        "source_id": disstid,
        "name": name,
        "cover_url": _sanitize_cover_url(cover_url),
        "total_count": max(int(pl.get("songnum") or 0), len(tracks)),
        "tracks": tracks,
    }


def _parse_json_or_jsonp(text: str) -> dict[str, Any]:
    s = (text or "").strip()
    if not s:
        return {}
    if s.startswith("{"):
        return json.loads(s)
    m = re.search(r"^[A-Za-z0-9_$.]+\((.*)\)\s*;?\s*$", s, re.S)
    if m:
        return json.loads(m.group(1))
    raise ValueError(msg("api.playlists.009"))


def _extract_kugou_special_id(raw: str, proxy_url: str | None = None) -> str:
    s = (raw or "").strip()
    if not s:
        raise ValueError(msg("api.playlists.010"))
    if re.fullmatch(r"\d{3,20}", s):
        return s
    candidates = [s]
    url = _extract_first_url(s)
    if url:
        host = _normalize_host(urlparse(url).hostname)
        if host in _KUGOU_SHORT_HOSTS or (
            _host_matches_allowlist(host, _KUGOU_SHORT_HOSTS, _KUGOU_ALLOWED_DOMAINS)
            and "/share/" in url
        ):
            try:
                candidates.insert(0, _follow_redirect(url, KUGOU_HEADERS, proxy_url))
            except Exception:
                pass
    for text in candidates:
        for pat in (
            r"[?&#]specialid=(\d{3,20})",
            r"/special/single/(\d{3,20})",
            r"/plist/list/(\d{3,20})",
            r"/songlist/(\d{3,20})",
        ):
            m = re.search(pat, text)
            if m:
                return m.group(1)
    raise ValueError(msg("api.playlists.011"))


def _split_kugou_filename(filename: str) -> tuple[str, str]:
    text = html_lib.unescape(str(filename or "").strip())
    if " - " in text:
        artist, title = text.split(" - ", 1)
        return artist.strip(), title.strip()
    return "", text


def fetch_kugou_playlist(raw_url_or_id: str, proxy_url: str | None = None) -> dict[str, Any]:
    """Fetch track metadata of a public Kugou Music playlist without login."""
    special_id = _extract_kugou_special_id(raw_url_or_id, proxy_url=proxy_url)
    proxy = (proxy_url or "").strip() or None
    name = msg("api.playlists.012", special_id)
    cover_url = ""
    raw_items: list[dict[str, Any]] = []
    total_reported = 0

    with httpx.Client(headers=KUGOU_HEADERS, timeout=20.0, proxy=proxy, trust_env=False) as client:
        try:
            info_resp = client.get(_KUGOU_INFO_URL, params={"specialid": special_id})
            if info_resp.status_code == 200:
                info_obj = (info_resp.json().get("data") or {})
                if isinstance(info_obj, dict):
                    name = str(info_obj.get("specialname") or name).strip()
                    cover_url = str(info_obj.get("imgurl") or "").replace("{size}", "400").strip()
                    total_reported = int(info_obj.get("songcount") or 0)
        except Exception:
            pass

        page = 1
        page_size = 200
        while page <= 25:
            resp = client.get(
                _KUGOU_SONGS_URL,
                params={
                    "plat": "0",
                    "page": str(page),
                    "pagesize": str(page_size),
                    "version": "9108",
                    "with_res_tag": "0",
                    "specialid": special_id,
                },
            )
            if resp.status_code != 200:
                break
            payload = resp.json()
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, dict):
                break
            batch = data.get("info") or []
            if page == 1:
                total_reported = max(total_reported, int(data.get("total") or 0))
            if not batch:
                break
            raw_items.extend(x for x in batch if isinstance(x, dict))
            if len(batch) < page_size or (total_reported and len(raw_items) >= total_reported):
                break
            page += 1

        if not raw_items:
            fb_resp = client.get(_KUGOU_FALLBACK_URL.format(special_id=special_id))
            if fb_resp.status_code == 200 and fb_resp.text.strip().startswith("{"):
                fb = fb_resp.json()
                info_obj = ((fb.get("info") or {}).get("list") or {})
                if isinstance(info_obj, dict):
                    name = str(info_obj.get("specialname") or name).strip()
                    cover_url = str(info_obj.get("imgurl") or cover_url).replace("{size}", "400").strip()
                    total_reported = max(total_reported, int(info_obj.get("songcount") or 0))
                raw_items = [x for x in (((fb.get("list") or {}).get("list") or {}).get("info") or []) if isinstance(x, dict)]

    if not raw_items:
        raise RuntimeError(msg("api.playlists.013"))

    tracks: list[dict[str, Any]] = []
    for item in raw_items:
        artist_from_file, title_from_file = _split_kugou_filename(str(item.get("filename") or ""))
        title = html_lib.unescape(str(item.get("songname") or title_from_file or "").strip())
        if not title:
            continue
        artist = html_lib.unescape(str(item.get("singername") or artist_from_file or "").strip())
        dur_raw = float(item.get("duration") or item.get("timelen") or 0.0)
        # Kugou returns seconds in `duration` (v3) and sometimes ms in `timelen`
        dur_sec = dur_raw / 1000.0 if dur_raw > 3600 else dur_raw
        tracks.append({
            "source_id": str(item.get("hash") or item.get("audio_id") or ""),
            "title": title,
            "artist": artist,
            "album": html_lib.unescape(str(item.get("remark") or item.get("album_name") or "").strip()),
            "duration_sec": round(dur_sec, 2) if dur_sec > 0 else 0.0,
        })

    if cover_url.startswith("http://"):
        cover_url = "https://" + cover_url[7:]
    return {
        "source": "kugou",
        "source_id": special_id,
        "name": name,
        "cover_url": _sanitize_cover_url(cover_url),
        "total_count": max(total_reported, len(tracks)),
        "tracks": tracks,
    }


def _extract_spotify_playlist_id(raw: str, proxy_url: str | None = None) -> str:
    s = (raw or "").strip()
    if not s:
        raise ValueError(msg("api.playlists.014"))
    m_uri = re.search(r"spotify:playlist:([A-Za-z0-9]{15,30})", s)
    if m_uri:
        return m_uri.group(1)
    if re.fullmatch(r"[A-Za-z0-9]{22}", s):
        return s
    candidates = [s]
    url = _extract_first_url(s)
    if url:
        host = _normalize_host(urlparse(url).hostname)
        if _host_matches_allowlist(host, _SPOTIFY_SHORT_HOSTS):
            try:
                candidates.insert(0, _follow_redirect(url, SPOTIFY_HEADERS, proxy_url))
            except Exception:
                pass
    for text in candidates:
        m = re.search(r"/playlist/([A-Za-z0-9]{15,30})", text)
        if m:
            return m.group(1)
    raise ValueError(msg("api.playlists.015"))


def _extract_script_json(page_html: str, script_id: str) -> Any:
    pattern = rf'<script[^>]*\bid=["\']{re.escape(script_id)}["\'][^>]*>(.*?)</script>'
    m = re.search(pattern, page_html, re.S | re.I)
    if not m:
        return None
    raw_json = html_lib.unescape(m.group(1).strip())
    return json.loads(raw_json)


def fetch_spotify_playlist(raw_url_or_id: str, proxy_url: str | None = None) -> dict[str, Any]:
    """Fetch public Spotify playlist metadata via the keyless embed page (up to 100 tracks)."""
    playlist_id = _extract_spotify_playlist_id(raw_url_or_id, proxy_url=proxy_url)
    embed_url = f"https://open.spotify.com/embed/playlist/{playlist_id}"
    proxy = (proxy_url or "").strip() or None
    with httpx.Client(
        headers=SPOTIFY_HEADERS,
        timeout=20.0,
        follow_redirects=True,
        proxy=proxy,
        trust_env=False,
    ) as client:
        resp = client.get(embed_url)
        if resp.status_code != 200:
            raise RuntimeError(msg("api.playlists.016", resp.status_code))
        data = _extract_script_json(resp.text, "__NEXT_DATA__")

    if not isinstance(data, dict):
        raise RuntimeError(msg("api.playlists.017"))
    entity = (((data.get("props") or {}).get("pageProps") or {}).get("state") or {}).get("data", {}).get("entity")
    if not isinstance(entity, dict):
        raise RuntimeError(msg("api.playlists.018"))

    name = str(entity.get("name") or entity.get("title") or f"Spotify Playlist {playlist_id}").strip()
    cover_url = ""
    images = ((entity.get("coverArt") or {}).get("sources") or [])
    if images and isinstance(images[0], dict):
        cover_url = str(images[0].get("url") or "").strip()
    raw_tracks = entity.get("trackList") or []
    if not raw_tracks:
        raise RuntimeError(msg("api.playlists.019"))

    tracks: list[dict[str, Any]] = []
    for item in raw_tracks:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or item.get("name") or "").strip()
        if not title:
            continue
        subtitle = str(item.get("subtitle") or "").strip()
        artists = item.get("artists")
        if isinstance(artists, list) and artists:
            artist = "/".join(str(a.get("name") or "").strip() for a in artists if isinstance(a, dict) and a.get("name"))
        else:
            artist = subtitle.replace("\u00a0", " ")
        album_obj = item.get("album")
        album = str(album_obj.get("name") or "").strip() if isinstance(album_obj, dict) else ""
        dur_ms = float(item.get("duration") or item.get("duration_ms") or 0.0)
        uri = str(item.get("uri") or item.get("uid") or "")
        tracks.append({
            "source_id": uri.rsplit(":", 1)[-1] if ":" in uri else uri,
            "title": title,
            "artist": artist,
            "album": album,
            "duration_sec": round(dur_ms / 1000.0, 2) if dur_ms > 0 else 0.0,
        })

    warning = ""
    if len(tracks) >= 100:
        warning = msg("api.playlists.020")
    return {
        "source": "spotify",
        "source_id": playlist_id,
        "name": name,
        "cover_url": _sanitize_cover_url(cover_url),
        "total_count": len(tracks),
        "tracks": tracks,
        "warning": warning,
    }


def _extract_apple_playlist_url(raw: str) -> tuple[str, str]:
    url = _extract_first_url(raw or "")
    if not url:
        raise ValueError(msg("api.playlists.021"))
    parsed = urlparse(url)
    host = _normalize_host(parsed.hostname)
    if not _host_matches_allowlist(host, frozenset(), _APPLE_ALLOWED_DOMAINS):
        raise ValueError(msg("api.playlists.022"))
    if not parsed.path.startswith("/") or parsed.path.startswith("//"):
        raise ValueError(msg("api.playlists.022"))
    m = re.search(r"(pl\.[A-Za-z0-9._-]+)", parsed.path)
    if not m:
        raise ValueError(msg("api.playlists.023"))
    clean_url = f"https://music.apple.com{parsed.path}"
    return clean_url, m.group(1)


def _walk_apple_tracks(obj: Any) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    if isinstance(obj, dict):
        if obj.get("itemKind") == "trackLockup" and (obj.get("title") or obj.get("name")):
            found.append(obj)
            return found
        for v in obj.values():
            found.extend(_walk_apple_tracks(v))
    elif isinstance(obj, list):
        for item in obj:
            found.extend(_walk_apple_tracks(item))
    return found


def _walk_apple_meta(obj: Any) -> tuple[str, str]:
    name = ""
    cover = ""
    if isinstance(obj, dict):
        seo = obj.get("seoData")
        if isinstance(seo, dict):
            name = str(seo.get("appleTitle") or seo.get("pageTitle") or "").strip()
            og_img = seo.get("ogImage")
            if isinstance(og_img, str):
                cover = og_img
        if not name and obj.get("itemKind") == "containerDetailHeaderLockup":
            name = str(obj.get("title") or "").strip()
        if not cover:
            art = obj.get("artwork")
            if isinstance(art, dict) and isinstance(art.get("dictionary"), dict):
                tpl = str(art["dictionary"].get("url") or "")
                if tpl:
                    cover = tpl.replace("{w}", "400").replace("{h}", "400").replace("{f}", "jpg")
        for v in obj.values():
            if name and cover:
                break
            n2, c2 = _walk_apple_meta(v)
            name = name or n2
            cover = cover or c2
    elif isinstance(obj, list):
        for item in obj:
            if name and cover:
                break
            n2, c2 = _walk_apple_meta(item)
            name = name or n2
            cover = cover or c2
    return name, cover


def _walk_apple_og_songs(obj: Any) -> list[dict[str, Any]]:
    if isinstance(obj, dict):
        seo = obj.get("seoData")
        if isinstance(seo, dict) and isinstance(seo.get("ogSongs"), list) and seo["ogSongs"]:
            return [x for x in seo["ogSongs"] if isinstance(x, dict)]
        for v in obj.values():
            res = _walk_apple_og_songs(v)
            if res:
                return res
    elif isinstance(obj, list):
        for item in obj:
            res = _walk_apple_og_songs(item)
            if res:
                return res
    return []


def fetch_apple_playlist(raw_url: str, proxy_url: str | None = None) -> dict[str, Any]:
    """Fetch public Apple Music playlist metadata from serialized-server-data without a token."""
    clean_url, playlist_id = _extract_apple_playlist_url(raw_url)
    proxy = (proxy_url or "").strip() or None
    with httpx.Client(
        headers=APPLE_HEADERS,
        timeout=20.0,
        follow_redirects=True,
        proxy=proxy,
        trust_env=False,
    ) as client:
        resp = client.get(clean_url)
        if resp.status_code != 200:
            raise RuntimeError(msg("api.playlists.024", resp.status_code))
        data = _extract_script_json(resp.text, "serialized-server-data")

    if data is None:
        raise RuntimeError(msg("api.playlists.025"))

    name, cover_url = _walk_apple_meta(data)
    name = name or f"Apple Music Playlist {playlist_id}"
    raw_tracks = _walk_apple_tracks(data)
    tracks: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str]] = set()

    for t in raw_tracks:
        title = str(t.get("title") or t.get("name") or "").strip()
        if not title:
            continue
        artist = str(t.get("artistName") or "").strip()
        if not artist and isinstance(t.get("subtitleLinks"), list):
            artist = "/".join(str(x.get("title") or "").strip() for x in t["subtitleLinks"] if isinstance(x, dict) and x.get("title"))
        album = ""
        if isinstance(t.get("tertiaryLinks"), list) and t["tertiaryLinks"]:
            first = t["tertiaryLinks"][0]
            if isinstance(first, dict):
                album = str(first.get("title") or "").strip()
        dur_ms = float(t.get("duration") or t.get("durationMilliseconds") or 0.0)
        key = (title.casefold(), artist.casefold())
        if key in seen_keys:
            continue
        seen_keys.add(key)
        tracks.append({
            "source_id": str(t.get("id") or t.get("contentDescriptor", {}).get("identifiers", {}).get("storeAdamID") or ""),
            "title": title,
            "artist": artist,
            "album": album,
            "duration_sec": round(dur_ms / 1000.0, 2) if dur_ms > 0 else 0.0,
        })

    if not tracks:
        for t in _walk_apple_og_songs(data):
            attrs = t.get("attributes") if isinstance(t.get("attributes"), dict) else t
            title = str(attrs.get("name") or attrs.get("title") or "").strip()
            if not title:
                continue
            artist = str(attrs.get("artistName") or "").strip()
            album = str(attrs.get("albumName") or "").strip()
            dur_ms = float(attrs.get("durationInMillis") or 0.0)
            tracks.append({
                "source_id": str(t.get("id") or ""),
                "title": title,
                "artist": artist,
                "album": album,
                "duration_sec": round(dur_ms / 1000.0, 2) if dur_ms > 0 else 0.0,
            })

    if not tracks:
        raise RuntimeError(msg("api.playlists.026"))
    return {
        "source": "apple",
        "source_id": playlist_id,
        "name": name,
        "cover_url": _sanitize_cover_url(cover_url),
        "total_count": len(tracks),
        "tracks": tracks,
    }


def fetch_playlist(raw_url_or_id: str, source: str = "auto", proxy_url: str | None = None) -> dict[str, Any]:
    """Dispatch playlist fetching across all supported public platforms."""
    src = (source or "auto").strip().lower()
    if src == "auto":
        src = detect_playlist_source(raw_url_or_id)
    if src == "netease":
        return fetch_netease_playlist(raw_url_or_id, proxy_url=proxy_url)
    if src == "qq":
        return fetch_qq_playlist(raw_url_or_id, proxy_url=proxy_url)
    if src == "kugou":
        return fetch_kugou_playlist(raw_url_or_id, proxy_url=proxy_url)
    if src == "spotify":
        return fetch_spotify_playlist(raw_url_or_id, proxy_url=proxy_url)
    if src == "apple":
        return fetch_apple_playlist(raw_url_or_id, proxy_url=proxy_url)
    raise ValueError(msg("api.playlists.027", source))


def _resolve_short_link(raw: str, proxy_url: str | None) -> str | None:
    url = _extract_first_url(raw)
    if not url:
        return None
    parsed = urlparse(url)
    host = _normalize_host(parsed.hostname)
    if not _host_matches_allowlist(host, _SHORT_HOSTS):
        return None
    final_url = _follow_redirect(url, NETEASE_HEADERS, proxy_url=proxy_url)
    found = _extract_id_from_text(final_url)
    if found:
        return found
    q = parse_qs(urlparse(final_url).query)
    if q.get("id") and re.fullmatch(r"\d{4,20}", q["id"][0]):
        return q["id"][0]
    return None


def extract_netease_playlist_id(raw: str, proxy_url: str | None = None) -> str:
    """Extract numeric NetEase playlist ID from a URL, share text, short link, or raw ID."""
    if not raw or not raw.strip():
        raise ValueError(msg("api.playlists.028"))
    found = _extract_id_from_text(raw)
    if found:
        return found
    short_found = _resolve_short_link(raw, proxy_url=proxy_url)
    if short_found:
        return short_found
    raise ValueError(msg("api.playlists.029"))


def fetch_netease_playlist(raw_url_or_id: str, proxy_url: str | None = None) -> dict[str, Any]:
    """Fetch full track metadata of a public NetEase playlist without login."""
    playlist_id = extract_netease_playlist_id(raw_url_or_id, proxy_url=proxy_url)
    proxy = (proxy_url or "").strip() or None

    with httpx.Client(
        headers=NETEASE_HEADERS,
        timeout=20.0,
        proxy=proxy,
        trust_env=False,
    ) as client:
        resp = client.post(_DETAIL_URL, data={"id": playlist_id, "n": "100000", "s": "0"})
        if resp.status_code != 200:
            raise RuntimeError(msg("api.playlists.030", resp.status_code))
        data = resp.json()
        code = int(data.get("code") or 0)
        if code != 200 or not isinstance(data.get("playlist"), dict):
            if code in (401, 403):
                raise RuntimeError(msg("api.playlists.031"))
            raise RuntimeError(msg("api.playlists.032", code))

        pl = data["playlist"]
        name = str(pl.get("name") or msg("api.playlists.033", playlist_id)).strip()
        cover_url = str(pl.get("coverImgUrl") or "").strip()
        privacy = int(pl.get("privacy") or 0)
        track_ids = [int(item["id"]) for item in (pl.get("trackIds") or []) if item.get("id")]
        total_reported = int(pl.get("trackCount") or len(track_ids))

        if not track_ids:
            if privacy != 0:
                raise RuntimeError(msg("api.playlists.034"))
            raise RuntimeError(msg("api.playlists.035"))

        songs: list[dict[str, Any]] = []
        chunk_size = 500
        total_chunks = math.ceil(len(track_ids) / chunk_size)
        for i in range(total_chunks):
            chunk = track_ids[i * chunk_size : (i + 1) * chunk_size]
            c_param = json.dumps([{"id": sid} for sid in chunk], separators=(",", ":"))
            s_resp = client.post(_SONGS_URL, data={"c": c_param})
            if s_resp.status_code != 200:
                raise RuntimeError(msg("api.playlists.036", i + 1, total_chunks, s_resp.status_code))
            s_data = s_resp.json()
            if int(s_data.get("code") or 0) != 200:
                raise RuntimeError(msg("api.playlists.037", s_data.get('code')))
            songs.extend(s_data.get("songs") or [])

    # Preserve trackIds order
    by_id: dict[int, dict[str, Any]] = {}
    for s in songs:
        sid = s.get("id")
        if sid is None:
            continue
        artists = [str(a.get("name") or "").strip() for a in (s.get("ar") or []) if a.get("name")]
        album = str((s.get("al") or {}).get("name") or "").strip()
        dur_ms = float(s.get("dt") or 0.0)
        by_id[int(sid)] = {
            "source_id": str(sid),
            "title": str(s.get("name") or "").strip(),
            "artist": "/".join(artists),
            "album": album,
            "duration_sec": round(dur_ms / 1000.0, 2) if dur_ms > 0 else 0.0,
        }

    ordered_tracks = [by_id[tid] for tid in track_ids if tid in by_id]
    return {
        "source": "netease",
        "source_id": playlist_id,
        "name": name,
        "cover_url": _sanitize_cover_url(cover_url),
        "total_count": max(total_reported, len(ordered_tracks)),
        "tracks": ordered_tracks,
    }


def _norm_text(s: str) -> str:
    s = (s or "").strip().lower()
    # Normalize full-width spaces/punctuation and strip common separators
    s = s.replace("\u3000", " ")
    # Drop trailing parenthetical annotations like "(Live)", "（TV Size）", "- 试听版" only when matching fallback
    s = re.sub(r"[\s\-_·•'’\"“”()（）\[\]【】{}.,!?;:！？，。；：/\\&+]+", "", s)
    return s


def _norm_title_core(s: str) -> str:
    base = (s or "").strip().lower()
    base = re.sub(r"\s*[\(（\[【].*?[\)）\]】]\s*", "", base)
    return _norm_text(base) or _norm_text(s)


def _artist_tokens(s: str) -> set[str]:
    if not s:
        return set()
    parts = re.split(r"[/,、&]|(?:\s+(?:feat\.?|ft\.?|x|×)\s+)", s.lower())
    out = {_norm_text(p) for p in parts}
    out.discard("")
    return out


def _get_proprietary_music_id(file_path: str) -> str:
    if not file_path:
        return ""
    p = Path(file_path)
    ext = p.suffix.lower()
    if is_common_audio_ext(ext) or not has_decryptor(ext):
        return ""
    try:
        mtime_ns = p.stat().st_mtime_ns
    except OSError:
        return ""
    with _ncm_cache_lock:
        cached = _ncm_id_cache.get(file_path)
        if cached and cached[0] == mtime_ns:
            return cached[1]
    music_id = ""
    try:
        meta = read_proprietary_metadata(p) or {}
        mid = meta.get("musicId")
        if mid is not None:
            music_id = str(mid)
    except Exception:
        music_id = ""
    with _ncm_cache_lock:
        _ncm_id_cache[file_path] = (mtime_ns, music_id)
    return music_id


def match_playlist_tracks(
    remote_tracks: list[dict[str, Any]],
    local_tracks: list[dict[str, Any]],
    source: str = "netease",
) -> dict[str, Any]:
    """Match remote playlist entries against local Encore tracks."""
    use_ncm_id = (source or "netease").lower() == "netease"
    ncm_map: dict[str, int] = {}
    by_norm_title: dict[str, list[dict[str, Any]]] = {}
    by_core_title: dict[str, list[dict[str, Any]]] = {}

    for t in local_tracks:
        tid = int(t["id"])
        fp = str(t.get("file_path") or "")
        ext = str(t.get("ext") or Path(fp).suffix).lower()
        if use_ncm_id and ext and not is_common_audio_ext(ext) and has_decryptor(ext):
            mid = _get_proprietary_music_id(fp)
            if mid and mid not in ncm_map:
                ncm_map[mid] = tid

        rec = {
            "id": tid,
            "dur": float(t.get("duration_sec") or 0.0),
            "artists": _artist_tokens(str(t.get("artist") or "")),
            "title_norm": _norm_text(str(t.get("title") or "")),
            "title_core": _norm_title_core(str(t.get("title") or "")),
        }
        if rec["title_norm"]:
            by_norm_title.setdefault(rec["title_norm"], []).append(rec)
        if rec["title_core"]:
            by_core_title.setdefault(rec["title_core"], []).append(rec)

    matched: list[dict[str, Any]] = []
    unmatched: list[dict[str, Any]] = []
    used_local_ids: set[int] = set()
    by_ncm_id = 0
    by_meta = 0

    for rt in remote_tracks:
        src_id = str(rt.get("source_id") or "")
        r_title = str(rt.get("title") or "")
        r_artist = str(rt.get("artist") or "")
        r_dur = float(rt.get("duration_sec") or 0.0)
        r_norm = _norm_text(r_title)
        r_core = _norm_title_core(r_title)
        r_artists = _artist_tokens(r_artist)

        hit_id: int | None = None
        method = ""

        # Level 1: exact NetEase musicId from proprietary container header (if plugin installed)
        if src_id and src_id in ncm_map:
            cand = ncm_map[src_id]
            if cand not in used_local_ids:
                hit_id = cand
                method = "ncm_id"

        # Level 2: exact normalized title + overlapping artist (+ optional duration check)
        if hit_id is None and r_norm:
            cands = by_norm_title.get(r_norm, [])
            best = None
            best_diff = 999.0
            for c in cands:
                if c["id"] in used_local_ids:
                    continue
                artist_ok = bool(r_artists and c["artists"] and (r_artists & c["artists"]))
                dur_diff = abs(c["dur"] - r_dur) if (c["dur"] > 0 and r_dur > 0) else 0.0
                if artist_ok and (r_dur <= 0 or c["dur"] <= 0 or dur_diff <= 6.0):
                    if dur_diff < best_diff:
                        best_diff = dur_diff
                        best = c["id"]
            if best is not None:
                hit_id = best
                method = "title_artist"

        # Level 3: core title (ignoring parentheticals) + artist overlap + strict duration <= 3.5s
        # (Only allow missing-artist fallback when one side actually lacks artist metadata.)
        if hit_id is None and r_core:
            cands = by_core_title.get(r_core, [])
            best = None
            best_diff = 999.0
            for c in cands:
                if c["id"] in used_local_ids:
                    continue
                dur_diff = abs(c["dur"] - r_dur) if (c["dur"] > 0 and r_dur > 0) else 999.0
                artist_ok = bool(r_artists and c["artists"] and (r_artists & c["artists"]))
                artist_missing = (not r_artists) or (not c["artists"]) or ("未知艺人" in c["artists"])
                if dur_diff <= 3.5 and (artist_ok or (artist_missing and c["title_norm"] == r_norm and dur_diff <= 2.0)):
                    if dur_diff < best_diff:
                        best_diff = dur_diff
                        best = c["id"]
            if best is not None:
                hit_id = best
                method = "title_duration"

        if hit_id is not None:
            used_local_ids.add(hit_id)
            if method == "ncm_id":
                by_ncm_id += 1
            else:
                by_meta += 1
            matched.append(
                {
                    "track_id": hit_id,
                    "source_id": src_id,
                    "match_method": method,
                    "remote_title": r_title,
                    "remote_artist": r_artist,
                }
            )
        else:
            unmatched.append(
                {
                    "source_id": src_id,
                    "title": r_title,
                    "artist": r_artist,
                    "duration_sec": r_dur,
                }
            )

    return {
        "matched": matched,
        "unmatched": unmatched,
        "stats": {
            "total": len(remote_tracks),
            "matched": len(matched),
            "by_ncm_id": by_ncm_id,
            "by_meta": by_meta,
            "unmatched": len(unmatched),
        },
    }
