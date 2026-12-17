"""The owner's own Claude Code sessions (the Claude desktop app, `claude` in a terminal), shown read-only in Atelier.

Claude Code saves each session as a JSON-lines file: ~/.claude/projects/<folder>/<session id>.jsonl. Atelier only
reads these files: it never changes them and never controls the sessions. The format belongs to Claude Code and has
no public contract, so every field is read defensively and anything unknown is skipped.

Session files can reach hundreds of megabytes, so a list reads only the start and the end of each file (cached by
size and modification time), and a session's page reads at most its newest TAIL_BYTES.
"""

from __future__ import annotations

import difflib
import json
import os
import re
import threading
from collections import deque
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from pae.security import REDACTED, SENSITIVE_KEYS

SESSION_ID = re.compile(r"^[0-9a-fA-F-]{8,64}$")
HEAD_BYTES = 128 * 1024
TAIL_BYTES = 512 * 1024
PAGE_TAIL_BYTES = 8 * 1024 * 1024  # a session page shows the newest part of a long session
MAX_ITEMS = 400
WORKING_S = 120  # a file that says nothing of its turn (older Claude Code): working if written in the last 2 minutes
THINKING_S = (
    10 * 60
)  # a request or a result not answered yet: working this long without a write (then most likely closed)
WAITING_S = 30 * 60  # an action without its result (a long command, a permission prompt): working this long
ENDED_TURN = {"end_turn", "stop_sequence", "max_tokens", "refusal"}  # the request's final answer was written
OPEN_TURN = {"tool_use", "pause_turn"}  # the agent goes on after this message
INTERRUPTED = "[Request interrupted by user"  # what Claude Code writes when the owner stops a request
TEXT_LIMIT = 20_000
OUTPUT_LIMIT = 4_000
EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
SOURCES = {"claude-desktop": "desktop", "cli": "terminal", "claude-vscode": "other", "sdk-cli": "other"}


def default_folder() -> Path:
    return Path.home() / ".claude" / "projects"


@dataclass
class Summary:
    id: str
    title: str
    folder: str | None
    started_at: str | None
    updated_at: str
    status: str
    source: str
    first_prompt: str | None
    last_prompt: str | None
    model: str | None
    lines_added: int | None
    lines_removed: int | None
    project_id: str | None = None
    project_name: str | None = None
    # What the session is doing now: {"state": "tool" | "thinking" | "answered", "text": ..., "since": ...}.
    activity: dict | None = None
    path: str = field(default="", repr=False)


def _lines(data: bytes, partial_start: bool) -> list[dict]:
    """JSON objects in a chunk of a JSON-lines file; a cut first line (read from the middle) is dropped."""
    text = data.decode("utf-8", errors="replace").split("\n")
    if partial_start and text:
        text = text[1:]
    out = []
    for line in text:
        line = line.strip()
        if not line:
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue  # a line cut at the end of a chunk, or one being written
        if isinstance(value, dict):
            out.append(value)
    return out


LINE_SEARCH_BYTES = 64 * 1024 * 1024  # how far back the start of a very long line is looked for


def _line_start(path: Path, position: int) -> int:
    """Where the line holding `position` starts, so a read from there gets whole lines (a session's newest line can
    be larger than the part a page reads: a big file or image). -1 when it is too far back to find."""
    if position <= 0:
        return 0
    try:
        with path.open("rb") as handle:
            end = position
            while end > 0 and position - end < LINE_SEARCH_BYTES:
                begin = max(0, end - 1024 * 1024)
                handle.seek(begin)
                found = handle.read(end - begin).rfind(b"\n")
                if found >= 0:
                    return begin + found + 1
                end = begin
            return 0 if end == 0 else -1
    except OSError:
        return -1


def _read(path: Path, start: int, size: int) -> bytes:
    with path.open("rb") as handle:
        handle.seek(max(0, start))
        return handle.read(size)


