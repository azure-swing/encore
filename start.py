"""Cross-platform Encore launcher. Install missing packages only in a project venv."""
from __future__ import annotations

import argparse
import importlib.metadata
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
VENV = ROOT / ".venv"
PYTHON = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
REQUIREMENTS = BACKEND / "requirements.txt"


def missing_packages() -> list[str]:
    """Check the numeric lower/upper bounds used in our requirements, without pip at startup."""
    missing = []
    for line in REQUIREMENTS.read_text(encoding="utf-8").splitlines():
        spec, _, marker = line.partition(";")
        if not spec.strip() or spec.startswith("#") or (marker and sys.platform != "win32"):
            continue
        name = re.split(r"[\[<>=]", spec)[0]
        try:
            version = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            missing.append(name)
            continue
        for op, bound in re.findall(r"(>=|<)([0-9.]+)", spec):
            required = tuple(map(int, bound.split(".")))
            actual = tuple(map(int, re.findall(r"\d+", version)[:len(required)]))
            if (op == ">=" and actual < required) or (op == "<" and actual >= required):
                missing.append(name)
                break
    return missing


def main() -> int:
    parser = argparse.ArgumentParser(description="Encore · 本地音乐曲库")
    parser.add_argument("--check", action="store_true", help="只检查当前环境，不安装依赖或打开曲库")
    parser.add_argument("--no-open", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--port", type=int, default=os.getenv("SONORA_PORT") or "8765")
    parser.add_argument("--db", type=Path, help="使用单独的曲库文件")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 到 65535 之间")
    if sys.version_info < (3, 11):
        print("请先安装 Python 3.11 或更新版本，再启动 Encore。")
        return 1

    portable = Path(sys.prefix).resolve() == ROOT / "runtime"
    if not portable and PYTHON.is_file() and Path(sys.prefix).resolve() != VENV:
        return subprocess.call([str(PYTHON), "-X", "utf8", str(Path(__file__).resolve()), *sys.argv[1:]])
    missing = missing_packages()
    if args.check:
        print("Python", sys.version.split()[0], "·", "缺少或版本过低 " + ", ".join(missing) if missing else "依赖已就绪")
        if not missing:
            sys.path.insert(0, str(BACKEND))
            from config import resolve_ffmpeg_exe, resolve_gemini_api_exe
            for label, find in (("FFmpeg", resolve_ffmpeg_exe), ("gemini-api", resolve_gemini_api_exe)):
                try:
                    find()
                    print(label, "已找到")
                except FileNotFoundError:
                    print(label, "未找到，使用内置打标接口" if label == "gemini-api" else "未找到，基础曲库仍可使用")
        return int(bool(missing))

    python = sys.executable
    if missing and portable:
        print("便携版运行环境不完整，请重新解压到空目录。缺少依赖 " + ", ".join(missing), file=sys.stderr)
        return 1
    if missing:
        print("首次启动，正在项目的 .venv 中安装依赖。需要网络连接。", flush=True)
        if not PYTHON.is_file():
            subprocess.run([python, "-m", "venv", str(VENV)], check=True)
        python = str(PYTHON)
        subprocess.run([python, "-m", "pip", "install", "--disable-pip-version-check", "-r", str(REQUIREMENTS)], check=True)

    command = [python, "-X", "utf8", str(BACKEND / "viewer" / "server.py"), "--port", str(args.port), "--auto-port"]
    if args.db:
        command += ["--db", str(args.db.expanduser().resolve())]
    if not args.no_open:
        command.append("--open")
    return subprocess.call(command, cwd=ROOT)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"启动失败，请检查 Python、网络与项目目录写入权限。详情见 README.md。\n{exc}", file=sys.stderr)
        raise SystemExit(1)
