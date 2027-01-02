"""Offline security & regression tests for playlist short-link SSRF protection and cover_url sanitization."""
from __future__ import annotations

import json
import socket
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from viewer import playlists  # noqa: E402


def _public_addrinfo(ip: str = "93.184.216.34"):
    def _fake_getaddrinfo(host, port, *args, **kwargs):
        family = socket.AF_INET6 if ":" in ip else socket.AF_INET
        sockaddr = (ip, port or 443, 0, 0) if family == socket.AF_INET6 else (ip, port or 443)
        return [(family, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr)]

    return _fake_getaddrinfo


class _FakeStreamResponse:
    def __init__(self, status_code: int, headers: dict[str, str] | None = None):
        self.status_code = status_code
        self.headers = headers or {}
        self.body_read = False

    def read(self):
        self.body_read = True
        raise AssertionError("Streamed GET response body must not be read during redirect resolution")

    def iter_bytes(self, *args, **kwargs):
        self.body_read = True
        raise AssertionError("Streamed GET response body must not be iterated during redirect resolution")


class _FakeRedirectResponse:
    def __init__(self, status_code: int, headers: dict[str, str] | None = None):
        self.status_code = status_code
        self.headers = headers or {}


class _FakeRedirectClient:
    """Mock httpx.Client for _follow_redirect tests."""

    def __init__(
        self,
        routes: dict[str, dict[str, tuple[int, dict[str, str]]]],
        *,
        recorder: list[tuple[str, str]],
        client_kwargs: dict[str, Any],
    ):
        self._routes = routes
        self._recorder = recorder
        self.client_kwargs = client_kwargs

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def head(self, url: str):
        self._recorder.append(("HEAD", url))
        spec = self._routes[url]
        status, headers = spec["HEAD"]
        return _FakeRedirectResponse(status, headers)

    @contextmanager
    def stream(self, method: str, url: str):
        self._recorder.append((f"STREAM:{method}", url))
        spec = self._routes[url]
        status, headers = spec[method]
        yield _FakeStreamResponse(status, headers)

    def get(self, url: str):
        raise AssertionError("Unbounded client.get() must not be used in _follow_redirect")


class _FakeApiResponse:
    def __init__(self, status_code: int = 200, *, text: str = "", json_data: Any = None):
        self.status_code = status_code
        self._json = json_data
        self.text = text if text else (json.dumps(json_data) if json_data is not None else "")

    def json(self):
        if self._json is not None:
            return self._json
        return json.loads(self.text)