def prompt_text(entry: dict) -> str | None:
    """What the owner typed, or None for anything else (tool results, notices, injected context)."""
    if entry.get("type") != "user" or entry.get("isMeta") or entry.get("isSidechain"):
        return None
    origin = entry.get("origin")
    if isinstance(origin, dict) and origin.get("kind") not in (None, "human"):
        return None
    if entry.get("turnOrigin") not in (None, "human"):
        return None
    content = _message(entry).get("content")
    if isinstance(content, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return None
        content = "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    if not isinstance(content, str) or not content.strip():
        return None
    text = content.strip()
    if origin is None and text.startswith("<"):  # older files: commands, notices and reminders start with a tag
        return None
    return text


def _message(entry: dict) -> dict:
    """An entry's message, or {} when it has none or an unexpected one (a line of another shape never breaks a page)."""
    message = entry.get("message")
    return message if isinstance(message, dict) else {}


def _iso(value) -> str | None:
    return value if isinstance(value, str) and value else None


class ClaudeSessions:
    def __init__(self, folder: Path | None = None, redact=lambda text: text, redaction=lambda: 0) -> None:
        self.folder = folder or default_folder()
        self.redact = redact
        self.redaction = redaction  # changes when the known secrets change: everything shown is redacted again
        self._cache: dict[str, tuple[tuple[int, int], Summary]] = {}
        self._tails: dict[str, _Tail] = {}
        self._results: dict[tuple, dict] = {}
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    @property
    def available(self) -> bool:
        return self.folder.is_dir()

    def files(self) -> list[Path]:
        """One file per session: when a session id is in two folders (a copied folder), the one written last."""
        if not self.available:
            return []
        newest: dict[str, tuple[float, Path]] = {}
        for path in self.folder.glob("*/*.jsonl"):
            if not SESSION_ID.match(path.stem):
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            if path.stem not in newest or mtime > newest[path.stem][0]:
                newest[path.stem] = (mtime, path)
        return [path for _, path in newest.values()]

    def summary(self, path: Path) -> Summary | None:
        try:
            stat = path.stat()
        except OSError:
            return None
        key = (stat.st_size, stat.st_mtime_ns, self.redaction())
        cached = self._cache.get(str(path))
        if cached and cached[0] == key:
            return self._with_status(cached[1], stat.st_mtime)
        try:
            if stat.st_size <= HEAD_BYTES + TAIL_BYTES:
                head = tail = _lines(_read(path, 0, stat.st_size), False)
            else:
                head = _lines(_read(path, 0, HEAD_BYTES), False)
                tail = _lines(_read(path, stat.st_size - TAIL_BYTES, TAIL_BYTES), True)
        except OSError:
            return None
        found = _scan(head, tail)
        if not found["seen"]:
            return None  # not a session file this reader understands
        updated = found["updated_at"] or datetime.fromtimestamp(stat.st_mtime, UTC).isoformat()
        first = found["first_prompt"] or found["last_prompt"]
        title = found["title"] or (first or "Untitled session").splitlines()[0]
        summary = Summary(
            id=path.stem,
            title=self.redact(title)[:160],
            folder=_home(found["cwds"], path.parent.name),
            started_at=found["started_at"],
            updated_at=updated,
            status="idle",
            source=SOURCES.get(found["entrypoint"] or "", "other"),
            first_prompt=self.redact(first)[:600] if first else None,
            last_prompt=self.redact(found["last_prompt"])[:600] if found["last_prompt"] else None,
            model=found["model"],
            lines_added=found["lines_added"],
            lines_removed=found["lines_removed"],
            activity=_redact_activity(found["activity"], self.redact),
            path=str(path),
        )
        self._cache[str(path)] = (key, summary)
        return self._with_status(summary, stat.st_mtime)

    @staticmethod
    def _with_status(summary: Summary, mtime: float) -> Summary:
        return Summary(**{**asdict(summary), "status": session_status(summary.activity, mtime)})

    def find(self, session_id: str) -> Path | None:
        if not SESSION_ID.match(session_id or "") or not self.available:
            return None
        found = []
        for path in self.folder.glob(f"*/{session_id}.jsonl"):
            try:
                found.append((path.stat().st_mtime, path))
            except OSError:
                continue
        return max(found)[1] if found else None

    def _newest(self, session_id: str) -> tuple[Summary, list[dict], bool, tuple, int] | None:
        """The session's summary, its newest entries (up to PAGE_TAIL_BYTES), whether earlier ones are left out, a
        version (how far the file was read, and the redaction) and the number of the first request in the entries.

        Session files only grow: after the first read, only the bytes Claude Code appended since are read and parsed,
        so following a live session costs a few lines per change, not the whole newest part again."""
        path = self.find(session_id)
        summary = self.summary(path) if path else None
        if summary is None:
            return None
        with self._guard:
            lock = self._locks.setdefault(str(path), threading.Lock())
        with lock:
            try:
                size = path.stat().st_size
            except OSError:
                return None  # the file went away (deleted, moved)
            tail = self._tails.get(str(path))
            if tail is None or size < tail.end:  # first look, or the file was rewritten
                start = _line_start(path, max(0, size - PAGE_TAIL_BYTES))
                tail = _Tail(end=max(0, start), truncated=start != 0, skip_partial=start < 0)
                with self._guard:
                    if len(self._tails) >= 8:  # the few sessions being looked at
                        self._tails.pop(next(iter(self._tails)), None)
                    self._tails[str(path)] = tail
            if size > tail.end:
                try:
                    tail.consume(_read(path, tail.end, size - tail.end))
                except OSError:
                    return None
            entries = [entry for entry, _ in tail.entries]
            return summary, entries, tail.truncated, (tail.end, self.redaction()), tail.dropped_prompts + 1

    def _cached(self, key: tuple, build) -> dict:
        """One build per change of the file (or of the redaction), shared by every page and refresh that asks."""
        with self._guard:
            result = self._results.get(key)
        if result is None:
            result = build()
            with self._guard:
                if len(self._results) >= 32:
                    self._results.pop(next(iter(self._results)), None)
                self._results[key] = result
        return result

    def detail(self, session_id: str) -> dict | None:
        found = self._newest(session_id)
        if found is None:
            return None
        summary, entries, truncated, end, first = found

        def build() -> dict:
            items, files = timeline(entries, self.redact, first)
            cut = truncated
            if len(items) > MAX_ITEMS:
                items, cut = items[-MAX_ITEMS:], True
            return {
                "items": items,
                "truncated": cut,
                "files_changed": files,
                "plan": current_plan(entries, self.redact),
            }

        return {"session": summary, **self._cached(("detail", session_id, end), build)}

    def changes(self, session_id: str) -> dict | None:
        """Every change the session made to files, as diffs, by file (`session_changes`)."""
        found = self._newest(session_id)
        if found is None:
            return None
        _summary, entries, truncated, end, _first = found
        return self._cached(("changes", session_id, end), lambda: session_changes(entries, self.redact, truncated))

    def graph(self, session_id: str, project_id: str | None = None, agent_name: str = "Claude Code") -> dict | None:
        found = self._newest(session_id)
        if found is None:
            return None
        summary, entries, truncated, end, first = found
        key = ("graph", session_id, end, summary.status, project_id, agent_name)
        return self._cached(
            key, lambda: session_graph(summary, entries, self.redact, truncated, project_id, agent_name, first)
        )


def _slug(folder: str) -> str:
    return re.sub(r"[^A-Za-z0-9]", "-", folder)


def _home(cwds: list[str], slug: str) -> str | None:
    """The session's own folder: the one Claude Code named its file's folder after (resuming it from anywhere else
    looks in the wrong place), else the first it worked in. A session can `cd` elsewhere along the way."""
    return next((c for c in cwds if _slug(c) == slug), cwds[0] if cwds else None)


def _scan(head: list[dict], tail: list[dict]) -> dict:
    found: dict = {
        "seen": False,
        "cwd": None,
        "cwds": [],
        "entrypoint": None,
        "started_at": None,
        "updated_at": None,
        "first_prompt": None,
        "last_prompt": None,
        "title": None,
        "model": None,
        "lines_added": None,
        "lines_removed": None,
        "activity": None,
    }
    for entry in head:
        if entry.get("type") in ("user", "assistant"):
            found["seen"] = True
            found["cwd"] = found["cwd"] or entry.get("cwd")
            if isinstance(entry.get("cwd"), str) and entry["cwd"] not in found["cwds"]:
                found["cwds"].append(entry["cwd"])
            found["entrypoint"] = found["entrypoint"] or entry.get("entrypoint")
            found["started_at"] = found["started_at"] or _iso(entry.get("timestamp"))
        if found["first_prompt"] is None:
            found["first_prompt"] = prompt_text(entry)
    for entry in tail:
        kind = entry.get("type")
        if kind in ("user", "assistant"):
            found["seen"] = True
            found["cwd"] = entry.get("cwd") or found["cwd"]
            if isinstance(entry.get("cwd"), str) and entry["cwd"] not in found["cwds"]:
                found["cwds"].append(entry["cwd"])
            found["updated_at"] = _iso(entry.get("timestamp")) or found["updated_at"]
            found["entrypoint"] = found["entrypoint"] or entry.get("entrypoint")
        if kind == "custom-title" and isinstance(entry.get("customTitle"), str):
            found["title"] = entry["customTitle"].strip() or found["title"]
        elif kind == "last-prompt" and isinstance(entry.get("lastPrompt"), str):
            found["last_prompt"] = entry["lastPrompt"].strip() or found["last_prompt"]
        elif kind == "assistant":
            model = _message(entry).get("model")
            if isinstance(model, str) and not model.startswith("<"):
                found["model"] = model
        elif kind == "cost-state":
            for key, name in (("lines_added", "totalLinesAdded"), ("lines_removed", "totalLinesRemoved")):
                if isinstance(entry.get(name), int):
                    found[key] = entry[name]
        text = prompt_text(entry)
        if text:
            found["last_prompt"] = text
    found["activity"] = current_activity(tail)
    return found


def session_status(activity: dict | None, mtime: float, now: float | None = None) -> str:
    """ "working" while the session's last request is not finished, else "idle", from what the file says:

    - its final answer was written, or the owner stopped it: idle at once, however recent the file;
    - a request, a result or an action not answered yet: working, even with nothing written for a while (a long
      command or a permission prompt up to WAITING_S, the model's thinking up to THINKING_S; past that, Claude Code
      was most likely closed in the middle);
    - a file that does not say (Claude Code versions that wrote no stop reason): working if written in the last
      WORKING_S, or while an action waits for its result."""
    quiet = (now if now is not None else datetime.now(UTC).timestamp()) - mtime
    activity = activity or {}
    turn, state = activity.get("turn"), activity.get("state")
    if turn == "ended":
        return "idle"
    if turn == "open":
        return "working" if quiet < (WAITING_S if state == "tool" else THINKING_S) else "idle"
    return "working" if quiet < WORKING_S or (state == "tool" and quiet < WAITING_S) else "idle"


def turn_state(entries: list[dict]) -> str | None:
    """Whether the session's last request is finished: "ended" (its final answer was written, or it was stopped),
    "open" (a request, a result or an action not answered yet), or None when the file does not say."""
    for entry in reversed(entries):
        if entry.get("isSidechain") or entry.get("isMeta") or entry.get("isCompactSummary"):
            continue  # a helper's own work, injected context, a summary of earlier messages: not the request's state
        kind = entry.get("type")
        message = _message(entry)
        if kind == "assistant":
            reason = message.get("stop_reason")
            return "ended" if reason in ENDED_TURN else "open" if reason in OPEN_TURN else None
        if kind != "user":
            continue  # notes Claude Code adds around the conversation (titles, hooks, requests to the model…)
        content = message.get("content")
        if isinstance(content, list):
            if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
                return "open"  # a result: the agent goes on
            content = "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
        text = content.strip() if isinstance(content, str) else ""
        if not text:
            continue
        if text.startswith(INTERRUPTED) or text.startswith(("<local-command-stdout>", "<local-command-stderr>")):
            return "ended"  # stopped by the owner, or a command of Claude Code's own that asks nothing of the model
        return "open"  # a request (typed, a slash command, a notice the agent answers)
    return None


def current_activity(entries: list[dict]) -> dict | None:
    """What the session is doing at the end of these entries, as Claude Code's own status line would say it: an
    action still waiting for its result, thinking after a request or a result, or its last answer."""
    pending: dict[str, tuple[str, str | None]] = {}
    last: tuple[str, str, str | None] | None = None  # (state, text, since)
    for entry in entries:
        if entry.get("isSidechain"):
            continue
        at = _iso(entry.get("timestamp"))
        if prompt_text(entry):
            pending.clear()
            last = ("thinking", "Thinking", at)
            continue
        content = _message(entry).get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            kind = block.get("type")
            if entry.get("type") == "assistant" and kind == "tool_use":
                args = block.get("input") if isinstance(block.get("input"), dict) else {}
                pending[str(block.get("id"))] = (
                    tool_summary(str(block.get("name") or "tool"), args, entry.get("cwd")),
                    at,
                )
            elif entry.get("type") == "assistant" and kind == "text" and str(block.get("text") or "").strip():
                last = ("answered", block["text"].strip().splitlines()[0][:200], at)
            elif entry.get("type") == "user" and kind == "tool_result":
                pending.pop(str(block.get("tool_use_id")), None)
                last = ("thinking", "Thinking", at)
    turn = turn_state(entries)
    if pending and turn != "ended":
        text, since = list(pending.values())[-1]
        return {"state": "tool", "text": text, "since": since, "turn": turn}
    return {"state": last[0], "text": last[1], "since": last[2], "turn": turn} if last else None


def _redact_activity(activity: dict | None, redact) -> dict | None:
    return {**activity, "text": redact(activity["text"])} if activity else None


def _first_line(value, limit: int) -> str:
    return str(value).strip().splitlines()[0][:limit] if str(value).strip() else ""


def shown_path(path: str, cwd: object) -> str:
    """A path inside the session's folder from there (``src/app.py``), any other path whole."""
    if not isinstance(cwd, str) or not cwd.strip():
        return path
    base = cwd.replace("\\", "/").rstrip("/")
    full = path.replace("\\", "/")
    if full.lower().startswith(base.lower() + "/"):
        return full[len(base) + 1 :]
    return path


def tool_summary(name: str, args: dict, cwd: object = None) -> str:
    if name in PLAN_TOOLS:
        return "Updated the to-do list"
    if name == "mcp__ccd_turn__wrap_up":
        return "Summed up: " + _first_line(args.get("recap") or "what was done", 160)
    if name == "mcp__ccd_session__mark_chapter" and args.get("title"):
        return "New chapter: " + _first_line(args["title"], 120)
    if name == "mcp__ccd_session__start_session":
        return "Started another session: " + _first_line(args.get("title") or args.get("name") or "", 120)
    if name == "AskUserQuestion":
        questions = args.get("questions") if isinstance(args.get("questions"), list) else []
        first = questions[0].get("question") if questions and isinstance(questions[0], dict) else None
        return "Asked you: " + _first_line(first, 160) if first else "Asked you a question"
    if name == "SendUserFile":
        count = len(args.get("files")) if isinstance(args.get("files"), list) else 1
        return f"Sent you {count} file{'s' if count != 1 else ''}"
    if name == "Skill" and args.get("skill"):
        return f"Used the {_first_line(args['skill'], 80)} skill"
    if name == "ToolSearch":
        return "Loaded more tools"
    if name == "TaskStop":
        return "Stopped a background task"
    if name == "Monitor" and args.get("description"):
        return "Watched: " + _first_line(args["description"], 120)
    if name.startswith("mcp__"):  # a connected tool: mcp__<server>__<tool>
        parts = name.split("__")
        tool = parts[-1].replace("_", " ")
        server = parts[1].replace("_", " ") if len(parts) > 2 else ""
        return f"Used {tool} ({server})" if server else f"Used {tool}"
    path = args.get("file_path") or args.get("notebook_path") or args.get("path")
    if name in EDIT_TOOLS | {"Read"} and isinstance(path, str):
        return f"{name} {shown_path(path, cwd)}"
    if name in ("Bash", "PowerShell") and isinstance(args.get("command"), str) and args["command"].strip():
        return f"Ran {_first_line(args['command'], 160)}"
    if name in ("Grep", "Glob") and isinstance(args.get("pattern"), str):
        return f"{'Searched for' if name == 'Grep' else 'Listed'} {args['pattern'][:120]}"
    if name == "WebFetch" and isinstance(args.get("url"), str):
        return f"Opened {args['url'][:160]}"
    if name == "WebSearch" and isinstance(args.get("query"), str):
        return f"Searched the web for {args['query'][:120]}"
    if name in ("Task", "Agent") and isinstance(args.get("description"), str):
        return f"Started a helper: {args['description'][:120]}"
    if isinstance(args.get("description"), str):
        return f"{name}: {args['description'][:120]}"
    return name


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "") if b.get("type") == "text" else f"[{b.get('type')}]"
            for b in content
            if isinstance(b, dict)
        )
    return ""


