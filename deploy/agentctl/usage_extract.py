#!/usr/bin/python3 -I
"""Extract usage records from Claude Code and Codex CLI JSONL session logs.

Reads only from a fixed allowlist of numeric and identifier fields so prompts,
answers, file contents, and tool outputs are never parsed into output records.
Compatible with Python 3.9+ standard library only.
"""

from __future__ import annotations

import datetime
import json
import os
import re
import stat
import sys
from typing import Any

PARSER_VERSION = 1
MAX_TOKEN_VALUE = 10**9
MAX_READ_BYTES = 64 * 1024 * 1024

MODEL_RE = re.compile(r"^[A-Za-z0-9._:/@-]{1,100}$")
ID_CLEAN_RE = re.compile(r"[^A-Za-z0-9._:/@-]+")
SERVICE_TIERS = frozenset({"standard", "priority", "batch", "flex", "scale", "fast"})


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
        return raw * 1000 if raw < 10**11 else raw
    if isinstance(raw, float):
        if raw < 0 or not (raw == raw):
            return None
        val = int(raw * 1000) if raw < 10**11 else int(raw)
        return val if val >= 0 else None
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
    ms = int(dt.timestamp() * 1000)
    return ms if ms >= 0 else None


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

    return (
        _build_record(
            ts=ts,
            provider="claude",
            model=_sanitize_model(msg.get("model")),
            native_session_id=native_session_id,
            dedupe_id=dedupe_id,
            service_tier=_sanitize_tier(usage.get("service_tier")),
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
    if raw_reas > 0 and raw_total == raw_in + raw_out + raw_reas:
        vis_out = raw_out
    elif raw_reas > raw_out:
        vis_out = raw_out
    elif info.get("total_usage_includes_reasoning") is False:
        vis_out = raw_out
    else:
        vis_out = max(0, raw_out - raw_reas)

    return (raw_total, uncached_in, raw_cached, raw_cw, vis_out, raw_reas)


def extract_from_fd(
    fd: int,
    *,
    offset: int = 0,
    state: dict[str, Any] | None = None,
    min_ts_ms: int | None = None,
    fallback_session_id: str = "unknown",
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

    last_nl = data.rfind(b"\n")
    if last_nl == -1:
        return {
            "records": [],
            "offset": offset,
            "skipped_unparsed": 0,
            "skipped_unknown_shape": 0,
            "state": {
                "model": model,
                "rollout_id": rollout_id,
                "codex_prev": list(codex_prev),
            },
        }

    complete = data[: last_nl + 1]
    new_offset = offset + len(complete)

    claude_by_id: dict[str, dict[str, Any]] = {}
    codex_records: list[dict[str, Any]] = []
    skipped_unparsed = 0
    skipped_unknown_shape = 0

    for raw_line in complete.split(b"\n")[:-1]:
        line_bytes = raw_line.rstrip(b"\r")
        if not line_bytes:
            continue
        has_usage = b"usage" in line_bytes
        has_token_count = b"token_count" in line_bytes
        if (
            not has_usage
            and not has_token_count
            and b"turn_context" not in line_bytes
            and b"session_meta" not in line_bytes
        ):
            continue

        try:
            text = line_bytes.decode("utf-8")
            obj = json.loads(text)
        except (UnicodeDecodeError, ValueError):
            if has_usage or has_token_count:
                skipped_unparsed += 1
            continue

        if not isinstance(obj, dict):
            if has_usage or has_token_count:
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

        if top_type == "event_msg" and isinstance(payload, dict) and payload.get("type") == "token_count":
            tc_info = payload.get("info")
            if tc_info is None:
                continue
            if not isinstance(tc_info, dict):
                skipped_unknown_shape += 1
                continue
            tot = tc_info.get("total_token_usage")
            if not isinstance(tot, dict):
                skipped_unknown_shape += 1
                continue
            ts = _parse_ts_ms(obj.get("timestamp"))
            if ts is None:
                skipped_unknown_shape += 1
                continue
            norm = _normalize_codex_totals(tot, tc_info)
            if norm is None:
                skipped_unknown_shape += 1
                continue
            raw_total, uncached_in, cache_read, cache_write_5m, vis_out, reasoning = norm
            if raw_total <= codex_prev[0]:
                continue
            d_in = max(0, uncached_in - codex_prev[1])
            d_cached = max(0, cache_read - codex_prev[2])
            d_cw = max(0, cache_write_5m - codex_prev[3])
            d_out = max(0, vis_out - codex_prev[4])
            d_reas = max(0, reasoning - codex_prev[5])
            codex_prev = (raw_total, uncached_in, cache_read, cache_write_5m, vis_out, reasoning)
            if min_ts_ms is not None and ts < min_ts_ms:
                continue
            codex_records.append(
                _build_record(
                    ts=ts,
                    provider="codex",
                    model=model,
                    native_session_id=rollout_id,
                    dedupe_id=f"{rollout_id}:{raw_total}",
                    service_tier=_sanitize_tier(payload.get("service_tier") or tc_info.get("service_tier")),
                    input_tokens=d_in,
                    cache_read_tokens=d_cached,
                    cache_write_5m_tokens=d_cw,
                    cache_write_1h_tokens=0,
                    output_tokens=d_out,
                    reasoning_tokens=d_reas,
                    web_search_requests=0,
                    cache_split_assumed=False,
                )
            )
            continue

        msg = obj.get("message")
        if isinstance(msg, dict) and "usage" in msg:
            rec, status = _extract_claude_line(obj, fallback_session_id)
            if status == "unknown_shape":
                skipped_unknown_shape += 1
                continue
            if rec is None:
                continue
            if min_ts_ms is not None and rec["ts"] < min_ts_ms:
                continue
            existing = claude_by_id.get(rec["dedupe_id"])
            if existing is None or (
                rec["output_tokens"] > existing["output_tokens"]
                or (
                    rec["output_tokens"] == existing["output_tokens"]
                    and rec["reasoning_tokens"] > existing["reasoning_tokens"]
                )
            ):
                claude_by_id[rec["dedupe_id"]] = rec
            continue

        if "usage" in obj or top_type == "token_count":
            skipped_unknown_shape += 1

    records = [*claude_by_id.values(), *codex_records]
    records.sort(key=lambda r: (r["ts"], r["dedupe_id"]))
    return {
        "records": records,
        "offset": new_offset,
        "skipped_unparsed": skipped_unparsed,
        "skipped_unknown_shape": skipped_unknown_shape,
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
        return extract_from_fd(
            fd,
            offset=offset,
            state=state,
            min_ts_ms=min_ts_ms,
            fallback_session_id=fallback_session_id,
        )
    finally:
        os.close(fd)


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
