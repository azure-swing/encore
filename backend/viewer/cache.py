"""Small disposable files shared by the media and projection caches."""
import logging
import os
import tempfile
from pathlib import Path

log = logging.getLogger(__name__)


def save_cache(path: Path, data: bytes) -> None:
    """Publish a complete file atomically. A read-only cache must not block the viewer."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
                temp = Path(output.name)
                output.write(data)
            os.replace(temp, path)
        finally:
            if temp:
                temp.unlink(missing_ok=True)
    except OSError:
        log.debug("Cache unavailable at %s", path, exc_info=True)