def _redact_value(value, redact):
    """Every string of a tool's input redacted, and the value of a secret-looking key hidden: done on the values
    themselves, never on their JSON text (where escaping hides secrets and a replacement can break the JSON)."""
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        return {
            k: REDACTED
            if isinstance(k, str) and SENSITIVE_KEYS.search(k) and isinstance(v, str) and v
            else _redact_value(v, redact)
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_redact_value(v, redact) for v in value]
    return value


def _short(value, limit: int):
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + f"… [{len(value) - limit} more characters]"
    if isinstance(value, dict):
        return {k: _short(v, limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_short(v, limit) for v in value[:50]]
    return value


def timeline(entries: list[dict], redact, first: int = 1) -> tuple[list[dict], list[str]]:
    """Prompts, replies and tool calls (with their results), oldest first, and the files the session changed. Each
    prompt has its request number, `first` for the first one in these entries (as on the map)."""
    prompts = 0
    items: list[dict] = []
    tools: dict[str, dict] = {}
    files: list[str] = []
    for entry in entries:
        at = _iso(entry.get("timestamp"))
        text = prompt_text(entry)
        if text:
            prompts += 1
            items.append({"kind": "prompt", "text": redact(text)[:TEXT_LIMIT], "at": at, "number": first + prompts - 1})
            continue
        if entry.get("isSidechain"):
            continue
        content = _message(entry).get("content")
        if not isinstance(content, list):
            continue
        if entry.get("type") == "assistant":
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and str(block.get("text") or "").strip():
                    items.append({"kind": "reply", "text": redact(block["text"])[:TEXT_LIMIT], "at": at})
                elif block.get("type") == "tool_use":
                    name = str(block.get("name") or "tool")
                    args = block.get("input") if isinstance(block.get("input"), dict) else {}
                    path = args.get("file_path") or args.get("notebook_path")
                    if name in EDIT_TOOLS and isinstance(path, str) and path not in files:
                        files.append(path)
                    change = edit_hunks(name, args)
                    counts = _hunk_counts(change[1]) if change else None
                    item = {
                        "kind": "tool",
                        "id": str(block.get("id") or len(items)),
                        "name": name,
                        "category": category(name),
                        "summary": redact(tool_summary(name, args, entry.get("cwd"))),
                        "input": _short(_redact_value(args, redact), OUTPUT_LIMIT),
                        "output": None,
                        "is_error": False,
                        "at": at,
                        "finished_at": None,
                        "added": counts[0] if counts else None,
                        "removed": counts[1] if counts else None,
                    }
                    tools[item["id"]] = item
                    items.append(item)
        elif entry.get("type") == "user":
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    item = tools.get(str(block.get("tool_use_id")))
                    if item is not None:
                        item["output"] = _short(redact(_result_text(block.get("content"))), OUTPUT_LIMIT)
                        item["is_error"] = bool(block.get("is_error"))
                        item["finished_at"] = at
    return items, files


def owning_project(folder: str | None, projects: list[dict]) -> dict | None:
    """The active Atelier project whose folder holds `folder` (the innermost one)."""
    if not folder:
        return None
    target = os.path.normcase(os.path.abspath(folder)).rstrip("\\/")
    best, best_len = None, -1
    for project in projects:
        root = os.path.normcase(os.path.abspath(project.get("workspace") or "")).rstrip("\\/")
        if project.get("archived") or not project.get("workspace"):
            continue
        if (target == root or target.startswith(root + os.sep)) and len(root) > best_len:
            best, best_len = project, len(root)
    return best


# ------------------------------------------------------------------ the detailed map of a session

MAX_TURNS = 60  # the map of a very long session keeps its newest requests
HELPER_TOOLS = {"Task", "Agent"}
AGENT_ID = "coding-agent"


def _parse(stamp: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat(stamp.replace("Z", "+00:00")) if stamp else None
    except ValueError:
        return None


def _seconds(start: str | None, end: str | None) -> float | None:
    a, b = _parse(start), _parse(end)
    return round((b - a).total_seconds(), 2) if a and b and b >= a else None


def _new_turn(index: int, text: str, at: str | None) -> dict:  # index 0: a request whose start is not read
    return {
        "index": index,
        "text": text,
        "started_at": at,
        "finished_at": at,
        "answers": [],
        "tools": {},
        "tool_calls": 0,
        "usage": {},  # message id -> (new input tokens, output tokens)
        "actions": [],  # every action, in order, with its result once it has one
        "errors": 0,
    }


ACTION_REQUESTS = 5  # the newest requests show each of their actions on the map
ACTION_LIMIT = 15  # actions shown per request; earlier ones are counted in one node
CATEGORIES = {  # what kind of work an action is, for the map's colours and icons
    "Read": "read", "NotebookRead": "read", "Edit": "edit", "Write": "edit", "MultiEdit": "edit",
    "NotebookEdit": "edit", "Bash": "run", "PowerShell": "run", "BashOutput": "run", "KillShell": "run",
    "Grep": "search", "Glob": "search", "LS": "search", "WebFetch": "web", "WebSearch": "web", "TodoWrite": "plan",
    "Task": "helper", "Agent": "helper", "mcp__ccd_turn__update_plan": "plan", "mcp__ccd_turn__wrap_up": "plan",
    "mcp__ccd_session__mark_chapter": "plan",
}  # fmt: skip


def category(name: str) -> str:
    """read, edit, run, search, web, plan, helper, tool (a connected tool) or other."""
    if name in CATEGORIES:
        return CATEGORIES[name]
    return "tool" if name.startswith("mcp__") else "other"


GROUPED = {  # consecutive actions of these kinds make one node
    "Read": "Read {n} files",
    "Grep": "Searched {n} times",
    "Glob": "Listed files {n} times",
    "WebFetch": "Opened {n} pages",
    "WebSearch": "Searched the web {n} times",
    "TodoWrite": "Updated the to-do list",
    "mcp__ccd_turn__update_plan": "Updated the to-do list",
    "LS": "Listed {n} folders",
}


def _zero_usage(duration: float | None = None) -> dict:
    return {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "steps": 0, "tool_calls": 0, "duration_s": duration}


def _read_turns(entries: list[dict], first: int = 1) -> tuple[list[dict], bool]:
    """The requests of a session, each with its answers, actions, tokens and times, numbered from `first`. True when
    the first request is not in these entries (a long session read from its middle): it is numbered first - 1."""
    turns: list[dict] = []
    by_call: dict[str, dict] = {}
    cut = False
    for entry in entries:
        at = _iso(entry.get("timestamp"))
        text = prompt_text(entry)
        if text:
            turns.append(_new_turn(first + sum(1 for t in turns if not t.get("earlier")), text, at))
            continue
        if entry.get("isSidechain") or entry.get("type") not in ("assistant", "user"):
            continue
        if not turns:
            turns.append({**_new_turn(first - 1, "(an earlier request, not shown)", at), "earlier": True})
            cut = True
        turn = turns[-1]
        turn["finished_at"] = at or turn["finished_at"]
        message = entry.get("message") or {}
        content = message.get("content")
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        if entry["type"] == "assistant":
            usage = message.get("usage")
            if isinstance(usage, dict) and message.get("id"):
                new_in = int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0)
                out = int(usage.get("output_tokens") or 0)
                before = turn["usage"].get(message["id"], (0, 0))
                turn["usage"][message["id"]] = (max(before[0], new_in), max(before[1], out))
            for block in blocks:
                if block.get("type") == "text" and str(block.get("text") or "").strip():
                    turn["answers"].append(block["text"])
                elif block.get("type") == "tool_use":
                    name = str(block.get("name") or "tool")
                    args = block.get("input") if isinstance(block.get("input"), dict) else {}
                    turn["tools"][name] = turn["tools"].get(name, 0) + 1
                    turn["tool_calls"] += 1
                    helper = name in HELPER_TOOLS
                    action = {
                        "id": str(block.get("id") or len(turn["actions"])),
                        "name": name,
                        "summary": tool_summary(name, args, entry.get("cwd")),
                        "file": next(
                            (
                                str(args[k])
                                for k in ("file_path", "notebook_path", "path")
                                if isinstance(args.get(k), str)
                            ),
                            None,
                        ),
                        "helper": str(args.get("subagent_type") or "general-purpose") if helper else None,
                        "title": str(args.get("description") or "Helper")[:160] if helper else None,
                        "prompt": str(args.get("prompt") or "") if helper else "",
                        "output": None,
                        "failed": False,
                        "started_at": at,
                        "finished_at": None,
                    }
                    turn["actions"].append(action)
                    by_call[str(block.get("id"))] = action
        else:
            for block in blocks:
                if block.get("type") != "tool_result":
                    continue
                if block.get("is_error"):
                    turn["errors"] += 1
                action = by_call.get(str(block.get("tool_use_id")))
                if action is not None:
                    action["output"] = _result_text(block.get("content"))
                    action["failed"] = bool(block.get("is_error"))
                    action["finished_at"] = at
    return turns, cut


def _action_status(actions: list[dict], live: bool) -> str:
    if any(a["output"] is None for a in actions):
        return "running" if live else "cancelled"  # no result: at work now, or the session stopped there
    return "failed" if any(a["failed"] for a in actions) else "completed"


def _action_groups(actions: list[dict]) -> list[list[dict]]:
    groups: list[list[dict]] = []
    for action in actions:
        last = groups[-1] if groups else None
        if last and action["name"] in GROUPED and last[-1]["name"] == action["name"] and not action["helper"]:
            last.append(action)
        else:
            groups.append([action])
    return groups


def session_graph(
    summary: Summary,
    entries: list[dict],
    redact,
    truncated: bool,
    project_id: str | None,
    agent_name: str = "Claude Code",
    first: int = 1,
) -> dict:
    """The session as an execution graph (the same shape as an Atelier task's map): one step per typed request,
    chained in order. Each of the newest requests leads to the chain of its actions (Claude's own work, or a helper it
    started), the one happening now marked running; older requests keep their helpers as branches. The session's
    last answer is the result. An edge is active only while its target is at work."""
    sid = summary.id
    turns, cut = _read_turns(entries, first)
    truncated = truncated or cut
    if len(turns) > MAX_TURNS:
        turns, truncated = turns[-MAX_TURNS:], True
    working = summary.status == "working"
    root_id, result_id = f"run:{sid}", f"result:{sid}"
    nodes: list[dict] = []
    edges: list[dict] = []
    agents = {AGENT_ID: {"name": agent_name, "responsibility": "Your coding agent"}}

    def edge(source: str, target: str, kind: str) -> None:
        edges.append({"id": f"{kind}:{source}->{target}", "source": source, "target": target, "kind": kind,
                      "active": False})  # fmt: skip

    def task_node(node_id: str, task_id: str, parent: str, agent: str, title: str, **fields) -> dict:
        node = {
            "id": node_id,
            "kind": "task",
            "plan_id": "session",
            "task_id": task_id,
            "parent_id": parent,
            "agent_id": agent,
            "title": redact(title[:160]),
            "reason": "",
            "depends_on": [],
            "status": "completed",
            "attempts": 1,
            "run_ids": [],
            "current_run_id": None,
            "input_summary": "",
            "output_preview": None,
            "error": None,
            "started_at": None,
            "finished_at": None,
            "usage": _zero_usage(),
            "tools_used": {},
            "pending_approvals": 0,
        }
        node.update(fields)
        nodes.append(node)
        return node

    def action_chain(request_id: str, turn: dict, live: bool) -> None:
        groups = _action_groups(turn["actions"])
        earlier = groups[:-ACTION_LIMIT] if len(groups) > ACTION_LIMIT else []
        shown = groups[-ACTION_LIMIT:]
        previous_action = None
        if earlier:
            count = sum(len(g) for g in earlier)
            tools: dict[str, int] = {}
            for action in (a for g in earlier for a in g):
                tools[action["name"]] = tools.get(action["name"], 0) + 1
            previous_action = task_node(
                f"{request_id}:a0", f"{request_id}a0", request_id, AGENT_ID, f"{count} earlier actions",
                tools_used=tools, started_at=earlier[0][0]["started_at"], finished_at=earlier[-1][-1]["finished_at"],
            )["id"]  # fmt: skip
            edge(request_id, previous_action, "delegates")
        for number, group in enumerate(shown, start=len(earlier) + 1):  # numbered within the request: ids stay
            first, last = group[0], group[-1]
            if first["helper"]:
                agent = f"helper:{first['helper']}"
                agents.setdefault(agent, {"name": f"{first['helper']} helper", "responsibility": ""})
                title = f"Helper: {first['title']}"
                details = first["prompt"]
            else:
                agent = AGENT_ID
                title = GROUPED[first["name"]].format(n=len(group)) if len(group) > 1 else first["summary"]
                details = "\n".join(a["summary"] for a in group)
            status = _action_status(group, live)
            output = next((a["output"] for a in reversed(group) if a["output"]), None)
            node = task_node(
                f"{request_id}:a{number}", f"{request_id}a{number}", request_id, agent, title,
                depends_on=[previous_action] if previous_action else [],
                status=status,
                input_summary=redact(details[:TEXT_LIMIT]),
                output_preview=redact(output[:600]) if output else None,
                error=redact(output[:600]) if status == "failed" and output else None,
                started_at=first["started_at"],
                finished_at=last["finished_at"],
                usage=_zero_usage(_seconds(first["started_at"], last["finished_at"])),
                tools_used={first["name"]: len(group)},
                category="helper" if first["helper"] else category(first["name"]),
                files=list(dict.fromkeys(a["file"] for a in group if a["file"]))[:20],
            )  # fmt: skip
            edge(previous_action or request_id, node["id"], "depends_on" if previous_action else "delegates")
            previous_action = node["id"]

    def helper_branches(request_id: str, turn: dict, live: bool) -> None:
        for number, action in enumerate((a for a in turn["actions"] if a["helper"]), start=1):
            agent = f"helper:{action['helper']}"
            agents.setdefault(agent, {"name": f"{action['helper']} helper", "responsibility": ""})
            status = _action_status([action], live)
            node = task_node(
                f"{request_id}:h{number}", f"{request_id}h{number}", request_id, agent, action["title"] or "Helper",
                status=status,
                input_summary=redact(action["prompt"][:TEXT_LIMIT]),
                output_preview=redact(action["output"][:TEXT_LIMIT]) if action["output"] else None,
                error=redact(action["output"][:600]) if status == "failed" and action["output"] else None,
                started_at=action["started_at"],
                finished_at=action["finished_at"],
                usage=_zero_usage(_seconds(action["started_at"], action["finished_at"])),
            )  # fmt: skip
            edge(request_id, node["id"], "delegates")

    totals = {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "steps": 0, "tool_calls": 0}
    previous = None
    for position, turn in enumerate(turns):
        request_id = f"task:{sid}:t{turn['index']}"
        live = working and position == len(turns) - 1
        usage = {
            "input_tokens": sum(u[0] for u in turn["usage"].values()),
            "output_tokens": sum(u[1] for u in turn["usage"].values()),
            "cost_usd": 0.0,
            "duration_s": _seconds(turn["started_at"], turn["finished_at"]),
            "steps": len(turn["usage"]),
            "tool_calls": turn["tool_calls"],
        }
        for key in totals:
            totals[key] += usage[key]
        answer = turn["answers"][-1] if turn["answers"] else None
        task_node(
            request_id, f"t{turn['index']}", root_id, AGENT_ID, turn["text"].splitlines()[0],
            depends_on=[previous] if previous else [],
            status="running" if live else "completed",
            input_summary=redact(turn["text"][:TEXT_LIMIT]),
            output_preview=redact(answer[:TEXT_LIMIT]) if answer else None,
            error=f"{turn['errors']} action(s) failed along the way" if turn["errors"] else None,
            started_at=turn["started_at"],
            finished_at=None if live else turn["finished_at"],
            usage=usage,
            tools_used=dict(turn["tools"]),
            categories=_categories(turn["actions"]),
            files_changed=list(
                dict.fromkeys(a["file"] for a in turn["actions"] if a["file"] and category(a["name"]) == "edit")
            )[:50],
        )  # fmt: skip
        edge(previous or root_id, request_id, "depends_on" if previous else "delegates")
        if position >= len(turns) - ACTION_REQUESTS:
            action_chain(request_id, turn, live)
        else:
            helper_branches(request_id, turn, live)
        previous = request_id

    final = next((t["answers"][-1] for t in reversed(turns) if t["answers"]), None)
    nodes.insert(
        0,
        {
            "id": root_id,
            "kind": "root",
            "run_id": sid,
            "agent_id": AGENT_ID,
            "team_id": None,
            "label": agent_name,
            "status": "running" if working else "completed",
            "started_at": summary.started_at,
            "finished_at": None if working else summary.updated_at,
            "usage": {**totals, "duration_s": _seconds(summary.started_at, summary.updated_at)},
            "error": None,
        },
    )
    nodes.append(
        {
            "id": result_id,
            "kind": "result",
            "status": "pending" if working else "completed",
            "output_preview": redact(final[:600]) if final else None,
        }
    )
    edge(previous or root_id, result_id, "consolidates")
    status_of = {n["id"]: n["status"] for n in nodes}
    for item in edges:
        item["active"] = status_of.get(item["target"]) == "running"
    return {
        "root_run_id": sid,
        "project_id": project_id,
        "status": "running" if working else "completed",
        "paused": False,
        "title": summary.title,
        "last_event_id": len(entries),
        "agents": agents,
        "nodes": nodes,
        "edges": edges,
        "truncated": truncated,
    }


# ------------------------------------------------------------------ each session's agent has a name of its own

AGENT_NAMES = (
    "Nova", "Orion", "Lyra", "Atlas", "Vega", "Iris", "Juno", "Echo", "Sage", "Kai", "Milo", "Zara", "Leo", "Nora",
    "Theo", "Ivy", "Felix", "Luna", "Hugo", "Mira", "Oscar", "Rio", "Sol", "Tess", "Uma", "Vera", "Wren", "Ezra",
    "Cleo", "Arlo", "Elio", "Faye", "Gaia", "Hana", "Ines", "Jade", "Kira", "Lior", "Maya", "Nico", "Opal", "Pia",
    "Quinn", "Rhea", "Sami", "Tara", "Yara", "Zeno",
)  # fmt: skip
NAME_LIMIT = 40


def agent_name(session_id: str, chosen: dict | None = None) -> str:
    """The name of a session's agent: the one the owner chose, else one picked once from the session's id."""
    name = str((chosen or {}).get(session_id) or "").strip()
    if name:
        return name
    import hashlib

    digest = int(hashlib.sha256(session_id.encode("utf-8")).hexdigest(), 16)
    return AGENT_NAMES[digest % len(AGENT_NAMES)]


def name_problem(name: str) -> str | None:
    if len(name) > NAME_LIMIT or "\n" in name or "\r" in name:
        return f"a name is one line of at most {NAME_LIMIT} characters"
    return None


def _categories(actions: list[dict]) -> dict[str, int]:
    """How many actions of each kind a request made (its work at a glance)."""
    counts: dict[str, int] = {}
    for action in actions:
        kind = "helper" if action["helper"] else category(action["name"])
        counts[kind] = counts.get(kind, 0) + 1
    return counts


@dataclass
class _Tail:
    """The newest part of a session file, parsed, and where reading stopped (the end of the last whole line)."""

    end: int
    truncated: bool
    skip_partial: bool  # the first read starts mid-file: its first, cut line is dropped
    entries: deque = field(default_factory=deque)  # (entry, size in bytes)
    size: int = 0
    dropped_prompts: int = 0  # requests that left the front of the window (numbers stay the same)

    def consume(self, data: bytes) -> None:
        last = data.rfind(b"\n")
        if last < 0:
            return  # no whole line yet: Claude Code is still writing it
        chunk, self.end = data[: last + 1], self.end + last + 1
        lines = chunk.split(b"\n")
        if self.skip_partial:
            lines, self.skip_partial = lines[1:], False
        for raw in lines:
            if not raw.strip():
                continue
            try:
                entry = json.loads(raw)
            except ValueError:
                continue
            if isinstance(entry, dict):
                self.entries.append((entry, len(raw) + 1))
                self.size += len(raw) + 1
        while self.size > PAGE_TAIL_BYTES and len(self.entries) > 1:  # the newest line stays, however large
            entry, gone = self.entries.popleft()
            self.size -= gone
            self.truncated = True
            if prompt_text(entry):
                self.dropped_prompts += 1


# ------------------------------------------------------------------ the to-do list and the changes

PLAN_TOOLS = {"TodoWrite", "mcp__ccd_turn__update_plan"}
PLAN_STATES = {"pending": "pending", "in_progress": "in_progress", "completed": "completed", "done": "completed"}


def current_plan(entries: list[dict], redact) -> dict | None:
    """The session's to-do list as it stands now: replays every list the agent wrote (TodoWrite, the Claude app's
    update_plan) and every "next step" / "done" it marked since. None when the session never made one."""
    items: list[dict] | None = None
    updated = None
    for entry in entries:
        if entry.get("isSidechain") or entry.get("type") != "assistant":
            continue
        content = _message(entry).get("content")
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict) or block.get("type") != "tool_use" or block.get("name") not in PLAN_TOOLS:
                continue
            args = block.get("input") if isinstance(block.get("input"), dict) else {}
            listed = args.get("todos") if block["name"] == "TodoWrite" else args.get("items")
            if isinstance(listed, list):
                items = [
                    {
                        "content": str(i.get("content") or i.get("activeForm") or "").strip(),
                        "status": PLAN_STATES.get(str(i.get("status")), "pending"),
                    }
                    for i in listed
                    if isinstance(i, dict)
                ]
            elif items is not None:
                if args.get("advance"):
                    _advance(items)
                for number in args.get("done") if isinstance(args.get("done"), list) else []:
                    if isinstance(number, int) and 0 < number <= len(items):
                        items[number - 1]["status"] = "completed"
                start = args.get("start")
                if isinstance(start, int) and 0 < start <= len(items):
                    items[start - 1]["status"] = "in_progress"
            else:
                continue
            updated = _iso(entry.get("timestamp")) or updated
    if not items:
        return None
    return {
        "items": [{"content": redact(i["content"][:300]), "status": i["status"]} for i in items[:50]],
        "updated_at": updated,
    }