class PlaylistExtractorAllowlistTests(unittest.TestCase):
    def test_kugou_crafted_urls_do_not_trigger_redirect_or_http(self):
        crafted = [
            "http://127.0.0.1:9000/share/",
            "http://169.254.169.254/share/zlist.html",
            "https://evil-kugou.com/share/abc",
            "https://kugou.com.attacker.com/share/abc",
            "http://localhost:8080/share/abc",
        ]
        for url in crafted:
            with self.subTest(url=url):
                with (
                    patch.object(playlists, "_follow_redirect") as mock_follow,
                    patch.object(playlists.httpx, "Client") as mock_client,
                ):
                    with self.assertRaises(ValueError):
                        playlists._extract_kugou_special_id(url)
                    mock_follow.assert_not_called()
                    mock_client.assert_not_called()

    def test_qq_crafted_urls_do_not_trigger_redirect_or_http(self):
        crafted = [
            "http://169.254.169.254/fcg_u_jump",
            "http://127.0.0.1:8080/base.fcgi",
            "https://evil-y.qq.com/fcg_u_jump?foo=1",
            "https://y.qq.com.attacker.com/base.fcgi?foo=1",
            "http://localhost/fcg_u_jump",
        ]
        for url in crafted:
            with self.subTest(url=url):
                with (
                    patch.object(playlists, "_follow_redirect") as mock_follow,
                    patch.object(playlists.httpx, "Client") as mock_client,
                ):
                    with self.assertRaises(ValueError):
                        playlists._extract_qq_playlist_id(url)
                    mock_follow.assert_not_called()
                    mock_client.assert_not_called()

    def test_netease_and_spotify_crafted_urls_do_not_trigger_redirect_or_http(self):
        netease_crafted = [
            "http://127.0.0.1/163cn.tv/abc",
            "https://163cn.tv.attacker.com/abc",
            "https://evil163cn.link/abc",
        ]
        for url in netease_crafted:
            with self.subTest(source="netease", url=url):
                with (
                    patch.object(playlists, "_follow_redirect") as mock_follow,
                    patch.object(playlists.httpx, "Client") as mock_client,
                ):
                    with self.assertRaises(ValueError):
                        playlists.extract_netease_playlist_id(url)
                    mock_follow.assert_not_called()
                    mock_client.assert_not_called()

        spotify_crafted = [
            "http://127.0.0.1/spotify.link/abc",
            "https://spotify.link.attacker.com/abc",
            "https://evilspoti.fi/abc",
        ]
        for url in spotify_crafted:
            with self.subTest(source="spotify", url=url):
                with (
                    patch.object(playlists, "_follow_redirect") as mock_follow,
                    patch.object(playlists.httpx, "Client") as mock_client,
                ):
                    with self.assertRaises(ValueError):
                        playlists._extract_spotify_playlist_id(url)
                    mock_follow.assert_not_called()
                    mock_client.assert_not_called()

    def test_apple_rejects_spoofed_hostnames(self):
        crafted = [
            "https://evil-music.apple.com/us/playlist/foo/pl.u-1234567890",
            "https://music.apple.com.attacker.com/us/playlist/foo/pl.u-1234567890",
            "http://127.0.0.1/music.apple.com/us/playlist/foo/pl.u-1234567890",
        ]
        for url in crafted:
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    playlists._extract_apple_playlist_url(url)


