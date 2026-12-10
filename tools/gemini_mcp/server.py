#!/usr/bin/env python3
"""Minimal read-only MCP server for a local project.

Purpose: validate that the Gemini web/mobile app (Gemini subscription quota) can
use a local MCP server running headlessly on macOS, even while the screen is
locked. No GUI, no AX, no `agy`.

Tools are read-only in this first version. Add write/shell tools only after the
Gemini connection works and auth is in place.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations

ROOT = Path(os.environ.get("GEMINI_MCP_ROOT", "/Users/zhangjianhong/project/AgentRemote")).resolve()
EXTRA_ROOTS = [
    Path(item).expanduser().resolve()
    for item in os.environ.get("GEMINI_MCP_EXTRA_ROOTS", "").split(":")
    if item.strip()
]
ALLOWED_ROOTS = [ROOT, *EXTRA_ROOTS]
MAX_OUTPUT = int(os.environ.get("GEMINI_MCP_MAX_OUTPUT", "32000"))
ENABLE_WRITE = os.environ.get("GEMINI_MCP_ENABLE_WRITE", "0") == "1"
AUDIT_LOG = Path(os.environ.get("GEMINI_MCP_AUDIT_LOG", str(Path(__file__).with_name("audit.log"))))
BACKUP_DIR = Path(os.environ.get("GEMINI_MCP_BACKUP_DIR", str(Path.home() / ".gemini_mcp" / "backups")))
STOCKSTOCK_DB = Path(os.environ.get("STOCKSTOCK_DB", str(Path.home() / ".stockstock" / "stockstock.db")))
STOCKSTOCK_ACCOUNT_ID = os.environ.get("STOCKSTOCK_ACCOUNT_ID", "").strip()
STOCKSTOCK_API = os.environ.get("STOCKSTOCK_API", "http://127.0.0.1:18080").rstrip("/")

READ_ONLY = ToolAnnotations(
    readOnlyHint=True,
    destructiveHint=False,
    idempotentHint=True,
    openWorldHint=False,
)
WRITE = ToolAnnotations(
    readOnlyHint=False,
    destructiveHint=True,
    idempotentHint=True,
    openWorldHint=False,
)
RUN = ToolAnnotations(
    readOnlyHint=False,
    destructiveHint=False,
    idempotentHint=False,
    openWorldHint=False,
)

server = MCPServer(
    "gemini-local-mcp",
    version="0.2.0",
    instructions=(
        "Local project and StockStock tools on the user's Mac. "
        f"Default root: {ROOT}. Extra roots: {', '.join(str(p) for p in EXTRA_ROOTS) or '(none)'}. "
        "Use absolute paths for files outside the default root. "
        "StockStock DB: stockstock_list_rules, stockstock_get_rule, stockstock_upsert_rules, stockstock_execute_sql. "
        "StockStock backtests: stockstock_run_backtest, stockstock_backtest_status, stockstock_backtest_result. "
        "Write tools are enabled; read before editing and prefer edit_file over write_file."
    ),
)


def _resolve(path: str | None) -> Path:
    raw = (path or ".").strip()
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        candidate = ROOT / candidate
        if not candidate.exists():
            for extra in EXTRA_ROOTS:
                alt = extra / raw
                if alt.exists():
                    candidate = alt
                    break
    resolved = candidate.resolve()
    if not any(resolved == root or root in resolved.parents for root in ALLOWED_ROOTS):
        raise ValueError(
            f"path escapes allowed roots: {resolved}; allowed: {', '.join(str(r) for r in ALLOWED_ROOTS)}"
        )
    return resolved


def _display_path(path: Path) -> str:
    for root in ALLOWED_ROOTS:
        try:
            return str(path.relative_to(root))
        except ValueError:
            continue
    return str(path)


def _clip(text: str, limit: int = MAX_OUTPUT) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n… [truncated at {limit} chars]"


def _run(argv: list[str], cwd: Path) -> str:
    proc = subprocess.run(argv, cwd=str(cwd), capture_output=True, text=True, timeout=30)
    out = proc.stdout.strip()
    err = proc.stderr.strip()
    if proc.returncode != 0:
        return f"exit={proc.returncode}\n{_clip(out)}\n{_clip(err)}".strip()
    return _clip(out or err)


@server.tool(annotations=READ_ONLY)
def ping(message: str = "pong") -> str:
    """Health check. Returns the message plus the allowed root."""
    return json.dumps(
        {"ok": True, "message": message, "root": str(ROOT), "allowed_roots": [str(r) for r in ALLOWED_ROOTS]},
        ensure_ascii=False,
    )


@server.tool(annotations=READ_ONLY)
def list_dir(path: str = ".", max_entries: int = 300) -> str:
    """List a directory inside the allowed project root."""
    target = _resolve(path)
    if not target.is_dir():
        raise ValueError(f"not a directory: {target}")
    rows = []
    for entry in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))[:max_entries]:
        try:
            stat = entry.stat()
            size = stat.st_size
        except OSError:
            size = 0
        rows.append({
            "name": entry.name,
            "type": "dir" if entry.is_dir() else "file",
            "size": size,
        })
    return json.dumps({"path": str(target), "entries": rows}, ensure_ascii=False, indent=2)


@server.tool(annotations=READ_ONLY)
def read_file(path: str, max_chars: int = 20000, start_line: int = 1, end_line: int = 0) -> str:
    """Read a text file inside the allowed root. end_line=0 means to the end."""
    target = _resolve(path)
    if not target.is_file():
        raise ValueError(f"not a file: {target}")
    text = target.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    start = max(1, start_line)
    end = len(lines) if end_line <= 0 else min(len(lines), end_line)
    selected = "\n".join(lines[start - 1:end])
    return json.dumps({
        "path": str(target),
        "start_line": start,
        "end_line": end,
        "total_lines": len(lines),
        "content": _clip(selected, max_chars),
    }, ensure_ascii=False, indent=2)


def _audit(tool: str, detail: dict) -> None:
    try:
        AUDIT_LOG.parent.mkdir(parents=True, exist_ok=True)
        with AUDIT_LOG.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "tool": tool, **detail}, ensure_ascii=False) + "\n")
    except OSError:
        pass


def _backup(target: Path) -> Path | None:
    if not target.exists():
        return None
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    rel = target.relative_to(ROOT) if target.is_relative_to(ROOT) else Path(target.name)
    backup = BACKUP_DIR / f"{rel.as_posix().replace('/', '__')}.{int(time.time())}.bak"
    backup.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(target, backup)
    return backup


@server.tool(annotations=WRITE)
def write_file(path: str, content: str, create_dirs: bool = True) -> str:
    """Write a UTF-8 text file inside the allowed root. Disabled unless GEMINI_MCP_ENABLE_WRITE=1."""
    if not ENABLE_WRITE:
        raise ValueError("write is disabled (set GEMINI_MCP_ENABLE_WRITE=1)")
    target = _resolve(path)
    if target.exists() and target.is_dir():
        raise ValueError(f"target is a directory: {target}")
    if create_dirs:
        target.parent.mkdir(parents=True, exist_ok=True)
    backup = _backup(target)
    target.write_text(content, encoding="utf-8")
    _audit("write_file", {"path": str(target), "bytes": len(content.encode("utf-8")), "backup": str(backup) if backup else None})
    return json.dumps({
        "ok": True,
        "path": str(target),
        "bytes": len(content.encode("utf-8")),
        "backup": str(backup) if backup else None,
    }, ensure_ascii=False, indent=2)


@server.tool(annotations=WRITE)
def edit_file(path: str, old_text: str, new_text: str, count: int = 1) -> str:
    """Replace exact text in a file inside the allowed root. Disabled unless GEMINI_MCP_ENABLE_WRITE=1."""
    if not ENABLE_WRITE:
        raise ValueError("write is disabled (set GEMINI_MCP_ENABLE_WRITE=1)")
    target = _resolve(path)
    if not target.is_file():
        raise ValueError(f"not a file: {target}")
    text = target.read_text(encoding="utf-8", errors="replace")
    occurrences = text.count(old_text)
    if occurrences != count:
        raise ValueError(f"expected {count} occurrence(s) of old_text, found {occurrences}")
    backup = _backup(target)
    target.write_text(text.replace(old_text, new_text, count), encoding="utf-8")
    _audit("edit_file", {"path": str(target), "occurrences": occurrences, "backup": str(backup) if backup else None})
    return json.dumps({
        "ok": True,
        "path": str(target),
        "occurrences": occurrences,
        "backup": str(backup) if backup else None,
    }, ensure_ascii=False, indent=2)


@server.tool(annotations=READ_ONLY)
def search_text(query: str, path: str = ".", max_results: int = 50, case_sensitive: bool = False) -> str:
    """Search text in the project. Uses ripgrep when available, otherwise Python."""
    target = _resolve(path)
    if not target.exists():
        raise ValueError(f"not found: {target}")
    rg = shutil.which("rg")
    if rg:
        argv = [rg, "--line-number", "--no-heading", "--color", "never", "--max-count", str(max_results)]
        if not case_sensitive:
            argv.append("-i")
        argv.extend([query, str(target)])
        out = _run(argv, ROOT)
        return json.dumps({"path": str(target), "query": query, "output": out}, ensure_ascii=False, indent=2)
    needle = query if case_sensitive else query.lower()
    hits = []
    files = [target] if target.is_file() else [p for p in target.rglob("*") if p.is_file()]
    for file in files:
        try:
            if file.stat().st_size > 2_000_000:
                continue
            for lineno, line in enumerate(file.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                hay = line if case_sensitive else line.lower()
                if needle in hay:
                    hits.append(f"{_display_path(file)}:{lineno}:{line[:300]}")
                    if len(hits) >= max_results:
                        break
        except OSError:
            continue
        if len(hits) >= max_results:
            break
    return json.dumps({"path": str(target), "query": query, "hits": hits}, ensure_ascii=False, indent=2)


@server.tool(annotations=READ_ONLY)
def git_status(cwd: str = ".") -> str:
    """Run `git status --short --branch` in the project."""
    target = _resolve(cwd)
    return _run(["git", "status", "--short", "--branch"], target)


@server.tool(annotations=READ_ONLY)
def git_diff(cwd: str = ".", staged: bool = False, max_chars: int = 20000) -> str:
    """Run `git diff` (optionally --staged) in the project."""
    target = _resolve(cwd)
    argv = ["git", "diff"]
    if staged:
        argv.append("--staged")
    return _clip(_run(argv, target), max_chars)


# ---------------------------------------------------------------------------
# StockStock SQLite helpers (fixed DB path, separate from the project root)
# ---------------------------------------------------------------------------

STOCKSTOCK_FORBIDDEN = ("drop", "alter", "attach", "detach", "pragma", "vacuum", "create", "reindex", "analyze")


def _stock_connect(readonly: bool) -> sqlite3.Connection:
    if not STOCKSTOCK_DB.is_file():
        raise ValueError(f"StockStock DB not found: {STOCKSTOCK_DB}")
    mode = "ro" if readonly else "rw"
    conn = sqlite3.connect(f"file:{STOCKSTOCK_DB}?mode={mode}", uri=True, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def _stock_account_id() -> str:
    if STOCKSTOCK_ACCOUNT_ID:
        return STOCKSTOCK_ACCOUNT_ID
    conn = _stock_connect(True)
    try:
        row = conn.execute("SELECT account_id FROM advanced_backtest_rules LIMIT 1").fetchone()
        if row:
            return row[0]
        row = conn.execute(
            "SELECT account_id FROM accounts WHERE enabled=1 ORDER BY (role='ROOT') DESC, created_at ASC LIMIT 1"
        ).fetchone()
        return row[0] if row else ""
    finally:
        conn.close()


def _stock_backup(conn: sqlite3.Connection) -> Path:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = BACKUP_DIR / f"stockstock_advanced_backtest_rules.{stamp}.json"
    rows = [dict(row) for row in conn.execute("SELECT * FROM advanced_backtest_rules")]
    path.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


@server.tool(annotations=READ_ONLY)
def stockstock_list_rules(limit: int = 100, include_request: bool = False, account_id: str = "") -> str:
    """List StockStock advanced backtest rules (read-only)."""
    conn = _stock_connect(True)
    try:
        acct = account_id or _stock_account_id()
        rows = conn.execute(
            "SELECT id, account_id, name, delete_protected, created_at, updated_at, "
            "length(request_json) AS request_chars "
            "FROM advanced_backtest_rules WHERE account_id=? ORDER BY updated_at DESC LIMIT ?",
            (acct, max(1, min(int(limit), 500))),
        ).fetchall()
        out = []
        for row in rows:
            item = dict(row)
            if include_request:
                full = conn.execute(
                    "SELECT request_json FROM advanced_backtest_rules WHERE id=?", (row["id"],)
                ).fetchone()
                item["request_json"] = full[0] if full else None
            out.append(item)
        return json.dumps({"account_id": acct, "count": len(out), "rules": out}, ensure_ascii=False, indent=2)
    finally:
        conn.close()


@server.tool(annotations=READ_ONLY)
def stockstock_get_rule(rule_id: str) -> str:
    """Get one StockStock advanced backtest rule, including request_json (read-only)."""
    conn = _stock_connect(True)
    try:
        row = conn.execute("SELECT * FROM advanced_backtest_rules WHERE id=?", (rule_id,)).fetchone()
        if row is None:
            raise ValueError(f"rule not found: {rule_id}")
        return json.dumps(dict(row), ensure_ascii=False, indent=2)
    finally:
        conn.close()


@server.tool(annotations=WRITE)
def stockstock_upsert_rules(rules: list[dict], account_id: str = "") -> str:
    """Insert or update StockStock advanced backtest rules.

    Each rule needs: name, request_json (JSON string or object).
    Optional: id, delete_protected. Existing rows are matched by id first, then
    by (account_id, name). The whole advanced_backtest_rules table is backed up
    to ~/.gemini_mcp/backups before the transaction.
    """
    if not rules:
        raise ValueError("rules is empty")
    if len(rules) > 20:
        raise ValueError("at most 20 rules per call")
    acct = account_id or _stock_account_id()
    if not acct:
        raise ValueError("account_id not found")
    now = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    conn = _stock_connect(False)
    try:
        backup = _stock_backup(conn)
        results = []
        conn.execute("BEGIN IMMEDIATE")
        try:
            for item in rules:
                name = str(item.get("name") or "").strip()
                request_json = item.get("request_json")
                if not name:
                    raise ValueError("rule.name is required")
                if isinstance(request_json, (dict, list)):
                    request_json = json.dumps(request_json, ensure_ascii=False)
                if not isinstance(request_json, str) or not request_json.strip():
                    raise ValueError(f"rule {name!r}: request_json is required")
                delete_protected = int(item.get("delete_protected") or 0)
                rule_id = str(item.get("id") or "").strip()

                existing = None
                if rule_id:
                    existing = conn.execute(
                        "SELECT id FROM advanced_backtest_rules WHERE id=?", (rule_id,)
                    ).fetchone()
                if existing:
                    conn.execute(
                        "UPDATE advanced_backtest_rules SET name=?, request_json=?, updated_at=?, delete_protected=? WHERE id=?",
                        (name, request_json, now, delete_protected, rule_id),
                    )
                    results.append({"id": rule_id, "action": "updated_by_id", "name": name})
                    continue

                existing = conn.execute(
                    "SELECT id FROM advanced_backtest_rules WHERE account_id=? AND name=?",
                    (acct, name),
                ).fetchone()
                if existing:
                    eff_id = existing[0]
                    conn.execute(
                        "UPDATE advanced_backtest_rules SET request_json=?, updated_at=?, delete_protected=? WHERE id=?",
                        (request_json, now, delete_protected, eff_id),
                    )
                    results.append({"id": eff_id, "action": "updated_by_name", "name": name})
                    continue

                eff_id = rule_id or str(uuid.uuid4())
                conn.execute(
                    "INSERT INTO advanced_backtest_rules "
                    "(id, account_id, name, request_json, created_at, updated_at, delete_protected) "
                    "VALUES (?,?,?,?,?,?,?)",
                    (eff_id, acct, name, request_json, now, now, delete_protected),
                )
                results.append({"id": eff_id, "action": "inserted", "name": name})
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        _audit("stockstock_upsert_rules", {"account_id": acct, "rules": results, "backup": str(backup)})
        return json.dumps(
            {"ok": True, "account_id": acct, "results": results, "backup": str(backup)},
            ensure_ascii=False,
            indent=2,
        )
    finally:
        conn.close()


@server.tool(annotations=WRITE)
def stockstock_execute_sql(sql: str, params: list | None = None) -> str:
    """Execute one idempotent INSERT/UPDATE/DELETE/WITH statement on the StockStock DB.

    DROP/ALTER/ATTACH/DETACH/PRAGMA/VACUUM/CREATE/REINDEX/ANALYZE are rejected.
    The advanced_backtest_rules table is backed up before the transaction.
    """
    text = (sql or "").strip()
    if not text:
        raise ValueError("sql is empty")
    head = text.split(None, 1)[0].lower()
    if head not in ("insert", "update", "delete", "with"):
        raise ValueError("only INSERT/UPDATE/DELETE/WITH is allowed")
    lowered = text.lower()
    for word in STOCKSTOCK_FORBIDDEN:
        if re.search(rf"\b{word}\b", lowered):
            raise ValueError(f"forbidden SQL keyword: {word}")
    conn = _stock_connect(False)
    try:
        backup = _stock_backup(conn)
        conn.execute("BEGIN IMMEDIATE")
        try:
            cur = conn.execute(text, params or [])
            rowcount = cur.rowcount
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        _audit("stockstock_execute_sql", {"sql": text[:500], "rowcount": rowcount, "backup": str(backup)})
        return json.dumps({"ok": True, "rowcount": rowcount, "backup": str(backup)}, ensure_ascii=False, indent=2)
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# StockStock REST API helpers (local Spring server on :18080)
# ---------------------------------------------------------------------------

def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _stock_create_session(account_id: str, ttl_secs: int = 600) -> tuple[str, str]:
    raw = _b64url(os.urandom(32))
    token_hash = _b64url(hashlib.sha256(raw.encode("utf-8")).digest())
    now = datetime.now(timezone.utc)
    now_text = now.isoformat(timespec="microseconds").replace("+00:00", "Z")
    expires_text = (now + timedelta(seconds=ttl_secs)).isoformat(timespec="microseconds").replace("+00:00", "Z")
    conn = _stock_connect(False)
    try:
        conn.execute(
            "INSERT INTO account_sessions "
            "(token_hash, account_id, password_change_required, expires_at, created_at, last_seen_at) "
            "VALUES (?,?,?,?,?,?)",
            (token_hash, account_id, 0, expires_text, now_text, now_text),
        )
        conn.commit()
    finally:
        conn.close()
    return raw, token_hash


def _stock_delete_session(token_hash: str) -> None:
    try:
        conn = _stock_connect(False)
        try:
            conn.execute("DELETE FROM account_sessions WHERE token_hash=?", (token_hash,))
            conn.commit()
        finally:
            conn.close()
    except Exception:
        pass


def _stock_api(method: str, path: str, body: dict | None = None, token: str | None = None, timeout: int = 60):
    url = f"{STOCKSTOCK_API}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Cookie"] = f"stockstock_session={token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip() else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except Exception:
            payload = raw
        raise RuntimeError(f"StockStock API HTTP {exc.code} {method} {path}: {payload}") from exc


def _stock_job_summary(job: dict) -> dict:
    keys = (
        "id", "ruleId", "ruleExists", "name", "sourceType", "sourceLabel",
        "status", "phase", "phaseLabel", "progress", "currentStep", "errorMessage",
        "from", "to", "createdAt", "startedAt", "completedAt", "updatedAt",
        "accumulatedRunMillis", "cacheHit",
    )
    summary = {key: job.get(key) for key in keys if key in job}
    metrics = job.get("metrics")
    if isinstance(metrics, dict):
        summary["metrics"] = metrics
    return summary


@server.tool(annotations=RUN)
def stockstock_run_backtest(
    rule_id: str,
    from_date: str = "",
    to_date: str = "",
    force_recompute: bool = False,
    wait_secs: int = 0,
) -> str:
    """Start a StockStock advanced backtest for an existing rule.

    Returns the job immediately. If wait_secs > 0, polls for up to 50 seconds
    and returns the latest status/metrics. Use stockstock_backtest_status for
    longer jobs. The Spring server must be running on :18080.
    """
    acct = _stock_account_id()
    if not acct:
        raise ValueError("StockStock account_id not found")
    raw, token_hash = _stock_create_session(acct)
    try:
        body = {}
        if from_date:
            body["from"] = from_date
        if to_date:
            body["to"] = to_date
        path = f"/api/v1/backtest-jobs/rules/{rule_id}/runs?forceRecompute={'true' if force_recompute else 'false'}"
        _, job = _stock_api("POST", path, body, raw)
        if not isinstance(job, dict) or not job.get("id"):
            raise RuntimeError(f"unexpected backtest response: {job!r}")
        job_id = job["id"]
        if wait_secs > 0:
            deadline = time.time() + max(0, min(int(wait_secs), 50))
            while time.time() < deadline:
                time.sleep(2)
                _, job = _stock_api("GET", f"/api/v1/backtest-jobs/{job_id}", token=raw)
                if job.get("status") in ("COMPLETED", "FAILED", "CANCELLED"):
                    break
        _audit("stockstock_run_backtest", {
            "rule_id": rule_id, "job_id": job_id, "status": job.get("status"),
            "from": from_date, "to": to_date, "force": force_recompute,
        })
        return json.dumps({"ok": True, "job": _stock_job_summary(job)}, ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2)
    finally:
        _stock_delete_session(token_hash)


@server.tool(annotations=READ_ONLY)
def stockstock_backtest_status(job_id: str) -> str:
    """Get the current status, progress and metrics of a StockStock backtest job."""
    acct = _stock_account_id()
    raw, token_hash = _stock_create_session(acct)
    try:
        _, job = _stock_api("GET", f"/api/v1/backtest-jobs/{job_id}", token=raw)
        return json.dumps({"ok": True, "job": _stock_job_summary(job)}, ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2)
    finally:
        _stock_delete_session(token_hash)


@server.tool(annotations=READ_ONLY)
def stockstock_backtest_result(job_id: str, include_equity: bool = False, equity_points: int = 30) -> str:
    """Get the final metrics of a completed StockStock backtest, optionally a sampled equity curve."""
    acct = _stock_account_id()
    raw, token_hash = _stock_create_session(acct)
    try:
        _, job = _stock_api("GET", f"/api/v1/backtest-jobs/{job_id}", token=raw)
        result = {"ok": True, "job": _stock_job_summary(job)}
        if include_equity and job.get("status") == "COMPLETED":
            try:
                _, equity = _stock_api("GET", f"/api/v1/backtest-jobs/{job_id}/equity", token=raw)
                points = equity if isinstance(equity, list) else (equity or {}).get("points") or []
                if isinstance(points, list) and points:
                    step = max(1, len(points) // max(1, int(equity_points)))
                    result["equity"] = {
                        "count": len(points),
                        "sampled": points[::step][: int(equity_points)],
                        "first": points[0],
                        "last": points[-1],
                    }
            except Exception as exc:
                result["equity_error"] = str(exc)
        return json.dumps(result, ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2)
    finally:
        _stock_delete_session(token_hash)


@server.tool(annotations=RUN)
def stockstock_cancel_backtest(job_id: str) -> str:
    """Cancel a queued/running StockStock backtest job."""
    acct = _stock_account_id()
    raw, token_hash = _stock_create_session(acct)
    try:
        _, job = _stock_api("POST", f"/api/v1/backtest-jobs/{job_id}/cancel", {}, raw)
        _audit("stockstock_cancel_backtest", {"job_id": job_id})
        return json.dumps({"ok": True, "job": _stock_job_summary(job) if isinstance(job, dict) else job}, ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2)
    finally:
        _stock_delete_session(token_hash)


def main() -> None:
    host = os.environ.get("GEMINI_MCP_HOST", "127.0.0.1")
    port = int(os.environ.get("GEMINI_MCP_PORT", "8766"))
    path = os.environ.get("GEMINI_MCP_PATH", "/mcp")
    # GEMINI_MCP_ALLOWED_HOST 支持逗号/空格分隔多个 Host。带端口的条目（例如
    # Tailscale Funnel 的 macbook-air-2.tail92eead.ts.net:10000）会同时放行不带端口的
    # 形式，避免反向代理改写 Host 后校验失败。
    raw_allowed = os.environ.get("GEMINI_MCP_ALLOWED_HOST", "")
    allowed_hosts = [
        "127.0.0.1",
        f"127.0.0.1:{port}",
        "localhost",
        f"localhost:{port}",
        "[::1]",
        f"[::1]:{port}",
    ]
    allowed_origins: list[str] = []
    for entry in [item.strip() for item in raw_allowed.replace(",", " ").split() if item.strip()]:
        bare, _, entry_port = entry.rpartition(":")
        if bare and entry_port.isdigit():
            allowed_hosts.extend([entry, bare])
        else:
            allowed_hosts.extend([entry, f"{entry}:{port}"])
        allowed_origins.extend([f"https://{entry}", f"http://{entry}"])
    allowed_hosts = list(dict.fromkeys(allowed_hosts))
    allowed_origins = list(dict.fromkeys(allowed_origins))
    security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=allowed_hosts,
        allowed_origins=allowed_origins,
    )
    server.run(
        transport="streamable-http",
        host=host,
        port=port,
        streamable_http_path=path,
        transport_security=security,
    )


if __name__ == "__main__":
    main()