def _advance(items: list[dict]) -> None:
    """The step at work is done and the next one to do starts."""
    for item in items:
        if item["status"] == "in_progress":
            item["status"] = "completed"
    following = next((i for i in items if i["status"] == "pending"), None)
    if following is not None:
        following["status"] = "in_progress"


DIFF_LIMIT = 30_000  # characters of each side of one change sent to the page
CHANGES_BUDGET = 3_000_000  # characters of diffs in one answer; older changes keep their counts only
CHANGE_FILES = 300


def edit_hunks(name: str, args: dict) -> tuple[str, list[dict]] | None:
    """What an edit tool call changes: its kind and its (old text, new text) pairs. None for any other tool."""
    if name == "Edit":
        return "edit", [{"old": str(args.get("old_string") or ""), "new": str(args.get("new_string") or ""),
                         "all": bool(args.get("replace_all"))}]  # fmt: skip
    if name == "MultiEdit" and isinstance(args.get("edits"), list):
        return "edit", [
            {
                "old": str(e.get("old_string") or ""),
                "new": str(e.get("new_string") or ""),
                "all": bool(e.get("replace_all")),
            }
            for e in args["edits"]
            if isinstance(e, dict)
        ]
    if name == "Write":
        return "write", [{"old": "", "new": str(args.get("content") or ""), "all": False}]
    if name == "NotebookEdit":
        old = "" if args.get("edit_mode") == "insert" else None
        return "notebook", [{"old": old or "", "new": str(args.get("new_source") or ""), "all": False}]
    return None


