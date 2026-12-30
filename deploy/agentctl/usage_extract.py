#!/usr/bin/python3 -I
"""Extract usage records from Claude Code and Codex CLI JSONL session logs.

Reads only from a fixed allowlist of numeric and identifier fields so prompts,
answers, file contents, and tool outputs are never parsed into output records.
Compatible with Python 3.9+ standard library only.
"""

from __future__ import annotations

import contextlib
import datetime
import errno
import hashlib
import json
import math
import os
import pwd
import re
import secrets
import stat
import sys
import time
from typing import Any

PARSER_VERSION = 1
MAX_TOKEN_VALUE = 10**9
MAX_READ_BYTES = 64 * 1024 * 1024
MAX_RECORDS_PER_POLL = 5000
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
RESPONSE_OVERHEAD_BYTES = 256  # Envelope, cursor, skip counts, and newline.
MAX_TS_MS = 253402300799999  # 9999-12-31T23:59:59.999Z
MAX_SESSION_META_READ_BYTES = 512 * 1024
MAX_CURSOR_STATE_BYTES = 4 * 1024 * 1024

META_FILE_PREFIX = ".meta-"
CURSOR_FILE_PREFIX = ".cursor-"
META_FILE_MAX_AGE_SECONDS = 7 * 86400
TEMP_FILE_MAX_AGE_SECONDS = 300
SWEEP_INTERVAL_SECONDS = 300.0
CODEX_MATCH_CACHE_MAX = 2048

_CODEX_MATCH_CACHE: dict[tuple[int, int, int, int, str, float], bool] = {}
_LAST_SWEEP_AT: dict[tuple[int, int, str], float] = {}

MODEL_RE = re.compile(r"^[A-Za-z0-9._:/@-]{1,100}$")
ID_CLEAN_RE = re.compile(r"[^A-Za-z0-9._:/@-]+")
SERVICE_TIERS = frozenset({"standard", "priority", "batch", "flex", "scale", "fast"})
CODEX_PLAN_TYPES = frozenset({"free", "go", "plus", "pro", "team", "business", "enterprise", "edu"})
LIMIT_WINDOWS = {300: "5h", 10080: "7d"}
MAX_USED_PERCENT = 105


TRANSCRIPT_ID_RE = re.compile(r"^[0-9a-f]{8}$")
CLAUDE_TRANSCRIPT_PATH_RE = re.compile(
    r"^/home/agent/\.claude/projects/([A-Za-z0-9_.-]+)/([0-9a-f-]{36}\.jsonl)$"
)
CLAUDE_JSONL_RE = re.compile(r"^[0-9a-f-]{36}\.jsonl$|^[A-Za-z0-9_.-]+\.jsonl$")
ARENA_LOGS = "/srv/holt/arena-logs"
CODEX_JSONL_RE = re.compile(r"^[A-Za-z0-9_.-]+\.jsonl$")
UUID_DIR_RE = re.compile(r"^[0-9a-f-]{36}$")
SAFE_SUBDIR_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def _reject_constant(arg: str) -> None:
    raise ValueError(f"invalid JSON constant: {arg}")


def _json_loads_strict(text: str) -> Any:
    return json.loads(text, parse_constant=_reject_constant)


