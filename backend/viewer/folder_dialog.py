"""Show the native directory dialog in its own GUI process, on explicit user action."""
from __future__ import annotations

import sys
from pathlib import Path
from tkinter import Tk, filedialog


def select_directory(initial: Path) -> str:
    window = Tk()
    window.withdraw()
    try:
        window.attributes("-topmost", True)
        return filedialog.askdirectory(
            parent=window, title="Encore · 选择音乐文件夹", mustexist=True,
            initialdir=str(initial if initial.is_dir() else Path.home()),
        ) or ""
    finally:
        window.destroy()


if __name__ == "__main__":
    print(select_directory(Path(sys.argv[1])))
