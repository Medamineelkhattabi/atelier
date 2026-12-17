"""Send a message from Atelier into one of the owner's own Claude Code sessions (pae.claude_sessions).

The message runs in that same session, with the owner's own Claude Code: the newest one the Claude app installed,
its sign-in (`~/.claude`, not Atelier's own), the owner's settings, CLAUDE.md files and connected tools, in the
session's folder and in the session's own permission mode, as if typed in Claude Code. What it does is written to
the session's file, so the session's page shows it live.

Rules:
- one message at a time per session, and never while the session works in Claude Code (two writers on one session);
- an action Claude Code would ask the owner about is refused, with a note to the session: nobody can answer that
  question from here, and Atelier never approves on the owner's behalf;
- subscription only (pae.subscription): an API-key sign-in, the plan's limit or paid usage credits stop the message.
"""

from __future__ import annotations

import asyncio
import glob
import os
import re
import shutil
from collections import deque
from datetime import UTC, datetime
from pathlib import Path

from pae.claude_sessions import ClaudeSessions, _lines, _read
from pae.subscription import PolicyViolation, assert_clean_environment, check_credential_source, classify_rate_limit

MODES = {"default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"}
MAX_RUNNING = 2
TEXT_LIMIT = 20_000
REFUSED = (
    "Sent from Atelier: nobody can approve this action from here. Do not try it again; tell the owner what you "
    "wanted to do and why, so they can do it from Claude Code."
)


class SendRefused(Exception):
    """The message cannot be sent now (the session is busy, the text is empty...)."""


def find_owner_cli() -> str | None:
    """The owner's own Claude Code: the newest the Claude app installed, else `claude` on the PATH, else the copy
    bundled with Atelier."""
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Claude-Data"
    found = glob.glob(str(base / "*" / "claude-code" / "*" / "*" / "claude.exe"))

    def version(path: str) -> tuple:
        name = Path(path).parent.parent.name
        return tuple(int(n) for n in re.findall(r"\d+", name))

    if found:
        return max(found, key=version)
    on_path = shutil.which("claude")
    if on_path:
        return on_path
    from pae.runtime.claude_code import find_cli

    return find_cli(None)


def session_mode(path: Path) -> str | None:
    """The permission mode the session last ran in, from the end of its file."""
    size = path.stat().st_size
    entries = _lines(_read(path, max(0, size - 512 * 1024), 512 * 1024), size > 512 * 1024)
    for entry in reversed(entries):
        mode = entry.get("permissionMode")
        if isinstance(mode, str) and mode in MODES:
            return mode
    return None


def _now() -> str:
    return datetime.now(UTC).isoformat()