def _valid_token(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value < 0 or value >= MAX_TOKEN_VALUE:
        return None
    return value


def _optional_token(mapping: dict[str, Any], key: str, default: int = 0) -> int | None:
    if key not in mapping or mapping[key] is None:
        return default
    return _valid_token(mapping[key])


def _parse_ts_ms(raw: object) -> int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        if raw < 0:
            return None
        ms = raw * 1000 if raw < 10**11 else raw
        return ms if 0 <= ms <= MAX_TS_MS else None
    if isinstance(raw, float):
        if not math.isfinite(raw) or raw < 0:
            return None
        ms = int(raw * 1000) if raw < 10**11 else int(raw)
        return ms if 0 <= ms <= MAX_TS_MS else None
    if not isinstance(raw, str) or not raw:
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    try:
        ts_sec = dt.timestamp()
    except (OverflowError, OSError, ValueError):
        return None
    if not math.isfinite(ts_sec):
        return None
    ms = int(ts_sec * 1000)
    return ms if 0 <= ms <= MAX_TS_MS else None


def _sanitize_model(raw: object) -> str:
    if isinstance(raw, str) and MODEL_RE.fullmatch(raw):
        return raw
    return "unknown"


def _sanitize_id(raw: object, max_len: int = 100) -> str:
    if not isinstance(raw, str) or not raw:
        return "unknown"
    cleaned = ID_CLEAN_RE.sub("", raw)[:max_len]
    return cleaned if cleaned else "unknown"


def _sanitize_tier(raw: object) -> str:
    if raw is None or raw == "":
        return "standard"
    if isinstance(raw, str) and raw in SERVICE_TIERS:
        return raw
    return "unknown"


def _claude_rec_supersedes(rec: dict[str, Any], existing: dict[str, Any] | None) -> bool:
    if existing is None:
        return True
    rec_total = int(rec["output_tokens"]) + int(rec["reasoning_tokens"])
    old_total = int(existing["output_tokens"]) + int(existing["reasoning_tokens"])
    if rec_total != old_total:
        return rec_total > old_total
    return int(rec["output_tokens"]) > int(existing["output_tokens"])


def _build_record(
    *,
    ts: int,
    provider: str,
    model: str,
    native_session_id: str,
    dedupe_id: str,
    service_tier: str,
    input_tokens: int,
    cache_read_tokens: int,
    cache_write_5m_tokens: int,
    cache_write_1h_tokens: int,
    output_tokens: int,
    reasoning_tokens: int,
    web_search_requests: int,
    cache_split_assumed: bool,
) -> dict[str, Any]:
    return {
        "ts": ts,
        "provider": provider,
        "model": model,
        "native_session_id": native_session_id,
        "dedupe_id": dedupe_id,
        "service_tier": service_tier,
        "input_tokens": input_tokens,
        "cache_read_tokens": cache_read_tokens,
        "cache_write_5m_tokens": cache_write_5m_tokens,
        "cache_write_1h_tokens": cache_write_1h_tokens,
        "output_tokens": output_tokens,
        "reasoning_tokens": reasoning_tokens,
        "web_search_requests": web_search_requests,
        "cache_split_assumed": cache_split_assumed,
        "parser_version": PARSER_VERSION,
    }


def _extract_claude_line(
    obj: dict[str, Any], fallback_session_id: str
) -> tuple[dict[str, Any] | None, str]:
    """Return (record, status) where status is 'ok', 'ignore', or 'unknown_shape'."""
    msg = obj.get("message")
    if not isinstance(msg, dict) or "usage" not in msg:
        return None, "ignore"
    if msg.get("model") == "<synthetic>":
        return None, "ignore"

    usage = msg.get("usage")
    if not isinstance(usage, dict):
        return None, "unknown_shape"

    ts = _parse_ts_ms(obj.get("timestamp"))
    if ts is None:
        return None, "unknown_shape"

    raw_mid = msg.get("id")
    if not isinstance(raw_mid, str) or not raw_mid.strip():
        return None, "unknown_shape"
    dedupe_id = _sanitize_id(raw_mid, 200)
    if dedupe_id == "unknown":
        return None, "unknown_shape"

    input_tokens = _valid_token(usage.get("input_tokens"))
    output_tokens_raw = _valid_token(usage.get("output_tokens"))
    cache_read_tokens = _optional_token(usage, "cache_read_input_tokens", 0)
    cache_creation_total = _optional_token(usage, "cache_creation_input_tokens", 0)
    if (
        input_tokens is None
        or output_tokens_raw is None
        or cache_read_tokens is None
        or cache_creation_total is None
    ):
        return None, "unknown_shape"

    cache_split_assumed = False
    cache_write_5m = 0
    cache_write_1h = 0
    cache_creation = usage.get("cache_creation")
    if cache_creation is not None:
        if not isinstance(cache_creation, dict):
            return None, "unknown_shape"
        c5 = _optional_token(cache_creation, "ephemeral_5m_input_tokens", 0)
        c1 = _optional_token(cache_creation, "ephemeral_1h_input_tokens", 0)
        if c5 is None or c1 is None:
            return None, "unknown_shape"
        if (
            "ephemeral_5m_input_tokens" not in cache_creation
            and "ephemeral_1h_input_tokens" not in cache_creation
            and cache_creation_total > 0
        ):
            cache_write_5m = cache_creation_total
            cache_split_assumed = True
        elif cache_creation_total > 0 and c5 + c1 == 0:
            cache_write_5m = cache_creation_total
            cache_split_assumed = True
        else:
            cache_write_5m = c5
            cache_write_1h = c1
    elif cache_creation_total > 0:
        cache_write_5m = cache_creation_total
        cache_split_assumed = True

    details = usage.get("output_tokens_details")
    thinking_tokens = 0
    if details is not None:
        if not isinstance(details, dict):
            return None, "unknown_shape"
        parsed_thinking = _optional_token(details, "thinking_tokens", 0)
        if parsed_thinking is None:
            return None, "unknown_shape"
        thinking_tokens = parsed_thinking

    includes_thinking_flag = usage.get("output_tokens_includes_thinking")
    if includes_thinking_flag is False or (
        includes_thinking_flag is not True and thinking_tokens > output_tokens_raw
    ):
        output_tokens = output_tokens_raw
    else:
        output_tokens = max(0, output_tokens_raw - thinking_tokens)

    stu = usage.get("server_tool_use")
    web_search_requests = 0
    if stu is not None:
        if not isinstance(stu, dict):
            return None, "unknown_shape"
        parsed_ws = _optional_token(stu, "web_search_requests", 0)
        if parsed_ws is None:
            return None, "unknown_shape"
        web_search_requests = parsed_ws

    native_session_id = (
        _sanitize_id(obj.get("sessionId"), 100)
        if isinstance(obj.get("sessionId"), str) and obj.get("sessionId")
        else _sanitize_id(fallback_session_id, 100)
    )

    raw_tier = "fast" if usage.get("speed") == "fast" else usage.get("service_tier")

    return (
        _build_record(
            ts=ts,
            provider="claude",
            model=_sanitize_model(msg.get("model")),
            native_session_id=native_session_id,
            dedupe_id=dedupe_id,
            service_tier=_sanitize_tier(raw_tier),
            input_tokens=input_tokens,
            cache_read_tokens=cache_read_tokens,
            cache_write_5m_tokens=cache_write_5m,
            cache_write_1h_tokens=cache_write_1h,
            output_tokens=output_tokens,
            reasoning_tokens=thinking_tokens,
            web_search_requests=web_search_requests,
            cache_split_assumed=cache_split_assumed,
        ),
        "ok",
    )


def _normalize_codex_totals(tot: dict[str, Any], info: dict[str, Any]) -> tuple[int, int, int, int, int, int] | None:
    raw_in = _valid_token(tot.get("input_tokens"))
    raw_cached = _optional_token(tot, "cached_input_tokens", 0)
    raw_cw = _optional_token(tot, "cache_write_input_tokens", 0)
    raw_out = _valid_token(tot.get("output_tokens"))
    raw_reas = _optional_token(tot, "reasoning_output_tokens", 0)
    raw_total = _optional_token(tot, "total_tokens", -1)
    if (
        raw_in is None
        or raw_cached is None
        or raw_cw is None
        or raw_out is None
        or raw_reas is None
    ):
        return None
    if "total_tokens" not in tot or tot["total_tokens"] is None:
        raw_total = raw_in + raw_out
    elif raw_total is None:
        return None

    uncached_in = raw_in - raw_cached if raw_cached <= raw_in else raw_in

    # Distinguish reasoning-included-in-output vs reasoning-separate conventions.
    total_inc = info.get("total_usage_includes_reasoning")
    last_inc = info.get("last_usage_includes_reasoning")
    if raw_reas > 0 and raw_total == raw_in + raw_out + raw_reas:
        vis_out = raw_out
    elif raw_reas > raw_out:
        vis_out = raw_out
    elif total_inc is False or (total_inc is None and last_inc is False):
        vis_out = raw_out
    else:
        vis_out = max(0, raw_out - raw_reas)

    return (raw_total, uncached_in, raw_cached, raw_cw, vis_out, raw_reas)


def _codex_limit_records(
    payload: dict[str, Any], observed_at: int,
) -> tuple[list[dict[str, Any]], int]:
    limits = payload.get("rate_limits")
    if not isinstance(limits, dict):
        return [], 0
    # A null limit_id is the main Codex bucket, like a missing one.
    if limits.get("limit_id") not in (None, "codex"):
        return [], 1
    plan = limits.get("plan_type")
    plan_type = plan if isinstance(plan, str) and plan in CODEX_PLAN_TYPES else None
    raw_credits = limits.get("credits")
    credits: dict[str, Any] = {}
    if isinstance(raw_credits, dict):
        for key in ("has_credits", "unlimited"):
            if type(raw_credits.get(key)) is bool:
                credits[key] = raw_credits[key]
        balance = raw_credits.get("balance")
        if type(balance) in (int, float) and -1e100 <= balance <= 1e100:
            credits["balance"] = balance
    if credits and len(json.dumps(credits).encode("ascii")) > 200:
        credits = {}

    records = []
    skipped = 0
    for key in ("primary", "secondary"):
        reading = limits.get(key)
        if not isinstance(reading, dict):
            continue
        minutes = reading.get("window_minutes")
        percent = reading.get("used_percent")
        resets = reading.get("resets_at")
        if type(percent) in (int, float) and percent > MAX_USED_PERCENT:
            skipped += 1
            continue
        if type(minutes) is not int or minutes not in LIMIT_WINDOWS:
            continue
        if type(percent) not in (int, float) or not 0 <= percent:
            continue
        if type(resets) is not int or not 0 <= resets <= MAX_TS_MS // 1000:
            continue
        records.append({
            "observed_at": observed_at,
            "window": LIMIT_WINDOWS[minutes],
            "window_minutes": minutes,
            "used_percent": percent,
            "resets_at": resets,
            "plan_type": plan_type,
            "credits": credits or None,
        })
    return records, skipped


def _extract_codex_usage(
    payload: dict[str, Any],
    ts: int | None,
    min_ts_ms: int | None,
    model: str,
    rollout_id: str,
    previous: tuple[int, int, int, int, int, int],
) -> tuple[dict[str, Any] | None, tuple[int, int, int, int, int, int], bool]:
    info = payload.get("info")
    if info is None:
        return None, previous, False
    totals = info.get("total_token_usage") if isinstance(info, dict) else None
    if not isinstance(totals, dict) or ts is None:
        return None, previous, True
    norm = _normalize_codex_totals(totals, info)
    if norm is None:
        return None, previous, True
    raw_total, uncached_in, cache_read, cache_write, visible_out, reasoning = norm
    if raw_total <= previous[0]:
        return None, previous, False
    if min_ts_ms is not None and ts < min_ts_ms:
        return None, norm, False

    record = _build_record(
        ts=ts,
        provider="codex",
        model=model,
        native_session_id=rollout_id,
        dedupe_id=f"{rollout_id}:{raw_total}",
        service_tier=_sanitize_tier(payload.get("service_tier") or info.get("service_tier")),
        input_tokens=max(0, uncached_in - previous[1]),
        cache_read_tokens=max(0, cache_read - previous[2]),
        cache_write_5m_tokens=max(0, cache_write - previous[3]),
        cache_write_1h_tokens=0,
        output_tokens=max(0, visible_out - previous[4]),
        reasoning_tokens=max(0, reasoning - previous[5]),
        web_search_requests=0,
        cache_split_assumed=False,
    )
    return record, norm, False


def _record_json_bytes(rec: dict[str, Any]) -> int:
    # json.dumps emits ASCII by default. Include the list separator.
    return len(json.dumps(rec)) + 2


def extract_from_fd(
    fd: int,
    *,
    offset: int = 0,
    state: dict[str, Any] | None = None,
    min_ts_ms: int | None = None,
    fallback_session_id: str = "unknown",
    max_records: int | None = None,
    max_bytes: int | None = None,
) -> dict[str, Any]:
    """Read complete JSONL lines from `fd` starting at `offset` and extract usage records."""
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise OSError("not a regular file")

    prev_state = state if isinstance(state, dict) else {}
    if offset < 0 or offset > info.st_size:
        offset = 0
        prev_state = {}

    model = _sanitize_model(prev_state.get("model")) if "model" in prev_state else "unknown"
    rollout_id = (
        _sanitize_id(prev_state.get("rollout_id"), 100)
        if prev_state.get("rollout_id")
        else _sanitize_id(fallback_session_id, 100)
    )
    raw_prev = prev_state.get("codex_prev")
    if (
        isinstance(raw_prev, list)
        and len(raw_prev) == 6
        and all(not isinstance(x, bool) and isinstance(x, int) and x >= 0 for x in raw_prev)
    ):
        codex_prev: tuple[int, int, int, int, int, int] = (
            raw_prev[0],
            raw_prev[1],
            raw_prev[2],
            raw_prev[3],
            raw_prev[4],
            raw_prev[5],
        )
    else:
        codex_prev = (0, 0, 0, 0, 0, 0)

    os.lseek(fd, offset, os.SEEK_SET)
    chunks: list[bytes] = []
    remaining = MAX_READ_BYTES
    while remaining > 0:
        chunk = os.read(fd, min(65536, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    data = b"".join(chunks)

    claude_by_id: dict[str, dict[str, Any]] = {}
    codex_records: list[dict[str, Any]] = []
    limit_records: list[dict[str, Any]] = []
    skipped_unparsed = 0
    skipped_unknown_shape = 0
    emitted_bytes = 0
    truncated = False
    pos = 0

    while (nl := data.find(b"\n", pos)) != -1:
        line_start = pos
        raw_line = data[pos:nl]
        pos = nl + 1

        line_bytes = raw_line.rstrip(b"\r")
        if not line_bytes:
            continue
        has_usage = b"usage" in line_bytes
        has_token_count = b"token_count" in line_bytes
        has_gemini = b'"gemini"' in line_bytes
        if (
            not has_usage
            and not has_token_count
            and not has_gemini
            and b"turn_context" not in line_bytes
            and b"session_meta" not in line_bytes
        ):
            continue

        try:
            text = line_bytes.decode("utf-8")
            obj = _json_loads_strict(text)
        except Exception:
            if has_usage or has_token_count or has_gemini:
                skipped_unparsed += 1
            continue

        try:
            if not isinstance(obj, dict):
                if has_usage or has_token_count or has_gemini:
                    skipped_unknown_shape += 1
                continue

            top_type = obj.get("type")
            payload = obj.get("payload")

            if top_type == "session_meta" and isinstance(payload, dict):
                raw_sid = payload.get("id")
                if isinstance(raw_sid, str) and raw_sid:
                    rollout_id = _sanitize_id(raw_sid, 100)
                continue

            if top_type == "turn_context" and isinstance(payload, dict):
                raw_model = payload.get("model")
                if isinstance(raw_model, str) and raw_model:
                    model = _sanitize_model(raw_model)
                continue

            is_gemini = obj.get("provider") == "gemini"
            is_codex = top_type == "event_msg" and isinstance(payload, dict) and payload.get("type") == "token_count"
            new_codex_prev = codex_prev
            new_limits = []
            skipped_limits = 0
            unknown = False
            if is_gemini:
                ts = _parse_ts_ms(obj.get("ts"))
                inp = _optional_token(obj, "input_tokens", 0)
                cr = _optional_token(obj, "cache_read_tokens", 0)
                out_tok = _optional_token(obj, "output_tokens", 0)
                reas = _optional_token(obj, "reasoning_tokens", 0)
                ws = _optional_token(obj, "web_search_requests", 0)
                if ts is None or None in (inp, cr, out_tok, reas, ws):
                    skipped_unknown_shape += 1
                    continue
                if min_ts_ms is not None and ts < min_ts_ms:
                    continue
                if inp + cr + out_tok + reas + ws == 0:
                    continue
                raw_dedupe = obj.get("dedupe_id")
                if not isinstance(raw_dedupe, str) or not raw_dedupe:
                    skipped_unknown_shape += 1
                    continue
                raw_sid = obj.get("native_session_id")
                native_sid = (
                    _sanitize_id(raw_sid, 100)
                    if isinstance(raw_sid, str) and raw_sid
                    else _sanitize_id(fallback_session_id, 100)
                )
                rec = _build_record(
                    ts=ts,
                    provider="gemini",
                    model=_sanitize_model(obj.get("model")),
                    native_session_id=native_sid,
                    dedupe_id=_sanitize_id(raw_dedupe, 200),
                    service_tier=_sanitize_tier(obj.get("service_tier")),
                    input_tokens=inp,
                    cache_read_tokens=cr,
                    cache_write_5m_tokens=0,
                    cache_write_1h_tokens=0,
                    output_tokens=out_tok,
                    reasoning_tokens=reas,
                    web_search_requests=ws,
                    cache_split_assumed=False,
                )
            elif is_codex:
                ts = _parse_ts_ms(obj.get("timestamp"))
                if ts is not None and (min_ts_ms is None or ts >= min_ts_ms):
                    new_limits, skipped_limits = _codex_limit_records(payload, ts)
                rec, new_codex_prev, unknown = _extract_codex_usage(
                    payload, ts, min_ts_ms, model, rollout_id, codex_prev,
                )
            else:
                msg = obj.get("message")
                if not isinstance(msg, dict) or "usage" not in msg:
                    if "usage" in obj or top_type == "token_count":
                        skipped_unknown_shape += 1
                    continue
                rec, status = _extract_claude_line(obj, fallback_session_id)
                if status == "unknown_shape":
                    skipped_unknown_shape += 1
                    continue
                if rec is None or (min_ts_ms is not None and rec["ts"] < min_ts_ms):
                    continue

            existing = None if (is_codex or is_gemini) else claude_by_id.get(rec["dedupe_id"])
            if existing is not None and not _claude_rec_supersedes(rec, existing):
                continue
            added_count = len(new_limits) + int(rec is not None and existing is None)
            added_bytes = 0
            if max_bytes is not None:
                added_bytes = sum(_record_json_bytes(item) for item in new_limits)
                if rec is not None:
                    added_bytes += _record_json_bytes(rec)
                if existing is not None:
                    added_bytes -= _record_json_bytes(existing)
            record_count = len(claude_by_id) + len(codex_records) + len(limit_records)
            if (max_records is not None and record_count + added_count > max_records) or (
                max_bytes is not None and emitted_bytes + added_bytes > max_bytes
            ):
                # Revisit this line on the next poll with the same parser state.
                pos = line_start
                truncated = True
                break

            codex_prev = new_codex_prev
            if rec is not None:
                if is_codex or is_gemini:
                    codex_records.append(rec)
                else:
                    claude_by_id[rec["dedupe_id"]] = rec
            limit_records.extend(new_limits)
            skipped_unknown_shape += int(unknown) + skipped_limits
            emitted_bytes += added_bytes
        except Exception:
            if has_usage or has_token_count or has_gemini:
                skipped_unknown_shape += 1

    # Handle files with > MAX_READ_BYTES unread or a single line longer than MAX_READ_BYTES
    # without permanently stalling at offset + 0.
    if len(data) == MAX_READ_BYTES:
        if pos == 0:
            # Skip past the oversized line until the next newline or EOF.
            skipped_unparsed += 1
            extra = 0
            while True:
                buf = os.read(fd, 65536)
                if not buf:
                    pos = len(data) + extra
                    break
                nl_extra = buf.find(b"\n")
                if nl_extra != -1:
                    pos = len(data) + extra + nl_extra + 1
                    break
                extra += len(buf)
        if offset + pos < info.st_size:
            truncated = True

    records = [*claude_by_id.values(), *codex_records]
    records.sort(key=lambda r: (r["ts"], r["dedupe_id"]))
    return {
        "records": records,
        "limits": limit_records,
        "offset": offset + pos,
        "skipped_unparsed": skipped_unparsed,
        "skipped_unknown_shape": skipped_unknown_shape,
        "truncated": truncated,
        "response_bytes": emitted_bytes,
        "state": {
            "model": model,
            "rollout_id": rollout_id,
            "codex_prev": list(codex_prev),
        },
    }


def extract_file(
    path: str,
    *,
    offset: int = 0,
    state: dict[str, Any] | None = None,
    min_ts_ms: int | None = None,
    fallback_session_id: str = "unknown",
) -> dict[str, Any]:
    """Open `path` without following symlinks and extract usage records."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        result = extract_from_fd(
            fd,
            offset=offset,
            state=state,
            min_ts_ms=min_ts_ms,
            fallback_session_id=fallback_session_id,
        )
        del result["truncated"], result["response_bytes"]
        return result
    finally:
        os.close(fd)


def _open_dir_safe(name: str, dir_fd: int | None = None) -> int | None:
    try:
        return os.open(name, DIRECTORY_FLAGS, dir_fd=dir_fd)
    except OSError:
        return None


@contextlib.contextmanager
def _held_dir_safe(name: str, dir_fd: int | None = None):
    fd = _open_dir_safe(name, dir_fd=dir_fd)
    try:
        yield fd
    finally:
        if fd is not None:
            os.close(fd)


def _open_regular_owned(dir_fd: int, name: str) -> tuple[int, os.stat_result] | None:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            os.close(fd)
            return None
        return fd, info
    except OSError:
        os.close(fd)
        return None


def _read_session_meta(tmux_dir: str, id8: str) -> dict[str, Any] | None:
    try:
        dir_fd = os.open(tmux_dir, DIRECTORY_FLAGS)
    except OSError:
        return None
    try:
        dir_info = os.fstat(dir_fd)
        if dir_info.st_uid != os.geteuid() or (dir_info.st_mode & 0o077):
            return None
        try:
            fd = os.open(
                f"{META_FILE_PREFIX}{id8}.json",
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=dir_fd,
            )
        except OSError:
            return None
        with os.fdopen(fd, "rb") as handle:
            finfo = os.fstat(handle.fileno())
            if not stat.S_ISREG(finfo.st_mode) or finfo.st_uid != os.geteuid():
                return None
            data = handle.read(8192)
        parsed = _json_loads_strict(data.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    finally:
        os.close(dir_fd)


def _encode_claude_project_dir(directory: str) -> str:
    return re.sub(r"[^A-Za-z0-9-]", "-", directory)


def _find_claude_files(
    id8: str, session_dir: str, started_at: float, projects_dir: str, hook_dir: str
) -> list[tuple[str, int, os.stat_result]]:
    """Return list of (rel_key, fd, stat) for Claude JSONL logs belonging to this session."""
    results: list[tuple[str, int, os.stat_result]] = []
    seen_inodes: set[tuple[int, int]] = set()
    min_mtime = started_at - 5.0

    # Check optional hook transcript hint if valid and inside projects_dir.
    with _held_dir_safe(hook_dir) as hdir_fd:
        if hdir_fd is not None:
            opened = _open_regular_owned(hdir_fd, id8)
            if opened is not None:
                hfd, _ = opened
                try:
                    hint = os.read(hfd, 512).decode("utf-8", "replace").strip()
                finally:
                    os.close(hfd)
                match = CLAUDE_TRANSCRIPT_PATH_RE.fullmatch(hint)
                if match is not None:
                    proj_seg, file_seg = match.group(1), match.group(2)
                    if proj_seg not in (".", "..") and re.fullmatch(r"[A-Za-z0-9_.-]+", proj_seg):
                        with _held_dir_safe(projects_dir) as p_fd:
                            if p_fd is not None:
                                with _held_dir_safe(proj_seg, p_fd) as sub_fd:
                                    if sub_fd is not None:
                                        got = _open_regular_owned(sub_fd, file_seg)
                                        if got is not None:
                                            fd, info = got
                                            seen_inodes.add((info.st_dev, info.st_ino))
                                            results.append((f"claude:{proj_seg}/{file_seg}", fd, info))

    encoded = _encode_claude_project_dir(session_dir)
    euid = os.geteuid()
    with _held_dir_safe(projects_dir) as p_fd:
        if p_fd is None:
            return results
        with _held_dir_safe(encoded, p_fd) as proj_fd:
            if proj_fd is None:
                return results
            try:
                entries = list(os.scandir(proj_fd))
            except OSError:
                return results
            for entry in entries:
                if entry.name.endswith(".jsonl") and CLAUDE_JSONL_RE.fullmatch(entry.name):
                    try:
                        pre = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if (
                        not stat.S_ISREG(pre.st_mode)
                        or pre.st_uid != euid
                        or pre.st_mtime < min_mtime
                        or (pre.st_dev, pre.st_ino) in seen_inodes
                    ):
                        continue
                    got = _open_regular_owned(proj_fd, entry.name)
                    if got is None:
                        continue
                    fd, info = got
                    if info.st_mtime < min_mtime or (info.st_dev, info.st_ino) in seen_inodes:
                        os.close(fd)
                        continue
                    seen_inodes.add((info.st_dev, info.st_ino))
                    results.append((f"claude:{encoded}/{entry.name}", fd, info))
                elif UUID_DIR_RE.fullmatch(entry.name):
                    try:
                        st = os.stat(entry.name, dir_fd=proj_fd, follow_symlinks=False)
                    except OSError:
                        continue
                    if not stat.S_ISDIR(st.st_mode):
                        continue
                    with _held_dir_safe(entry.name, proj_fd) as sid_fd:
                        if sid_fd is None:
                            continue
                        try:
                            sa_st = os.stat("subagents", dir_fd=sid_fd, follow_symlinks=False)
                        except OSError:
                            continue
                        if not stat.S_ISDIR(sa_st.st_mode):
                            continue
                        with _held_dir_safe("subagents", sid_fd) as sa_fd:
                            if sa_fd is None:
                                continue
                            try:
                                sa_entries = list(os.scandir(sa_fd))
                            except OSError:
                                continue
                            for sub in sa_entries:
                                if not (sub.name.endswith(".jsonl") and CLAUDE_JSONL_RE.fullmatch(sub.name)):
                                    continue
                                try:
                                    pre_sub = sub.stat(follow_symlinks=False)
                                except OSError:
                                    continue
                                if (
                                    not stat.S_ISREG(pre_sub.st_mode)
                                    or pre_sub.st_uid != euid
                                    or pre_sub.st_mtime < min_mtime
                                    or (pre_sub.st_dev, pre_sub.st_ino) in seen_inodes
                                ):
                                    continue
                                got = _open_regular_owned(sa_fd, sub.name)
                                if got is None:
                                    continue
                                fd, info = got
                                if info.st_mtime < min_mtime or (info.st_dev, info.st_ino) in seen_inodes:
                                    os.close(fd)
                                    continue
                                seen_inodes.add((info.st_dev, info.st_ino))
                                results.append(
                                    (f"claude:{encoded}/{entry.name}/subagents/{sub.name}", fd, info)
                                )
    return results


def _codex_matches_session(fd: int, session_dir: str, started_at: float) -> bool:
    """True if Codex rollout file's session_meta matches cwd and start time."""
    os.lseek(fd, 0, os.SEEK_SET)
    chunks: list[bytes] = []
    remaining = MAX_SESSION_META_READ_BYTES
    while remaining > 0:
        chunk = os.read(fd, min(65536, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    head = b"".join(chunks)
    min_ms = int((started_at - 5.0) * 1000)
    norm_dir = os.path.normpath(session_dir)
    for raw_line in head.split(b"\n")[:20]:
        if b"session_meta" not in raw_line:
            continue
        try:
            obj = _json_loads_strict(raw_line.decode("utf-8"))
        except Exception:
            continue
        if not isinstance(obj, dict) or obj.get("type") != "session_meta":
            continue
        payload = obj.get("payload")
        if not isinstance(payload, dict):
            continue
        cwd = payload.get("cwd")
        if not isinstance(cwd, str) or os.path.normpath(cwd) != norm_dir:
            return False
        ts_ms = _parse_ts_ms(payload.get("timestamp") or obj.get("timestamp"))
        if ts_ms is not None and ts_ms < min_ms:
            return False
        return True
    return False


def _codex_dir_is_before_cutoff(
    rel_prefix: str, name: str, depth: int, cutoff_date: datetime.date | None
) -> bool:
    if cutoff_date is None:
        return False
    if depth == 0 and re.fullmatch(r"\d{4}", name):
        return int(name) < cutoff_date.year
    if depth == 1 and re.fullmatch(r"\d{4}", rel_prefix) and re.fullmatch(r"\d{2}", name):
        month = int(name)
        if not 1 <= month <= 12:
            return True
        return (int(rel_prefix), month) < (cutoff_date.year, cutoff_date.month)
    if depth == 2 and re.fullmatch(r"\d{4}/\d{2}", rel_prefix) and re.fullmatch(r"\d{2}", name):
        try:
            day_date = datetime.date(int(rel_prefix[:4]), int(rel_prefix[5:7]), int(name))
        except ValueError:
            return True
        return day_date < cutoff_date
    return False


def _codex_cache_put(key: tuple[int, int, int, int, str, float], verdict: bool) -> None:
    if len(_CODEX_MATCH_CACHE) >= CODEX_MATCH_CACHE_MAX and key not in _CODEX_MATCH_CACHE:
        for old_key in list(_CODEX_MATCH_CACHE.keys())[: CODEX_MATCH_CACHE_MAX // 2]:
            _CODEX_MATCH_CACHE.pop(old_key, None)
    _CODEX_MATCH_CACHE[key] = verdict


def _find_codex_files(
    session_dir: str, started_at: float, codex_dir: str
) -> list[tuple[str, int, os.stat_result]]:
    """Return list of (rel_key, fd, stat) for Codex rollout logs belonging to this session."""
    results: list[tuple[str, int, os.stat_result]] = []
    min_mtime = started_at - 5.0
    norm_dir = os.path.normpath(session_dir)
    euid = os.geteuid()
    cutoff_date = (
        datetime.datetime.fromtimestamp(started_at, tz=datetime.timezone.utc).date()
        - datetime.timedelta(days=1)
        if started_at > 0
        else None
    )

    def walk(dir_fd: int, rel_prefix: str, depth: int) -> None:
        if depth > 4:
            return
        try:
            entries = sorted(os.scandir(dir_fd), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if entry.name in (".", "..") or "\0" in entry.name:
                continue
            rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
            if entry.name.endswith(".jsonl") and CODEX_JSONL_RE.fullmatch(entry.name):
                try:
                    pre = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if (
                    not stat.S_ISREG(pre.st_mode)
                    or pre.st_uid != euid
                    or pre.st_mtime < min_mtime
                ):
                    continue
                pre_key = (pre.st_dev, pre.st_ino, pre.st_mtime_ns, pre.st_size, norm_dir, started_at)
                if _CODEX_MATCH_CACHE.get(pre_key) is False:
                    continue
                got = _open_regular_owned(dir_fd, entry.name)
                if got is None:
                    continue
                fd, info = got
                if info.st_mtime < min_mtime:
                    os.close(fd)
                    continue
                cache_key = (
                    info.st_dev,
                    info.st_ino,
                    info.st_mtime_ns,
                    info.st_size,
                    norm_dir,
                    started_at,
                )
                cached = _CODEX_MATCH_CACHE.get(cache_key)
                if cached is None:
                    cached = _codex_matches_session(fd, session_dir, started_at)
                    _codex_cache_put(cache_key, cached)
                if not cached:
                    os.close(fd)
                    continue
                results.append((f"codex:{rel}", fd, info))
            else:
                try:
                    st = os.stat(entry.name, dir_fd=dir_fd, follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode) and SAFE_SUBDIR_RE.fullmatch(entry.name):
                    if _codex_dir_is_before_cutoff(rel_prefix, entry.name, depth, cutoff_date):
                        continue
                    sub_fd = _open_dir_safe(entry.name, dir_fd)
                    if sub_fd is not None:
                        try:
                            walk(sub_fd, rel, depth + 1)
                        finally:
                            os.close(sub_fd)

    with _held_dir_safe(codex_dir) as root_fd:
        if root_fd is not None:
            walk(root_fd, "", 0)
    return results


def sweep_state_dir(
    dir_fd: int,
    now: float,
    *,
    file_prefix: str,
    temp_prefix: str,
    max_age_seconds: int = META_FILE_MAX_AGE_SECONDS,
    skip_name: str | None = None,
) -> None:
    """Remove expired state or temp files from a private state directory."""
    try:
        names = os.listdir(dir_fd)
    except OSError:
        return
    pattern = re.compile(re.escape(file_prefix) + r"[0-9a-f]{8}\.json")
    for name in names:
        if name == skip_name:
            continue
        if pattern.fullmatch(name):
            limit = max_age_seconds
        elif name.startswith(temp_prefix):
            limit = TEMP_FILE_MAX_AGE_SECONDS
        else:
            continue
        try:
            st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            if stat.S_ISREG(st.st_mode) and now - st.st_mtime > limit:
                os.unlink(name, dir_fd=dir_fd)
        except OSError:
            continue


def _open_private_state_dir(path: str) -> int:
    dir_fd = os.open(path, DIRECTORY_FLAGS)
    try:
        info = os.fstat(dir_fd)
        if info.st_uid != os.geteuid() or (info.st_mode & 0o077):
            raise PermissionError(f"unsafe usage state directory permissions: {path}")
        return dir_fd
    except BaseException:
        os.close(dir_fd)
        raise


def _read_cursor_state(dir_fd: int, id8: str) -> dict[str, Any] | None:
    state_name = f"{CURSOR_FILE_PREFIX}{id8}.json"
    try:
        fd = os.open(state_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as handle:
            finfo = os.fstat(handle.fileno())
            if not stat.S_ISREG(finfo.st_mode) or finfo.st_uid != os.geteuid():
                return None
            data = handle.read(MAX_CURSOR_STATE_BYTES)
        parsed = _json_loads_strict(data.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _write_cursor_state(dir_fd: int, id8: str, payload_obj: dict[str, Any]) -> None:
    state_name = f"{CURSOR_FILE_PREFIX}{id8}.json"
    tmp_name = f".tmp-cursor-{id8}-{secrets.token_hex(4)}"
    payload = json.dumps(payload_obj, separators=(",", ":")).encode("utf-8")
    fd = os.open(
        tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd
    )
    try:
        view = memoryview(payload)
        while view:
            view = view[os.write(fd, view) :]
    except BaseException:
        os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp_name, dir_fd=dir_fd)
        raise
    os.close(fd)
    os.rename(tmp_name, state_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)


def _nonneg_int(value: object, default: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return default
    return value


def _find_gemini_files(
    id8: str, gemini_dir: str
) -> list[tuple[str, int, os.stat_result]]:
    results: list[tuple[str, int, os.stat_result]] = []
    name = f"holt-{id8}.jsonl"
    with _held_dir_safe(gemini_dir) as root_fd:
        if root_fd is None:
            return results
        opened = _open_regular_owned(root_fd, name)
        if opened is not None:
            fd, info = opened
            results.append((f"gemini:{name}", fd, info))
    return results


def read_session_usage(
    id8: str,
    cursor: str,
    *,
    tmux_dir: str = "/srv/holt/tmux",
    usage_state_dir: str = "/srv/holt/usage",
    claude_dir: str | None = None,
    hook_dir: str | None = None,
    codex_dir: str | None = None,
    gemini_dir: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Read newly appended Claude Code, Codex and Gemini usage records for `holt-<id8>`."""
    if not TRANSCRIPT_ID_RE.fullmatch(id8):
        raise ValueError("bad session id")
    if not isinstance(cursor, str):
        raise ValueError("bad cursor")
    if len(cursor.encode("utf-8", "surrogatepass")) > 256 or "\0" in cursor or "\n" in cursor or "\r" in cursor:
        raise ValueError("bad cursor")

    current_time = time.time() if now is None else now
    state_dir_fd = _open_private_state_dir(usage_state_dir)
    try:
        dir_stat = os.fstat(state_dir_fd)
        # A deleted state directory's inode can be reused at another path
        # before the sweep interval expires.
        sweep_key = (dir_stat.st_dev, dir_stat.st_ino, os.path.abspath(usage_state_dir))
        last_sweep = _LAST_SWEEP_AT.get(sweep_key)
        if last_sweep is None or not (0.0 <= current_time - last_sweep < SWEEP_INTERVAL_SECONDS):
            sweep_state_dir(
                state_dir_fd,
                current_time,
                file_prefix=CURSOR_FILE_PREFIX,
                temp_prefix=".tmp-cursor-",
                skip_name=f"{CURSOR_FILE_PREFIX}{id8}.json",
            )
            if len(_LAST_SWEEP_AT) >= 64 and sweep_key not in _LAST_SWEEP_AT:
                _LAST_SWEEP_AT.clear()
            _LAST_SWEEP_AT[sweep_key] = current_time

        meta = _read_session_meta(tmux_dir, id8)
        if meta is None or not isinstance(meta.get("dir"), str):
            return {
                "records": [],
                "limits": [],
                "cursor": cursor,
                "skipped_unparsed": 0,
                "skipped_unknown_shape": 0,
            }

        session_dir = str(meta["dir"])
        raw_started = meta.get("started_at")
        started_at = float(raw_started) if isinstance(raw_started, (int, float)) else 0.0
        min_ts_ms = int((started_at - 5.0) * 1000) if started_at > 0 else None

        home_dir = pwd.getpwuid(os.geteuid()).pw_dir
        resolved_claude = claude_dir or os.path.join(home_dir, ".claude", "projects")
        resolved_hook = hook_dir or os.path.join(home_dir, ".claude", "holt-sessions")
        resolved_codex = codex_dir or os.path.join(home_dir, ".codex", "sessions")
        resolved_gemini = gemini_dir or os.path.join(home_dir, ".gemini", "holt-usage")

        if meta.get("provider") == "arena":
            arena = os.path.join(ARENA_LOGS, f"holt-{id8}")
            resolved_claude = os.path.join(arena, "projects")
            resolved_codex = os.path.join(arena, "sessions")
            resolved_gemini = os.path.join(arena, "holt-usage")
            # Arena's project path is local to its sandbox; no terminal hint applies.
            resolved_hook = ""

        stored = _read_cursor_state(state_dir_fd, id8)
        token_matches = bool(cursor) and isinstance(stored, dict) and stored.get("token") == cursor
        raw_prev_files = (
            stored.get("files")
            if isinstance(stored, dict) and isinstance(stored.get("files"), dict)
            else {}
        )
        prev_files: dict[str, dict[str, Any]] = {
            k: v for k, v in raw_prev_files.items() if isinstance(k, str) and isinstance(v, dict)
        }
        prev_seq = _nonneg_int(stored.get("seq") if isinstance(stored, dict) else 0, 0)

        claude_files = _find_claude_files(
            id8, session_dir, started_at, resolved_claude, resolved_hook
        )
        codex_files = _find_codex_files(session_dir, started_at, resolved_codex)
        gemini_files = _find_gemini_files(id8, resolved_gemini)
        all_files = [*claude_files, *codex_files, *gemini_files]

        # Short-circuit idle polls when the token matches and every discovered file
        # has the exact same (ino, offset==size, mtime_ns) as the stored cursor state.
        if token_matches:
            all_unchanged = True
            for rel_key, _, info in all_files:
                prev_entry = prev_files.get(rel_key)
                if not isinstance(prev_entry, dict) or prev_entry.get("replay"):
                    all_unchanged = False
                    break
                prev_ino = prev_entry.get("ino")
                prev_off = prev_entry.get("offset")
                prev_mtime_ns = prev_entry.get("mtime_ns")
                if (
                    isinstance(prev_ino, bool)
                    or prev_ino != info.st_ino
                    or isinstance(prev_off, bool)
                    or prev_off != info.st_size
                    or isinstance(prev_mtime_ns, bool)
                    or prev_mtime_ns != info.st_mtime_ns
                ):
                    all_unchanged = False
                    break
            if all_unchanged:
                for _, fd, _ in all_files:
                    os.close(fd)
                return {
                    "records": [],
                    "limits": [],
                    "cursor": cursor,
                    "skipped_unparsed": 0,
                    "skipped_unknown_shape": 0,
                }

        all_records: list[dict[str, Any]] = []
        all_limits: list[dict[str, Any]] = []
        delta_unparsed_total = 0
        delta_unknown_total = 0
        # A mismatch requires replaying every file, including files deferred to a later page.
        next_files = dict(prev_files) if token_matches else {
            key: {**entry, "replay": True} for key, entry in prev_files.items()
        }
        remaining_records = MAX_RECORDS_PER_POLL
        remaining_bytes = MAX_RESPONSE_BYTES - RESPONSE_OVERHEAD_BYTES

        try:
            for rel_key, fd, info in all_files:
                if remaining_records <= 0 or remaining_bytes <= 0:
                    break
                is_codex = rel_key.startswith("codex:")
                prev_entry = prev_files.get(rel_key)
                prev_ino = prev_entry.get("ino") if isinstance(prev_entry, dict) else None
                prev_off = prev_entry.get("offset") if isinstance(prev_entry, dict) else None
                same_file_version = (
                    isinstance(prev_entry, dict)
                    and not isinstance(prev_ino, bool)
                    and isinstance(prev_ino, int)
                    and prev_ino == info.st_ino
                    and not isinstance(prev_off, bool)
                    and isinstance(prev_off, int)
                    and 0 <= prev_off <= info.st_size
                )
                previous = prev_entry if same_file_version and prev_entry is not None else {}
                resume = token_matches and bool(previous) and not previous.get("replay")
                out = extract_from_fd(
                    fd,
                    offset=previous["offset"] if resume else 0,
                    state=previous if resume and is_codex else None,
                    min_ts_ms=min_ts_ms,
                    fallback_session_id=f"holt-{id8}",
                    max_records=remaining_records,
                    max_bytes=remaining_bytes,
                )
                prev_unparsed = _nonneg_int(previous.get("skipped_unparsed"))
                prev_unknown = _nonneg_int(previous.get("skipped_unknown_shape"))
                # A replay can stop before skips that were reported in an earlier scan.
                # Keep the reported counts independently of the new position.
                reported_unparsed = _nonneg_int(previous.get("reported_unparsed"), prev_unparsed)
                reported_unknown = _nonneg_int(previous.get("reported_unknown_shape"), prev_unknown)
                scanned_unparsed = out["skipped_unparsed"] + (prev_unparsed if resume else 0)
                scanned_unknown = out["skipped_unknown_shape"] + (prev_unknown if resume else 0)

                all_records.extend(out["records"])
                all_limits.extend(out["limits"])
                delta_unparsed_total += max(0, scanned_unparsed - reported_unparsed)
                delta_unknown_total += max(0, scanned_unknown - reported_unknown)
                remaining_records -= len(out["records"]) + len(out["limits"])
                remaining_bytes -= out["response_bytes"]
                next_files[rel_key] = {
                    "ino": info.st_ino,
                    "offset": int(out["offset"]),
                    "mtime_ns": info.st_mtime_ns,
                    "rollout_id": out["state"]["rollout_id"],
                    "model": out["state"]["model"],
                    "codex_prev": out["state"]["codex_prev"],
                    "skipped_unparsed": scanned_unparsed,
                    "skipped_unknown_shape": scanned_unknown,
                    "reported_unparsed": max(reported_unparsed, scanned_unparsed),
                    "reported_unknown_shape": max(reported_unknown, scanned_unknown),
                }
                if out["truncated"]:
                    break
        finally:
            for _, fd, _ in all_files:
                os.close(fd)

        next_seq = prev_seq + 1
        digest16 = hashlib.sha256(
            f"{id8}:{next_seq}:{secrets.token_hex(16)}".encode("utf-8")
        ).hexdigest()[:16]
        new_token = f"u1:{id8}:{next_seq}:{digest16}"

        _write_cursor_state(
            state_dir_fd,
            id8,
            {
                "version": 1,
                "seq": next_seq,
                "token": new_token,
                "files": next_files,
            },
        )

        # Deduplicate Claude records across files in the same poll if needed.
        claude_dedup: dict[str, dict[str, Any]] = {}
        codex_list: list[dict[str, Any]] = []
        for rec in all_records:
            if rec.get("provider") == "claude":
                did = str(rec.get("dedupe_id"))
                if _claude_rec_supersedes(rec, claude_dedup.get(did)):
                    claude_dedup[did] = rec
            else:
                codex_list.append(rec)

        final_records = [*claude_dedup.values(), *codex_list]
        final_records.sort(key=lambda r: (int(r["ts"]), str(r["dedupe_id"])))

        return {
            "records": final_records,
            "limits": all_limits,
            "cursor": new_token,
            "skipped_unparsed": delta_unparsed_total,
            "skipped_unknown_shape": delta_unknown_total,
        }
    finally:
        os.close(state_dir_fd)


def main(argv: list[str]) -> int:
    if len(argv) < 1 or len(argv) > 3:
        print("usage: usage_extract.py <file> [<offset>]", file=sys.stderr)
        return 2
    path = argv[0]
    offset = 0
    if len(argv) >= 2:
        try:
            offset = int(argv[1])
        except ValueError:
            print("usage_extract.py: offset must be an integer", file=sys.stderr)
            return 2
    result = extract_file(path, offset=offset)
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
