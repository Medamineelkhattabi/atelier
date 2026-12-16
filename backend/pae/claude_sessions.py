"""The owner's own Claude Code sessions (the Claude desktop app, `claude` in a terminal), shown read-only in Atelier.

Claude Code saves each session as a JSON-lines file: ~/.claude/projects/<folder>/<session id>.jsonl. Atelier only
reads these files: it never changes them and never controls the sessions. The format belongs to Claude Code and has
no public contract, so every field is read defensively and anything unknown is skipped.

Session files can reach hundreds of megabytes, so a list reads only the start and the end of each file (cached by
size and modification time), and a session's page reads at most its newest TAIL_BYTES.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

SESSION_ID = re.compile(r"^[0-9a-fA-F-]{8,64}$")
HEAD_BYTES = 128 * 1024
TAIL_BYTES = 512 * 1024
PAGE_TAIL_BYTES = 8 * 1024 * 1024  # a session page shows the newest part of a long session
MAX_ITEMS = 400
WORKING_S = 120  # activity in the last two minutes: the session is working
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
    content = (entry.get("message") or {}).get("content")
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


def _iso(value) -> str | None:
    return value if isinstance(value, str) and value else None


class ClaudeSessions:
    def __init__(self, folder: Path | None = None, redact=lambda text: text) -> None:
        self.folder = folder or default_folder()
        self.redact = redact
        self._cache: dict[str, tuple[tuple[int, int], Summary]] = {}

    @property
    def available(self) -> bool:
        return self.folder.is_dir()

    def files(self) -> list[Path]:
        if not self.available:
            return []
        return [p for p in self.folder.glob("*/*.jsonl") if SESSION_ID.match(p.stem)]

    def summary(self, path: Path) -> Summary | None:
        try:
            stat = path.stat()
        except OSError:
            return None
        key = (stat.st_size, stat.st_mtime_ns)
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
            title=self.redact(title[:160]),
            folder=found["cwd"],
            started_at=found["started_at"],
            updated_at=updated,
            status="idle",
            source=SOURCES.get(found["entrypoint"] or "", "other"),
            first_prompt=self.redact(first[:600]) if first else None,
            last_prompt=self.redact(found["last_prompt"][:600]) if found["last_prompt"] else None,
            model=found["model"],
            lines_added=found["lines_added"],
            lines_removed=found["lines_removed"],
            path=str(path),
        )
        self._cache[str(path)] = (key, summary)
        return self._with_status(summary, stat.st_mtime)

    @staticmethod
    def _with_status(summary: Summary, mtime: float) -> Summary:
        working = datetime.now(UTC).timestamp() - mtime < WORKING_S
        return Summary(**{**asdict(summary), "status": "working" if working else "idle"})

    def find(self, session_id: str) -> Path | None:
        if not SESSION_ID.match(session_id or "") or not self.available:
            return None
        return next(iter(self.folder.glob(f"*/{session_id}.jsonl")), None)

    def detail(self, session_id: str) -> dict | None:
        path = self.find(session_id)
        summary = self.summary(path) if path else None
        if summary is None:
            return None
        size = path.stat().st_size
        truncated = size > PAGE_TAIL_BYTES
        entries = _lines(_read(path, size - PAGE_TAIL_BYTES if truncated else 0, PAGE_TAIL_BYTES), truncated)
        items, files = timeline(entries, self.redact)
        if len(items) > MAX_ITEMS:
            items, truncated = items[-MAX_ITEMS:], True
        return {"session": summary, "items": items, "truncated": truncated, "files_changed": files}


def _scan(head: list[dict], tail: list[dict]) -> dict:
    found: dict = {
        "seen": False,
        "cwd": None,
        "entrypoint": None,
        "started_at": None,
        "updated_at": None,
        "first_prompt": None,
        "last_prompt": None,
        "title": None,
        "model": None,
        "lines_added": None,
        "lines_removed": None,
    }
    for entry in head:
        if entry.get("type") in ("user", "assistant"):
            found["seen"] = True
            found["cwd"] = found["cwd"] or entry.get("cwd")
            found["entrypoint"] = found["entrypoint"] or entry.get("entrypoint")
            found["started_at"] = found["started_at"] or _iso(entry.get("timestamp"))
        if found["first_prompt"] is None:
            found["first_prompt"] = prompt_text(entry)
    for entry in tail:
        kind = entry.get("type")
        if kind in ("user", "assistant"):
            found["seen"] = True
            found["cwd"] = entry.get("cwd") or found["cwd"]
            found["updated_at"] = _iso(entry.get("timestamp")) or found["updated_at"]
            found["entrypoint"] = found["entrypoint"] or entry.get("entrypoint")
        if kind == "custom-title" and isinstance(entry.get("customTitle"), str):
            found["title"] = entry["customTitle"].strip() or found["title"]
        elif kind == "last-prompt" and isinstance(entry.get("lastPrompt"), str):
            found["last_prompt"] = entry["lastPrompt"].strip() or found["last_prompt"]
        elif kind == "assistant":
            model = (entry.get("message") or {}).get("model")
            if isinstance(model, str) and not model.startswith("<"):
                found["model"] = model
        elif kind == "cost-state":
            for key, name in (("lines_added", "totalLinesAdded"), ("lines_removed", "totalLinesRemoved")):
                if isinstance(entry.get(name), int):
                    found[key] = entry[name]
        text = prompt_text(entry)
        if text:
            found["last_prompt"] = text
    return found


def tool_summary(name: str, args: dict) -> str:
    path = args.get("file_path") or args.get("notebook_path") or args.get("path")
    if name in EDIT_TOOLS | {"Read"} and isinstance(path, str):
        return f"{name} {path}"
    if name == "Bash" and isinstance(args.get("command"), str):
        return f"Ran {args['command'].splitlines()[0][:160]}"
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


def _short(value, limit: int):
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + f"… [{len(value) - limit} more characters]"
    if isinstance(value, dict):
        return {k: _short(v, limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_short(v, limit) for v in value[:50]]
    return value


def timeline(entries: list[dict], redact) -> tuple[list[dict], list[str]]:
    """Prompts, replies and tool calls (with their results), oldest first, and the files the session changed."""
    items: list[dict] = []
    tools: dict[str, dict] = {}
    files: list[str] = []
    for entry in entries:
        at = _iso(entry.get("timestamp"))
        text = prompt_text(entry)
        if text:
            items.append({"kind": "prompt", "text": redact(text[:TEXT_LIMIT]), "at": at})
            continue
        if entry.get("isSidechain"):
            continue
        content = (entry.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        if entry.get("type") == "assistant":
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and str(block.get("text") or "").strip():
                    items.append({"kind": "reply", "text": redact(block["text"][:TEXT_LIMIT]), "at": at})
                elif block.get("type") == "tool_use":
                    name = str(block.get("name") or "tool")
                    args = block.get("input") if isinstance(block.get("input"), dict) else {}
                    path = args.get("file_path") or args.get("notebook_path")
                    if name in EDIT_TOOLS and isinstance(path, str) and path not in files:
                        files.append(path)
                    item = {
                        "kind": "tool",
                        "id": str(block.get("id") or len(items)),
                        "name": name,
                        "summary": redact(tool_summary(name, args)),
                        "input": json.loads(redact(json.dumps(_short(args, OUTPUT_LIMIT), default=str))),
                        "output": None,
                        "is_error": False,
                        "at": at,
                    }
                    tools[item["id"]] = item
                    items.append(item)
        elif entry.get("type") == "user":
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    item = tools.get(str(block.get("tool_use_id")))
                    if item is not None:
                        item["output"] = redact(_short(_result_text(block.get("content")), OUTPUT_LIMIT))
                        item["is_error"] = bool(block.get("is_error"))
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
