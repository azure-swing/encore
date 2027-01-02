"""CLI entrypoint for local music scanning, Gemini Decisions tagging, and SQLite storage."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path
from typing import Any

from audio_decrypt import DecryptorNotFoundError
from audio_prep import prepare_temp_mp3
from catalog import eligible_sql, snapshot, tables_in, tracks_in_directory
from config import (
    DEFAULT_DB_PATH,
    DEFAULT_MAX_CONCURRENCY,
    DEFAULT_MUSIC_DIR,
    DEFAULT_PROXY_URL,
    DEFAULT_RPD_LIMIT,
    DEFAULT_RPM_LIMIT,
    DEFAULT_TAXONOMY_PATH,
    DEFAULT_TPM_LIMIT,
    MIN_DURATION_SEC,
    PipelineConfig,
    cache_for_database,
    resolve_api_key,
    resolve_ffmpeg_exe,
)
from db import (
    DatabaseLockedError,
    HOT_NOUL_THRESHOLD,
    acquire_db_lock,
    count_processed_last_24h,
    get_connection,
    get_pending_tracks,
    get_summary_stats,
    get_track_by_path,
    init_db,
    load_track_archive,
    load_track_pack,
    mark_track_status,
    rebuild_packs_from_archive,
    save_decision_result,
)
from gemini_api import mask_secret, proxy_secrets
from gemini_cli import call_gemini_decide
from rate_limiter import BatchStopped, SlidingWindowRateLimiter, run_workers
from task_control import stop_requested, watch_controller
from scanner import scan_and_deduplicate
from taxonomy_adapter import compile_questions_file, validate_answers
from tempo import analyze


def _ensure_setup(config: PipelineConfig) -> None:
    _, metas = compile_questions_file(config.taxonomy_path, config.compiled_questions_path)
    init_db(config.db_path, metas=metas)


def _load_taxonomy_runtime(config: PipelineConfig) -> tuple[str, dict[str, Any]]:
    raw_tax = json.loads(config.taxonomy_path.read_text(encoding="utf-8"))
    tag_version = str(raw_tax.get("schema_version") or "1.6.0")
    compiled = json.loads(config.compiled_questions_path.read_text(encoding="utf-8"))
    return tag_version, compiled.get("questions") or {}


def _check_tagging_tools() -> str:
    secret = resolve_api_key()
    resolve_ffmpeg_exe()
    return secret


def _cli_secrets(config: PipelineConfig) -> tuple[str, ...]:
    env_keys = tuple(os.environ.get(k, "").strip() for k in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FREE_API_KEY"))
    return tuple(item for item in (*env_keys, *proxy_secrets(config.proxy_url)) if item)


def _version_key(version: str | None) -> tuple[int, ...]:
    parts = [int(part) for part in re.findall(r"\d+", version or "")]
    while parts and parts[-1] == 0:
        parts.pop()
    return tuple(parts)


async def _process_one_track(
    track_row: Any,
    config: PipelineConfig,
    rate_limiter: SlidingWindowRateLimiter,
    progress_prefix: str = "",
    tag_version: str | None = None,
    expected_questions: dict[str, Any] | None = None,
    secret: str = "",
) -> tuple[bool, int]:
    """Decrypt/transcode one track, request Decisions, and persist results."""
    track_id = int(track_row["id"])
    file_path = Path(track_row["file_path"])
    duration_sec = track_row["duration_sec"]

    if duration_sec is not None and duration_sec < MIN_DURATION_SEC:
        mark_track_status(config.db_path, track_id, "skipped_short")
        print(f"[SKIP] {file_path.name} (<{MIN_DURATION_SEC}s)")
        return True, 0

    if rate_limiter.stopped():
        raise BatchStopped(rate_limiter.stop_reason)
    replacing = track_row["status"] == "done"
    if not replacing:
        mark_track_status(config.db_path, track_id, "processing")
    t0 = time.perf_counter()
    cm = prepare_temp_mp3(file_path, config)
    tmp_mp3: Path | None = None
    try:
        tmp_mp3 = await asyncio.to_thread(cm.__enter__)
        if duration_sec is None:
            # Count decoded samples, excluding encoder delay and end padding.
            pcm = await asyncio.to_thread(subprocess.run, [
                resolve_ffmpeg_exe(), "-v", "error", "-i", str(tmp_mp3),
                "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"
            ], capture_output=True, check=True, timeout=120)
            duration_sec = len(pcm.stdout) / 16000
            if not duration_sec:
                raise ValueError("No decoded audio")
            with closing(get_connection(config.db_path)) as conn, conn:
                conn.execute("UPDATE tracks SET duration_sec=? WHERE id=?", (duration_sec, track_id))
            if duration_sec < MIN_DURATION_SEC:
                mark_track_status(config.db_path, track_id, "skipped_short")
                print(f"[SKIP] {file_path.name} (<{MIN_DURATION_SEC}s)")
                return True, 0
        try:
            pulse = await asyncio.to_thread(analyze, tmp_mp3)
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            print(f"[BPM] {file_path.name}: {exc}", file=sys.stderr)
            pulse = None
        mp3_bytes = tmp_mp3.stat().st_size

        est_tokens = rate_limiter.estimate_tokens(duration_sec)
        reservation = await rate_limiter.acquire(est_tokens)

        resp = await call_gemini_decide(
            mp3_path=tmp_mp3,
            compiled_questions_path=config.compiled_questions_path,
            config=config,
            rate_limiter=rate_limiter,
            estimated_tokens=est_tokens,
        )

        expected = expected_questions
        if expected is None:
            expected = json.loads(config.compiled_questions_path.read_text(encoding="utf8"))["questions"]
        validate_answers(resp.get("answers"), expected)
        resolved_ver = tag_version or json.loads(config.taxonomy_path.read_text(encoding="utf8"))["schema_version"]
        in_tokens, _ = save_decision_result(
            db_path=config.db_path,
            track_id=track_id,
            model=config.model,
            audio_bytes_sent=mp3_bytes,
            response=resp,
            bpm=pulse[0] if pulse else None,
            tag_version=resolved_ver,
        )
        await rate_limiter.reconcile(reservation, in_tokens, duration_sec=duration_sec)

        elapsed = time.perf_counter() - t0
        print(
            f"{progress_prefix}[OK] id={track_id} | {file_path.name} | "
            f"mp3={mp3_bytes/1024:.0f}KB | tokens={in_tokens} | {elapsed:.1f}s",
            flush=True,
        )
        return True, in_tokens
    except BatchStopped as exc:
        rate_limiter.stop_reason = mask_secret(str(exc), secret, *proxy_secrets(config.proxy_url))
        if not replacing:
            mark_track_status(config.db_path, track_id, "pending")
        raise
    except DecryptorNotFoundError as exc:
        if not replacing:
            mark_track_status(config.db_path, track_id, "skipped_no_decryptor", str(exc)[:1000])
        print(f"{progress_prefix}[SKIP] id={track_id} | {file_path.name} | {exc}", flush=True)
        return True, 0
    except Exception as exc:
        err_text = mask_secret(str(exc), secret, *proxy_secrets(config.proxy_url))
        if not replacing:
            mark_track_status(config.db_path, track_id, "error", err_text[:1000])
        elapsed = time.perf_counter() - t0
        print(
            f"{progress_prefix}[ERR] id={track_id} | {file_path.name} | {elapsed:.1f}s | {err_text}",
            file=sys.stderr,
            flush=True,
        )
        return False, 0
    finally:
        if tmp_mp3 is not None:
            await asyncio.to_thread(cm.__exit__, None, None, None)


def _print_track_inspection(config: PipelineConfig, file_path: Path, *, full: bool = False) -> None:
    with snapshot(config.db_path) as conn:
        if conn is None:
            print("请先扫描音乐目录")
            return
        t = conn.execute("SELECT * FROM tracks WHERE file_path = ?", (str(file_path),)).fetchone()
        if not t:
            print(f"Track not found in DB: {file_path}")
            return
        tid = int(t["id"])
        tables = tables_in(conn)
        qmeta = {
            r["question_id"]: (r["name"], r["category"], r["rowid"])
            for r in conn.execute("SELECT rowid, question_id, name, category FROM taxonomy_questions")
        }
        print(f"=== Track #{tid}: {t['file_name']} ===")
        print(f"Status: {t['status']} | Duration: {t['duration_sec']}s | BPM: {dict(t).get('bpm') or '—'} | Tokens: {t['input_tokens']} | Sent MP3: {t['audio_bytes_sent']} bytes")

        archive = load_track_archive(conn, tid) if "track_decisions_archive" in tables else None
        pack = load_track_pack(conn, tid) if ("track_decision_packs" in tables and "decision_layouts" in tables) else None

        if full and archive is not None:
            answers = archive.get("answers") or {}
            print(f"\n[Archive] Full raw payload loaded ({len(answers)} questions)")
            choices = [(qid, a) for qid, a in answers.items() if a.get("type") == "choice"]
            scores = [(qid, a) for qid, a in answers.items() if a.get("type") == "score"]
            nouls = [(qid, a) for qid, a in answers.items() if a.get("type") == "noul"]
            choices.sort(key=lambda x: qmeta.get(x[0], ("", "", 10**9))[2])
            scores.sort(key=lambda x: qmeta.get(x[0], ("", "", 10**9))[2])
            nouls.sort(key=lambda x: -float(x[1].get("noul", 0.0)))

            print(f"\n-- Choice ({len(choices)} groups) --")
            for qid, a in choices:
                name = qmeta.get(qid, (qid, "", 0))[0]
                print(f"  {qid} ({name}): {a.get('choice')} (conf={float(a.get('confidence', 0.0)):.3f})")

            print(f"\n-- Score ({len(scores)} items) --")
            for qid, a in scores:
                name = qmeta.get(qid, (qid, "", 0))[0]
                print(f"  {qid} ({name}): {float(a.get('score', 0.0)):.2f} (conf={float(a.get('confidence', 0.0)):.3f})")

            print(f"\n-- All Noul Tags ({len(nouls)} items, sorted by prob) --")
            for qid, a in nouls:
                name, cat, _ = qmeta.get(qid, (qid, "", 0))
                print(f"  [{cat}] {qid} ({name}): p={float(a.get('noul', 0.0)):.4f} (conf={float(a.get('confidence', 0.0)):.3f})")
            return

        if pack is None:
            print("\nTrack has no saved decision pack yet.")
            return

        print("\n-- Choice (8 groups) --")
        for qid, val in sorted(pack["choices"].items(), key=lambda x: qmeta.get(x[0], ("", "", 10**9))[2]):
            name = qmeta.get(qid, (qid, "", 0))[0]
            print(f"  {qid} ({name}): {val}")

        print("\n-- Score (base / mood / scene) --")
        for qid, val in sorted(pack["scores"].items(), key=lambda x: qmeta.get(x[0], ("", "", 10**9))[2]):
            name = qmeta.get(qid, (qid, "", 0))[0]
            print(f"  {qid} ({name}): {val:.2f}")

        print("\n-- Top Positive Noul Tags (prob >= 0.5, top 25) --")
        top_nouls = sorted(
            ((qid, p) for qid, p in pack["nouls"].items() if p >= 0.5),
            key=lambda x: -x[1],
        )[:25]
        for qid, p in top_nouls:
            name, cat, _ = qmeta.get(qid, (qid, "", 0))
            print(f"  [{cat}] {qid} ({name}): p={p:.3f}")


def cmd_scan(config: PipelineConfig) -> None:
    init_db(config.db_path)
    stats = scan_and_deduplicate(config)
    print("Scan & deduplication complete:")
    for k, v in stats.items():
        print(f"  {k}: {v}")


def cmd_tag_one(config: PipelineConfig, target_path: Path) -> int:
    target_path = target_path.expanduser().resolve(strict=True)
    secret = _check_tagging_tools()
    _ensure_setup(config)
    row = get_track_by_path(config.db_path, target_path)
    if row is None:
        print("Track not yet in DB, running scan first...")
        scan_and_deduplicate(config)
        row = get_track_by_path(config.db_path, target_path)
        if row is None:
            print(f"File not found after scan: {target_path}", file=sys.stderr)
            return 1

    daily_used = count_processed_last_24h(config.db_path)
    limiter = SlidingWindowRateLimiter(
        rpm_limit=config.rpm_limit,
        tpm_limit=config.tpm_limit,
        rpd_limit=config.rpd_limit,
        initial_daily_used=daily_used,
    )
    tag_ver, expected_qs = _load_taxonomy_runtime(config)
    ok, _ = asyncio.run(
        _process_one_track(
            row,
            config,
            limiter,
            progress_prefix="[TAG] ",
            tag_version=tag_ver,
            expected_questions=expected_qs,
            secret=secret,
        )
    )
    if ok:
        _print_track_inspection(config, target_path)
        return 0
    return 1


async def _run_batch(config: PipelineConfig, include_errors: bool, limit: int | None, upgrade: bool = False) -> int:
    tag_ver, expected_qs = _load_taxonomy_runtime(config)
    if upgrade:
        with snapshot(config.db_path) as conn:
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(tracks)")}
            current = _version_key(tag_ver)
            rows = [
                row for row in conn.execute(
                    f"SELECT * FROM tracks WHERE status='done' AND {eligible_sql(cols)} ORDER BY id"
                ) if _version_key(row["tag_version"]) < current
            ]
    else:
        rows = get_pending_tracks(config.db_path, include_errors=include_errors)
    rows = tracks_in_directory(rows, config.music_dir, limit)
    total = len(rows)
    if total == 0:
        print("No pending tracks to process.")
        return 0

    secret = _check_tagging_tools()
    daily_used = count_processed_last_24h(config.db_path)
    # Seed prompt estimate from any already-completed tracks in DB
    conn = get_connection(config.db_path)
    try:
        sample = conn.execute(
            "SELECT input_tokens, duration_sec FROM tracks WHERE status = 'done' AND input_tokens > 0 AND duration_sec > 0 LIMIT 10"
        ).fetchall()
    finally:
        conn.close()

    default_prompt = 12_000
    if sample:
        est_prompts = [max(1000, int(r["input_tokens"] - r["duration_sec"] * 32.0)) for r in sample]
        default_prompt = int(sum(est_prompts) / len(est_prompts))

    limiter = SlidingWindowRateLimiter(
        rpm_limit=config.rpm_limit,
        tpm_limit=config.tpm_limit,
        rpd_limit=config.rpd_limit,
        initial_daily_used=daily_used,
        default_prompt_tokens=default_prompt,
    )

    print(
        f"Starting batch run: {total} tracks | concurrency={config.max_concurrency} | "
        f"RPM<={config.rpm_limit} | TPM<={config.tpm_limit} | RPD_used={daily_used}/{config.rpd_limit} | "
        f"proxy={bool(config.proxy_url)}",
        flush=True,
    )

    ok_count = 0
    err_count = 0
    total_tokens = 0
    t_start = time.perf_counter()


    async def process(idx, row):
        nonlocal ok_count, err_count, total_tokens
        try:
            ok, tokens = await _process_one_track(
                row, config, limiter, progress_prefix=f"[{idx}/{total}] ",
                tag_version=tag_ver, expected_questions=expected_qs,
                secret=secret,
            )
        except BatchStopped:
            return
        if ok:
            ok_count += 1
            total_tokens += tokens
        else:
            err_count += 1

    await run_workers(rows, config.max_concurrency, process, limiter.stopped)
    if limiter.stopped():
        print(f"[STOP] {mask_secret(limiter.stop_reason, secret, *proxy_secrets(config.proxy_url))}", flush=True)
        return 75

    elapsed = time.perf_counter() - t_start
    print(
        f"\nBatch finished in {elapsed:.1f}s: ok={ok_count}, err={err_count}, total_input_tokens={total_tokens}",
        flush=True,
    )
    return 0 if err_count == 0 else 1


def cmd_run(config: PipelineConfig, rescan: bool, include_errors: bool, limit: int | None, upgrade: bool = False) -> int:
    first_run = not config.db_path.exists()
    _ensure_setup(config)
    if rescan or first_run:
        stats = scan_and_deduplicate(config)
        print("Scan summary:", stats, flush=True)
    if stop_requested():
        return 0
    return asyncio.run(_run_batch(config, include_errors=include_errors, limit=limit, upgrade=upgrade))


def cmd_status(config: PipelineConfig) -> None:
    if not config.db_path.exists():
        print("Database does not exist yet.")
        return
    stats = get_summary_stats(config.db_path)
    print("Database summary:")
    for row in stats["breakdown"]:
        print(f"  status={row['status']} | is_duplicate={row['is_duplicate']} -> {row['cnt']}")
    print(f"  total_input_tokens={stats['total_input_tokens']} | avg_input_tokens={stats['avg_input_tokens']}")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Local Music MIR Tagging Pipeline (Gemini Decisions API + SQLite)")
    p.add_argument("--music-dir", type=Path, default=DEFAULT_MUSIC_DIR)
    p.add_argument("--taxonomy", type=Path, default=DEFAULT_TAXONOMY_PATH)
    p.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    p.add_argument("--proxy", type=str, default=DEFAULT_PROXY_URL)
    p.add_argument("--concurrency", type=int, default=DEFAULT_MAX_CONCURRENCY)
    p.add_argument("--rpm", type=int, default=DEFAULT_RPM_LIMIT)
    p.add_argument("--tpm", type=int, default=DEFAULT_TPM_LIMIT)
    p.add_argument("--rpd", type=int, default=DEFAULT_RPD_LIMIT)

    sub = p.add_subparsers(dest="command", required=True)
    scan = sub.add_parser("scan", help="Scan music directory, deduplicate, and save to SQLite")
    scan.add_argument("--metadata-only", action="store_true", help="Skip local audio analysis")

    p_test = sub.add_parser("tag-one", aliases=["test-one"], help="Tag a single track, including a previously tagged one")
    p_test.add_argument("--path", type=Path, required=True)

    p_run = sub.add_parser("run", help="Process all pending tracks in SQLite")
    p_run.add_argument("--rescan", action="store_true", help="Rescan directory before processing")
    p_run.add_argument("--no-retry-errors", action="store_true", help="Skip tracks in error state")
    p_run.add_argument("--upgrade", action="store_true", help="Retag completed tracks with an older taxonomy version")
    p_run.add_argument("--limit", type=int, default=None, help="Limit number of tracks to process")

    sub.add_parser("status", help="Show SQLite processing summary")

    p_insp = sub.add_parser("inspect", help="Inspect saved tags for a track path")
    p_insp.add_argument("--path", type=Path, required=True)
    p_insp.add_argument("--full", action="store_true", help="Read full raw probabilities and confidence from archive")

    p_reb = sub.add_parser(
        "rebuild-packs",
        help="Rebuild binary decision packs and high-relevance decision_nouls from track_decisions_archive",
    )
    p_reb.add_argument(
        "--threshold",
        type=float,
        default=HOT_NOUL_THRESHOLD,
        help="Minimum prob_true to keep in SQL decision_nouls table (default: 0.50)",
    )

    return p


def resolve_compiled_questions_path(db_path: Path, taxonomy_path: Path | None = None) -> Path:
    """Derive a per-database (and per-taxonomy) path for compiled Decisions questions."""
    cache_dir = cache_for_database(db_path.expanduser().resolve())
    if taxonomy_path is None:
        return cache_dir / "compiled_questions.json"
    tax_resolved = taxonomy_path.expanduser().resolve()
    if tax_resolved == DEFAULT_TAXONOMY_PATH.resolve():
        return cache_dir / "compiled_questions.json"
    digest = hashlib.sha256(os.path.normcase(str(tax_resolved)).encode("utf-8")).hexdigest()[:12]
    return cache_dir / f"compiled_questions.{digest}.json"


def build_config(args: argparse.Namespace) -> PipelineConfig:
    """Build PipelineConfig from parsed CLI arguments with isolated compiled-questions storage."""
    db_path = args.db.expanduser().resolve()
    taxonomy_path = args.taxonomy.expanduser().resolve()
    return PipelineConfig(
        music_dir=args.music_dir.expanduser().resolve() if args.music_dir else None,
        analyze_audio=not getattr(args, "metadata_only", False),
        taxonomy_path=taxonomy_path,
        db_path=db_path,
        compiled_questions_path=resolve_compiled_questions_path(db_path, taxonomy_path),
        proxy_url=args.proxy,
        rpm_limit=args.rpm,
        tpm_limit=args.tpm,
        rpd_limit=args.rpd,
        max_concurrency=args.concurrency,
    )


def main() -> int:
    watch_controller()
    parser = build_parser()
    args = parser.parse_args()
    if min(args.concurrency, args.rpm, args.tpm) < 1 or args.rpd < 0 or (getattr(args, "limit", None) or 0) < 0:
        parser.error("并发、RPM 和 TPM 必须为正数，RPD 和首数不得小于零")
    if args.command in ("scan", "run", "tag-one", "test-one") and args.music_dir is None:
        parser.error("请通过 --music-dir 指定本机音乐目录，或设置 ENCORE_MUSIC_DIR 环境变量")
    config = build_config(args)

    def _dispatch() -> int:
        if args.command == "scan":
            cmd_scan(config)
            return 0
        if args.command in ("tag-one", "test-one"):
            return cmd_tag_one(config, args.path)
        if args.command == "run":
            return cmd_run(
                config,
                rescan=args.rescan,
                include_errors=not args.no_retry_errors,
                limit=args.limit,
                upgrade=args.upgrade,
            )
        if args.command == "status":
            cmd_status(config)
            return 0
        if args.command == "inspect":
            _print_track_inspection(config, args.path.expanduser().resolve(), full=args.full)
            return 0
        if args.command == "rebuild-packs":
            res = rebuild_packs_from_archive(config.db_path, hot_threshold=args.threshold)
            print("Rebuild from archive complete:")
            print(
                f"  rebuilt_tracks: {res['rebuilt_tracks']} | "
                f"hot_noul_rows (>={res['hot_threshold']}): {res['hot_noul_rows']}"
            )
            return 0
        return 1

    # Hold one OS lock per database across both the CLI and web launchers.
    try:
        if args.command in ("scan", "run", "tag-one", "test-one", "rebuild-packs"):
            with acquire_db_lock(config.db_path):
                return _dispatch()
        return _dispatch()
    except BatchStopped as exc:
        print(mask_secret(str(exc), *_cli_secrets(config)), file=sys.stderr)
        return 75
    except (DatabaseLockedError, OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
        print(mask_secret(str(exc), *_cli_secrets(config)), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