class SessionMessages:
    def __init__(self, sessions: ClaudeSessions, redact=lambda text: text, cli_finder=find_owner_cli) -> None:
        self.sessions = sessions
        self.redact = redact
        self.cli_finder = cli_finder
        self.jobs: dict[str, list[dict]] = {}
        self._tasks: set[asyncio.Task] = set()
        self._counter = 0

    def state(self, session_id: str) -> dict:
        """What the page needs: the messages sent from Atelier, whether one can be sent now, and the mode."""
        path = self.sessions.find(session_id)
        summary = self.sessions.summary(path) if path else None
        if summary is None:
            raise KeyError(session_id)
        reason = self._refusal(session_id, summary)
        return {
            "items": self.jobs.get(session_id, [])[-20:],
            "can_send": reason is None,
            "reason": reason,
            "mode": session_mode(path),
            "cli_found": self.cli_finder() is not None,
        }

    def _refusal(self, session_id: str, summary) -> str | None:
        if any(job["status"] == "running" for job in self.jobs.get(session_id, [])):
            return "Your previous message is still running in this session."
        if summary.status == "working":
            return "This session is working right now. Send your message when it is idle."
        running = sum(1 for jobs in list(self.jobs.values()) for job in list(jobs) if job["status"] == "running")
        if running >= MAX_RUNNING:
            return f"{MAX_RUNNING} messages are already running in other sessions."
        if not summary.folder or not Path(summary.folder).is_dir():
            return "This session's folder no longer exists on this PC."
        return None

    def send(self, session_id: str, text: str) -> dict:
        text = (text or "").strip()
        if not text:
            raise SendRefused("Write a message first.")
        if len(text) > TEXT_LIMIT:
            raise SendRefused(f"The message is too long (at most {TEXT_LIMIT} characters).")
        path = self.sessions.find(session_id)
        summary = self.sessions.summary(path) if path else None
        if summary is None:
            raise KeyError(session_id)
        reason = self._refusal(session_id, summary)
        if reason:
            raise SendRefused(reason)
        cli = self.cli_finder()
        if not cli:
            raise SendRefused("Your coding agent's program was not found on this PC.")
        self._counter += 1
        job = {
            "id": f"m{self._counter}",
            "session_id": session_id,
            "text": self.redact(text),
            "status": "running",
            "mode": session_mode(path) or "default",
            "started_at": _now(),
            "finished_at": None,
            "error": None,
            "code": None,
        }
        self.jobs.setdefault(session_id, []).append(job)
        task = asyncio.create_task(self._run(job, text, summary.folder, cli))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return job

    async def _run(self, job: dict, text: str, folder: str, cli: str) -> None:
        stderr: deque[str] = deque(maxlen=20)
        try:
            await self._converse(job, text, folder, cli, stderr)
            if job["status"] == "running":
                job["status"] = "done"
        except asyncio.CancelledError:
            job.update(status="failed", error="Atelier stopped while the message was running.")
            raise
        except PolicyViolation as exc:
            job.update(status="failed", error=str(exc), code="policy_violation")
        except Exception as exc:  # noqa: BLE001 - the page shows what went wrong
            detail = f"{type(exc).__name__}: {exc} {' | '.join(list(stderr)[-3:])}".strip()
            signed_out = any(word in detail.lower() for word in ("not logged in", "log in", "login", "authenticat"))
            job.update(
                status="failed", error=self.redact(detail[:600]), code="not_signed_in" if signed_out else "failed"
            )
        finally:
            job["finished_at"] = _now()

    async def _converse(self, job: dict, text: str, folder: str, cli: str, stderr: deque) -> None:
        from claude_agent_sdk import (
            ClaudeAgentOptions,
            ClaudeSDKClient,
            PermissionResultDeny,
            RateLimitEvent,
            ResultMessage,
            SystemMessage,
        )

        assert_clean_environment()  # no paid credential may reach Claude Code
        if os.environ.get("CLAUDE_CONFIG_DIR"):  # the SDK adds to this process's environment; it cannot remove
            raise PolicyViolation("CLAUDE_CONFIG_DIR is set for Atelier: the owner's own Claude Code home is unknown")

        async def can_use_tool(tool_name, tool_input, context):
            return PermissionResultDeny(message=REFUSED)

        options = ClaudeAgentOptions(
            cli_path=cli,
            cwd=folder,
            resume=job["session_id"],
            fork_session=False,
            permission_mode=job["mode"],
            setting_sources=["user", "project", "local"],
            system_prompt={"type": "preset", "preset": "claude_code"},
            can_use_tool=can_use_tool,
            stderr=lambda line: stderr.append(line),
        )
        async with ClaudeSDKClient(options=options) as client:
            await client.query(text)
            async for message in client.receive_response():
                if isinstance(message, SystemMessage) and message.subtype == "init":
                    check_credential_source((message.data or {}).get("apiKeySource"))
                elif isinstance(message, RateLimitEvent):
                    signal = classify_rate_limit(message.rate_limit_info)
                    if signal.action in ("stop_limit", "stop_overage"):
                        await client.interrupt()
                        job.update(status="failed", error=f"Stopped: {signal.message}.", code="usage_limit")
                        return
                elif isinstance(message, ResultMessage) and message.is_error:
                    detail = message.result or "; ".join(map(str, message.errors or [])) or message.subtype
                    lowered = detail.lower()
                    signed_out = any(word in lowered for word in ("login", "log in", "authenticat", "oauth"))
                    job.update(
                        status="failed",
                        error=self.redact(str(detail)[:600]),
                        code="not_signed_in" if signed_out else "failed",
                    )
                    return