class FollowRedirectSecurityTests(unittest.TestCase):
    def test_rejects_non_http_schemes_without_creating_client(self):
        bad_urls = [
            "file:///etc/passwd",
            "ftp://example.com/playlist",
            "gopher://example.com/1",
            "javascript:alert(1)",
            "data:text/plain,hello",
            "",
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                with patch.object(playlists.httpx, "Client") as mock_client:
                    with self.assertRaises(ValueError):
                        playlists._follow_redirect(url, {}, proxy_url=None)
                    mock_client.assert_not_called()

    def test_rejects_loopback_private_link_local_reserved_and_multicast_ips(self):
        bad_urls = [
            "http://127.0.0.1/a",
            "http://127.0.0.1:9000/a",
            "http://localhost/a",
            "http://api.localhost/a",
            "http://printer.local/a",
            "http://10.0.0.1/a",
            "http://172.16.0.1/a",
            "http://192.168.1.1/a",
            "http://169.254.169.254/latest/meta-data",
            "http://100.64.0.1/a",
            "http://0.0.0.0/a",
            "http://224.0.0.1/a",
            "http://240.0.0.1/a",
            "http://[::1]/a",
            "http://[::ffff:127.0.0.1]/a",
            "http://[fe80::1]/a",
            "http://[fc00::1]/a",
            "http://2130706433/a",
            "http://127.1/a",
            "http://127.0.0.1\\@y.qq.com/a",
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                with patch.object(playlists.httpx, "Client") as mock_client:
                    with self.assertRaises(ValueError):
                        playlists._follow_redirect(url, {}, proxy_url=None)
                    mock_client.assert_not_called()

    def test_rejects_dns_resolving_to_private_or_loopback_ip(self):
        for bad_ip in ("127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "::ffff:127.0.0.1"):
            with self.subTest(ip=bad_ip):
                with (
                    patch.object(playlists.socket, "getaddrinfo", side_effect=_public_addrinfo(bad_ip)),
                    patch.object(playlists.httpx, "Client") as mock_client,
                ):
                    with self.assertRaises(ValueError):
                        playlists._follow_redirect("https://c6.y.qq.com/base/fcgi-bin/u", {}, proxy_url=None)
                    mock_client.assert_not_called()

    def test_rejects_redirect_into_loopback_private_ip_or_bad_scheme(self):
        targets = [
            "http://127.0.0.1:8080/internal",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.8/secret",
            "http://localhost/admin",
            "//127.0.0.1/scheme-relative",
            "file:///etc/passwd",
            "https://rebind.example.com/secret",
        ]
        for target in targets:
            with self.subTest(target=target):
                recorder: list[tuple[str, str]] = []
                routes = {
                    "https://c6.y.qq.com/short": {"HEAD": (302, {"Location": target})},
                }

                def fake_getaddrinfo(host, port, *args, **kwargs):
                    if host == "rebind.example.com":
                        return _public_addrinfo("10.0.0.1")(host, port)
                    return _public_addrinfo("93.184.216.34")(host, port)

                def make_client(**kwargs):
                    self.assertIs(kwargs.get("follow_redirects"), False)
                    return _FakeRedirectClient(routes, recorder=recorder, client_kwargs=kwargs)

                with (
                    patch.object(playlists.socket, "getaddrinfo", side_effect=fake_getaddrinfo),
                    patch.object(playlists.httpx, "Client", side_effect=make_client),
                ):
                    with self.assertRaises(ValueError):
                        playlists._follow_redirect("https://c6.y.qq.com/short", {}, proxy_url=None)
                self.assertEqual(recorder, [("HEAD", "https://c6.y.qq.com/short")])

    def test_enforces_max_five_redirects(self):
        # Exactly 5 redirects should succeed
        routes_ok: dict[str, dict[str, tuple[int, dict[str, str]]]] = {}
        for i in range(5):
            routes_ok[f"https://c6.y.qq.com/hop{i}"] = {
                "HEAD": (302, {"Location": f"https://y.qq.com/hop{i + 1}" if i == 4 else f"https://c6.y.qq.com/hop{i + 1}"})
            }
        routes_ok["https://y.qq.com/hop5"] = {"HEAD": (200, {})}

        recorder_ok: list[tuple[str, str]] = []
        with (
            patch.object(playlists.socket, "getaddrinfo", side_effect=_public_addrinfo()),
            patch.object(
                playlists.httpx,
                "Client",
                side_effect=lambda **kw: _FakeRedirectClient(routes_ok, recorder=recorder_ok, client_kwargs=kw),
            ),
        ):
            final_url = playlists._follow_redirect("https://c6.y.qq.com/hop0", {}, proxy_url=None)
        self.assertEqual(final_url, "https://y.qq.com/hop5")
        self.assertEqual(len(recorder_ok), 6)

        # 6 redirects (>5) must fail
        routes_too_many = dict(routes_ok)
        routes_too_many["https://y.qq.com/hop5"] = {"HEAD": (302, {"Location": "https://y.qq.com/hop6"})}
        routes_too_many["https://y.qq.com/hop6"] = {"HEAD": (200, {})}

        recorder_fail: list[tuple[str, str]] = []
        with (
            patch.object(playlists.socket, "getaddrinfo", side_effect=_public_addrinfo()),
            patch.object(
                playlists.httpx,
                "Client",
                side_effect=lambda **kw: _FakeRedirectClient(routes_too_many, recorder=recorder_fail, client_kwargs=kw),
            ),
        ):
            with self.assertRaises(ValueError):
                playlists._follow_redirect("https://c6.y.qq.com/hop0", {}, proxy_url=None)
        self.assertNotIn(("HEAD", "https://y.qq.com/hop6"), recorder_fail)

    def test_falls_back_to_streamed_get_on_405_and_501_without_reading_body(self):
        for head_status in (405, 501):
            with self.subTest(head_status=head_status):
                recorder: list[tuple[str, str]] = []
                routes = {
                    "https://t1.kugou.com/abc": {
                        "HEAD": (head_status, {}),
                        "GET": (302, {"Location": "https://m.kugou.com/plist/list/112233"}),
                    },
                    "https://m.kugou.com/plist/list/112233": {
                        "HEAD": (head_status, {}),
                        "GET": (200, {}),
                    },
                }
                with (
                    patch.object(playlists.socket, "getaddrinfo", side_effect=_public_addrinfo()),
                    patch.object(
                        playlists.httpx,
                        "Client",
                        side_effect=lambda **kw: _FakeRedirectClient(routes, recorder=recorder, client_kwargs=kw),
                    ),
                ):
                    final_url = playlists._follow_redirect("https://t1.kugou.com/abc", {}, proxy_url=None)
                self.assertEqual(final_url, "https://m.kugou.com/plist/list/112233")
                self.assertEqual(
                    recorder,
                    [
                        ("HEAD", "https://t1.kugou.com/abc"),
                        ("STREAM:GET", "https://t1.kugou.com/abc"),
                        ("HEAD", "https://m.kugou.com/plist/list/112233"),
                        ("STREAM:GET", "https://m.kugou.com/plist/list/112233"),
                    ],
                )

    def test_proxy_mode_skips_local_dns_but_enforces_literal_ip_localhost_and_hop_limits(self):
        proxy = "http://127.0.0.1:7890"
        recorder: list[tuple[str, str]] = []
        routes = {
            "https://spotify.link/abc": {
                "HEAD": (302, {"Location": "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"})
            },
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M": {"HEAD": (200, {})},
        }
        with (
            patch.object(playlists.socket, "getaddrinfo", side_effect=OSError("DNS unavailable locally")) as mock_dns,
            patch.object(
                playlists.httpx,
                "Client",
                side_effect=lambda **kw: _FakeRedirectClient(routes, recorder=recorder, client_kwargs=kw),
            ),
        ):
            final_url = playlists._follow_redirect("https://spotify.link/abc", {}, proxy_url=proxy)
            self.assertEqual(final_url, "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
            mock_dns.assert_not_called()

            for forbidden in ("http://127.0.0.1/x", "http://localhost/x", "http://169.254.169.254/x", "file:///etc/passwd"):
                with self.assertRaises(ValueError):
                    playlists._follow_redirect(forbidden, {}, proxy_url=proxy)


class LegitimatePlatformParsingTests(unittest.TestCase):
    def test_legitimate_short_links_and_direct_urls_all_platforms(self):
        routes = {
            "https://c6.y.qq.com/base/fcgi-bin/u?__=abc": {
                "HEAD": (302, {"Location": "https://y.qq.com/n/ryqq/playlist/7654321"})
            },
            "https://y.qq.com/n/ryqq/playlist/7654321": {"HEAD": (200, {})},
            "https://i.y.qq.com/n2/m/fcg_u_jump?__=def": {
                "HEAD": (302, {"Location": "https://y.qq.com/n/ryqq/playlist/8888888"})
            },
            "https://y.qq.com/n/ryqq/playlist/8888888": {"HEAD": (200, {})},
            "https://t1.kugou.com/abc123": {
                "HEAD": (302, {"Location": "https://www.kugou.com/yy/special/single/654321.html"})
            },
            "https://www.kugou.com/yy/special/single/654321.html": {"HEAD": (200, {})},
            "https://m.kugou.com/share/zlist.html?listid=1": {
                "HEAD": (405, {}),
                "GET": (302, {"Location": "https://m.kugou.com/plist/list/112233"}),
            },
            "https://m.kugou.com/plist/list/112233": {"HEAD": (200, {})},
            "https://163cn.tv/xyz": {
                "HEAD": (302, {"Location": "https://music.163.com/playlist?id=24381616"})
            },
            "https://music.163.com/playlist?id=24381616": {"HEAD": (200, {})},
            "https://spotify.link/abc": {
                "HEAD": (302, {"Location": "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"})
            },
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M": {"HEAD": (200, {})},
        }
        recorder: list[tuple[str, str]] = []
        with (
            patch.object(playlists.socket, "getaddrinfo", side_effect=_public_addrinfo()),
            patch.object(
                playlists.httpx,
                "Client",
                side_effect=lambda **kw: _FakeRedirectClient(routes, recorder=recorder, client_kwargs=kw),
            ),
        ):
            self.assertEqual(
                playlists._extract_qq_playlist_id("https://c6.y.qq.com/base/fcgi-bin/u?__=abc"),
                "7654321",
            )
            self.assertEqual(
                playlists._extract_qq_playlist_id("https://i.y.qq.com/n2/m/fcg_u_jump?__=def"),
                "8888888",
            )
            self.assertEqual(
                playlists._extract_kugou_special_id("https://t1.kugou.com/abc123"),
                "654321",
            )
            self.assertEqual(
                playlists._extract_kugou_special_id("https://m.kugou.com/share/zlist.html?listid=1"),
                "112233",
            )
            self.assertEqual(
                playlists.extract_netease_playlist_id("https://163cn.tv/xyz"),
                "24381616",
            )
            self.assertEqual(
                playlists._extract_spotify_playlist_id("https://spotify.link/abc"),
                "37i9dQZF1DXcBWIGoYBM5M",
            )

        # Direct URLs require no redirect calls
        with patch.object(playlists, "_follow_redirect") as mock_follow:
            self.assertEqual(playlists._extract_qq_playlist_id("https://y.qq.com/n/ryqq/playlist/9999999"), "9999999")
            self.assertEqual(
                playlists._extract_kugou_special_id("https://www.kugou.com/yy/special/single/445566.html"),
                "445566",
            )
            self.assertEqual(playlists.extract_netease_playlist_id("https://music.163.com/#/playlist?id=24381616"), "24381616")
            self.assertEqual(
                playlists._extract_spotify_playlist_id("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"),
                "37i9dQZF1DXcBWIGoYBM5M",
            )
            clean_url, pl_id = playlists._extract_apple_playlist_url(
                "https://music.apple.com/us/playlist/today/pl.f4d106fed2bd41149aaacabb233eb5eb"
            )
            self.assertEqual(clean_url, "https://music.apple.com/us/playlist/today/pl.f4d106fed2bd41149aaacabb233eb5eb")
            self.assertEqual(pl_id, "pl.f4d106fed2bd41149aaacabb233eb5eb")
            mock_follow.assert_not_called()


class CoverUrlSanitizationTests(unittest.TestCase):
    def test_sanitize_cover_url_rejects_unsafe_and_accepts_public_http_urls(self):
        rejected = [
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:image/png;base64,iVBORw0KGgo=",
            "/api/control/status",
            "//127.0.0.1/x.png",
            "http://127.0.0.1/x.png",
            "https://127.0.0.1:8000/x.png",
            "http://localhost/x.png",
            "https://sub.localhost/x.png",
            "https://nas.local/cover.jpg",
            "http://[::1]/x.png",
            "http://[::ffff:127.0.0.1]/x.png",
            "http://169.254.169.254/latest",
            "http://10.0.0.1/cover.png",
            "http://192.168.1.2/cover.png",
            "http://127.1/x.png",
            "http://127.0.0.1\\@p1.music.126.net/x.png",
            "https://p1.music.126.net/cover.jpg\r\nX-Injected: 1",
        ]
        for bad in rejected:
            with self.subTest(bad=bad):
                self.assertEqual(playlists._sanitize_cover_url(bad), "")

        accepted = [
            "https://p1.music.126.net/cover.jpg",
            "http://p1.music.126.net/cover.jpg?param=200y200",
            "https://i.scdn.co/image/ab67706c0000da84123456",
        ]
        for good in accepted:
            with self.subTest(good=good):
                self.assertEqual(playlists._sanitize_cover_url(good), good)

    def test_fetchers_sanitize_cover_url(self):
        # NetEase
        class _NetEaseClient:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def post(self, url, data=None):
                if url == playlists._DETAIL_URL:
                    return _FakeApiResponse(
                        json_data={
                            "code": 200,
                            "playlist": {
                                "name": "Test NE",
                                "coverImgUrl": "javascript:alert(1)",
                                "privacy": 0,
                                "trackIds": [{"id": 101}],
                                "trackCount": 1,
                            },
                        }
                    )
                return _FakeApiResponse(
                    json_data={
                        "code": 200,
                        "songs": [{"id": 101, "name": "Song A", "ar": [{"name": "Artist"}], "al": {"name": "Alb"}, "dt": 180000}],
                    }
                )

        with patch.object(playlists.httpx, "Client", _NetEaseClient):
            res = playlists.fetch_netease_playlist("24381616")
        self.assertEqual(res["cover_url"], "")

        # QQ
        class _QqClient:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, url, params=None):
                return _FakeApiResponse(
                    json_data={
                        "code": 0,
                        "cdlist": [
                            {
                                "dissname": "Test QQ",
                                "logo": "http://127.0.0.1/x.png",
                                "songnum": 1,
                                "songlist": [{"mid": "m1", "name": "Song Q", "singer": [{"name": "Art"}], "album": {"name": "A"}, "interval": 200}],
                            }
                        ],
                    }
                )

        with patch.object(playlists.httpx, "Client", _QqClient):
            res = playlists.fetch_qq_playlist("1234567")
        self.assertEqual(res["cover_url"], "")

        # Kugou
        class _KugouClient:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, url, params=None):
                if url == playlists._KUGOU_INFO_URL:
                    return _FakeApiResponse(
                        json_data={"data": {"specialname": "Test KG", "imgurl": "/api/control/status", "songcount": 1}}
                    )
                return _FakeApiResponse(
                    json_data={"data": {"total": 1, "info": [{"hash": "h1", "filename": "Art - Song K", "duration": 210}]}}
                )

        with patch.object(playlists.httpx, "Client", _KugouClient):
            res = playlists.fetch_kugou_playlist("123456")
        self.assertEqual(res["cover_url"], "")

        # Spotify
        spotify_payload = {
            "props": {
                "pageProps": {
                    "state": {
                        "data": {
                            "entity": {
                                "name": "Test SP",
                                "coverArt": {"sources": [{"url": "data:image/svg+xml,<svg/>"}]},
                                "trackList": [{"title": "Song S", "subtitle": "Art", "duration": 180000, "uri": "spotify:track:1"}],
                            }
                        }
                    }
                }
            }
        }
        spotify_html = f'<html><script id="__NEXT_DATA__">{json.dumps(spotify_payload)}</script></html>'

        class _SpotifyClient:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, url):
                return _FakeApiResponse(text=spotify_html)

        with patch.object(playlists.httpx, "Client", _SpotifyClient):
            res = playlists.fetch_spotify_playlist("37i9dQZF1DXcBWIGoYBM5M")
        self.assertEqual(res["cover_url"], "")

        # Apple
        apple_payload = {
            "seoData": {"appleTitle": "Test AP", "ogImage": "https://p1.music.126.net/cover.jpg"},
            "items": [{"itemKind": "trackLockup", "id": "1", "title": "Song AP", "artistName": "Art", "duration": 190000}],
        }
        apple_html = f'<html><script id="serialized-server-data">{json.dumps(apple_payload)}</script></html>'

        class _AppleClient:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def get(self, url):
                return _FakeApiResponse(text=apple_html)

        with patch.object(playlists.httpx, "Client", _AppleClient):
            res = playlists.fetch_apple_playlist(
                "https://music.apple.com/us/playlist/today/pl.f4d106fed2bd41149aaacabb233eb5eb"
            )
        self.assertEqual(res["cover_url"], "https://p1.music.126.net/cover.jpg")


if __name__ == "__main__":
    unittest.main()
