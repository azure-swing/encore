"""Prepare evidence for Encore sound features using only the local viewer."""

import argparse
import http.client
import json
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlencode


TEMPLATE = Path(__file__).resolve().parents[1] / "assets" / "feature.template.json"


def request(port, path, body=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        if body is None:
            client.request("GET", path)
        else:
            client.request("POST", path, json.dumps(body), {"Content-Type": "application/json"})
        response = client.getresponse()
        if response.status != 200:
            raise RuntimeError(f"{path} returned HTTP {response.status}")
        return json.load(response)
    finally:
        client.close()


def nominate(args):
    if args.keyword:
        params = urlencode({"q": args.keyword, "limit": 40})
        facets = request(args.port, "/api/facets/suggest?" + params)["items"]
        return [(f["id"], f["label"]) for f in facets if f["type"] == "tag"]

    sample = request(args.port, "/api/query", {"playlist_id": args.playlist_id, "limit": 400})
    artists = defaultdict(set)
    labels = {}
    for track in sample["items"]:
        for tag in track["top_tags"]:
            if tag["category"] in {"乐器音色", "唱法质感", "制作结构"}:
                artists[tag["id"]].add(track["artist"])
                labels[tag["id"]] = tag["name"]
    return sorted(labels.items(), key=lambda pair: -len(artists[pair[0]]))


def representatives(items):
    # Keep the strongest match first, then prefer new artists and sound families.
    titles, artists, families = set(), set(), set()
    selected = []
    while len(selected) < 8:
        candidates = (t for t in items if t["title"].strip().casefold() not in titles)
        track = max(candidates, default=None, key=lambda t: (
            t["artist"] not in artists, t["cluster_id"] not in families
        ))
        if track is None:
            break
        titles.add(track["title"].strip().casefold())
        artists.add(track["artist"])
        families.add(track["cluster_id"])
        selected.append({k: track[k] for k in ("id", "title", "artist", "album", "cluster_name")})
    return selected


def topics(args):
    template = json.loads(TEMPLATE.read_text(encoding="utf-8"))
    results = []
    for tag_id, label in nominate(args)[:16]:
        query = {
            "playlist_id": args.playlist_id,
            "conditions": [{"type": "tag", "id": tag_id, "mode": "strong"}],
        }
        matches = request(args.port, "/api/query", {**query, "limit": 80})
        # The engine can skip an unknown tag after a catalog reload.
        tracks = representatives([t for t in matches["items"] if label in t["hit_reasons"]])
        if len(tracks) < 2:
            continue
        feature = dict(template, query=query, label=label, total=matches["total"],
                       track_ids=[t["id"] for t in tracks[:4]])
        results.append({"feature": feature, "tracks": tracks})
        if len(results) == 6:
            break
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--playlist-id", type=int)
    parser.add_argument("--keyword", help="Search for a particular tag instead of sampling")
    args = parser.parse_args()
    try:
        print(json.dumps(topics(args), ensure_ascii=False, indent=2))
    except (OSError, http.client.HTTPException, RuntimeError, ValueError) as exc:
        parser.error(str(exc))
