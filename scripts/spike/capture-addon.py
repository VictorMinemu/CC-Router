"""Throwaway spike addon: capture Claude Code / Codex CLI request fingerprints.

Writes redacted request headers and bodies to spike-out/fingerprints/<SPIKE_CLI>.json.
Never writes credentials: see SECRET_HEADERS and redact_body.
"""
import json
import os
from pathlib import Path

from mitmproxy import http

HOSTS = ("api.anthropic.com", "chatgpt.com")
# Only inference endpoints carry the fingerprint; telemetry and plugin traffic are skipped.
INFERENCE_PATHS = ("/v1/messages", "/backend-api/codex/responses", "/backend-api/codex/images/", "/backend-api/codex/models")
SECRET_HEADERS = {"authorization", "x-api-key", "cookie", "chatgpt-account-id"}
OUT = Path("spike-out/fingerprints") / f"{os.environ.get('SPIKE_CLI', 'unknown')}.json"


def mask(value: str) -> str:
    return f"<redacted:len={len(value)}>"


def truncate_text(text: str) -> str:
    if len(text) <= 300:
        return text
    return text[:300] + f"…<truncated:total_len={len(text)}>"


def redact_body(body):
    if not isinstance(body, dict):
        return body
    body = dict(body)
    meta = body.get("metadata")
    if isinstance(meta, dict) and "user_id" in meta:
        body["metadata"] = {**meta, "user_id": mask(str(meta["user_id"]))}
    system = body.get("system")
    if isinstance(system, str):
        body["system"] = truncate_text(system)
    elif isinstance(system, list):
        body["system"] = [
            {**b, "text": truncate_text(b["text"])} if isinstance(b, dict) and "text" in b else b
            for b in system
        ]
    if isinstance(body.get("instructions"), str):
        body["instructions"] = truncate_text(body["instructions"])
    # Conversation content is not fingerprint; keep only its shape.
    for key in ("messages", "input"):
        if isinstance(body.get(key), list):
            body[key] = f"<{len(body[key])} items omitted>"
    return body


def request(flow: http.HTTPFlow) -> None:
    if not any(flow.request.pretty_host.endswith(h) for h in HOSTS):
        return
    if not flow.request.path.startswith(INFERENCE_PATHS):
        return
    headers = {
        k: (mask(v) if k.lower() in SECRET_HEADERS else v)
        for k, v in flow.request.headers.items(multi=False)
    }
    try:
        body = json.loads(flow.request.get_text() or "null")
    except ValueError:
        body = f"<non-json body len={len(flow.request.raw_content or b'')}>"
    entry = {
        "host": flow.request.pretty_host,
        "method": flow.request.method,
        "path": flow.request.path,
        "headers": headers,
        "body": redact_body(body),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    data = json.loads(OUT.read_text()) if OUT.exists() else {"requests": []}
    data["requests"].append(entry)
    OUT.write_text(json.dumps(data, indent=2, ensure_ascii=False))