def line_changes(old: str, new: str) -> tuple[int, int]:
    """Lines added and removed when `old` becomes `new`, as a diff counts them."""
    a, b = old.splitlines(), new.splitlines()
    if len(a) + len(b) > 4000:  # too long to compare quickly: every line counts as changed
        return len(b), len(a)
    added = removed = 0
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag in ("replace", "delete"):
            removed += i2 - i1
        if tag in ("replace", "insert"):
            added += j2 - j1
    return added, removed


def _hunk_counts(hunks: list[dict]) -> tuple[int, int]:
    pairs = [line_changes(h["old"], h["new"]) for h in hunks]
    return sum(a for a, _ in pairs), sum(r for _, r in pairs)


def _cut(text: str) -> tuple[str, bool]:
    return (text, False) if len(text) <= DIFF_LIMIT else (text[:DIFF_LIMIT], True)


def session_changes(entries: list[dict], redact, truncated: bool) -> dict:
    """Every change the session made to files, grouped by file in the order first changed: each edit with the
    request it was made for, its time, its (old, new) text pairs, the lines it added and removed, and whether the
    tool refused it (a failed edit changed nothing and is not counted). Edits made by the session's helpers count
    too. The newest changes keep their text; past CHANGES_BUDGET characters, older ones keep their counts only."""
    files: dict[str, dict] = {}
    waiting: dict[str, dict] = {}
    request = None
    for entry in entries:
        at = _iso(entry.get("timestamp"))
        text = prompt_text(entry)
        if text:
            request = {"text": redact(text.strip()[:200]), "at": at}
            continue
        content = _message(entry).get("content")
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        if entry.get("type") == "assistant":
            for block in blocks:
                if block.get("type") != "tool_use":
                    continue
                name = str(block.get("name") or "")
                args = block.get("input") if isinstance(block.get("input"), dict) else {}
                found = edit_hunks(name, args)
                path = args.get("file_path") or args.get("notebook_path")
                if found is None or not isinstance(path, str) or not path:
                    continue
                kind, hunks = found
                added, removed = _hunk_counts(hunks)
                shown, cut = [], False
                for hunk in hunks:
                    old, old_cut = _cut(hunk["old"])
                    new, new_cut = _cut(hunk["new"])
                    cut = cut or old_cut or new_cut
                    shown.append({"old": redact(old), "new": redact(new), "all": hunk["all"]})
                edit = {
                    "id": str(block.get("id") or ""),
                    "tool": name,
                    "kind": kind,
                    "at": at,
                    "request": request,
                    "helper": bool(entry.get("isSidechain")),
                    "hunks": shown,
                    "added": added,
                    "removed": removed,
                    "status": "running",
                    "created": False,
                    "truncated": cut,
                    "omitted": False,
                }
                record = files.get(path)
                if record is None:
                    record = files[path] = {"path": redact(path), "edits": []}
                record["edits"].append(edit)
                if edit["id"]:
                    waiting[edit["id"]] = edit
        elif entry.get("type") == "user":
            for block in blocks:
                if block.get("type") == "tool_result":
                    edit = waiting.pop(str(block.get("tool_use_id")), None)
                    if edit is not None:
                        edit["status"] = "failed" if block.get("is_error") else "done"
                        # Claude Code answers a Write that made a new file with "File created successfully ..."
                        said = _result_text(block.get("content")).lstrip()
                        edit["created"] = edit["kind"] == "write" and said.startswith("File created")
    records = list(files.values())[-CHANGE_FILES:]
    budget = CHANGES_BUDGET
    for edit in sorted((e for r in records for e in r["edits"]), key=lambda e: e["at"] or "", reverse=True):
        size = sum(len(h["old"]) + len(h["new"]) for h in edit["hunks"])
        if size > budget:  # from here on, every older change keeps its counts only
            edit["hunks"], edit["omitted"], budget = [], True, -1
        else:
            budget -= size
    for record in records:
        counted = [e for e in record["edits"] if e["status"] != "failed"]
        record["added"] = sum(e["added"] for e in counted)
        record["removed"] = sum(e["removed"] for e in counted)
        record["created"] = any(e["created"] for e in record["edits"])
        record["last_at"] = record["edits"][-1]["at"]
    return {
        "files": records,
        "added": sum(r["added"] for r in records),
        "removed": sum(r["removed"] for r in records),
        "edits": sum(len(r["edits"]) for r in records),
        "truncated": truncated or len(files) > CHANGE_FILES,
    }
