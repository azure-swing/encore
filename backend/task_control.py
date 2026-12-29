"""Cancellation shared between local scanning and the two online jobs."""
from __future__ import annotations

import os
import threading
from pathlib import Path

_disconnected = threading.Event()


def watch_controller() -> None:
    """Only web workers have a dedicated stdin pipe. Its owner closes it to stop the job."""
    if os.environ.pop("ENCORE_CONTROLLER_PIPE", "") != "1":
        return

    def watch() -> None:
        try:
            os.read(0, 1)  # EOF also arrives when the viewer exits unexpectedly.
        except OSError:
            pass
        _disconnected.set()

    threading.Thread(target=watch, name="viewer-connection", daemon=True).start()


def stop_requested(flag: Path | None = None) -> bool:
    if _disconnected.is_set():
        return True
    if flag is None:
        name = os.getenv("ENCORE_STOP_FILE")
        if not name:
            return False
        flag = Path(name)
    return flag.is_file()
