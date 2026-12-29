"""Use embedded song credits when present and apply the same filename rules across the app."""
import re
from pathlib import Path


def artist_and_title(file_name: str, title: str, artist: str) -> tuple[str, str]:
    """Return resolved (artist, title) from metadata tags first, falling back to 'Artist - Title' filename."""
    t = title.strip()
    a = artist.strip()
    if a == "未知歌手":
        a = ""

    stem_raw = re.sub(r"\s*\(\d+\)\s*$", "", Path(file_name).stem).strip()
    stem_raw = re.sub(r"^\d{1,3}\s*[-._]\s+(?=.+ - )", "", stem_raw)
    if " - " in stem_raw:
        pa, pt = stem_raw.split(" - ", 1)
        pa = pa.strip()
        pt = pt.strip()
        if not a and pa and not pa.isdecimal() and pa != "未知歌手":
            a = pa
        if not t and pt:
            t = pt
    elif not t:
        t = re.sub(r"^\d{1,3}[\.\s_-]+", "", stem_raw).strip()

    return a, t
