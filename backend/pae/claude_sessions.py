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
import threading
from collections import deque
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
        self._tails: dict[str, _Tail] = {}
        self._results: dict[tuple, dict] = {}
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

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
            activity=_redact_activity(found["activity"], self.redact),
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

    def _newest(self, session_id: str) -> tuple[Summary, list[dict], bool, int] | None:
        """The session's summary and its newest entries (up to PAGE_TAIL_BYTES), and how far the file was read.

        Session files only grow: after the first read, only the bytes Claude Code appended since are read and parsed,
        so following a live session costs a few lines per change, not the whole newest part again."""
        path = self.find(session_id)
        summary = self.summary(path) if path else None
        if summary is None:
            return None
        with self._guard:
            lock = self._locks.setdefault(str(path), threading.Lock())
        with lock:
            size = path.stat().st_size
            tail = self._tails.get(str(path))
            if tail is None or size < tail.end:  # first look, or the file was rewritten
                start = max(0, size - PAGE_TAIL_BYTES)
                tail = _Tail(end=start, truncated=start > 0, skip_partial=start > 0)
                if len(self._tails) >= 8:  # the few sessions being looked at
                    self._tails.pop(next(iter(self._tails)))
                self._tails[str(path)] = tail
            if size > tail.end:
                tail.consume(_read(path, tail.end, size - tail.end))
            return summary, [entry for entry, _ in tail.entries], tail.truncated, tail.end

    def _cached(self, key: tuple, build) -> dict:
        """One build per change of the file, shared by every page and refresh that asks for it."""
        result = self._results.get(key)
        if result is None:
            result = build()
            if len(self._results) >= 32:
                self._results.pop(next(iter(self._results)))
            self._results[key] = result
        return result

    def detail(self, session_id: str) -> dict | None:
        found = self._newest(session_id)
        if found is None:
            return None
        summary, entries, truncated, end = found

        def build() -> dict:
            items, files = timeline(entries, self.redact)
            cut = truncated
            if len(items) > MAX_ITEMS:
                items, cut = items[-MAX_ITEMS:], True
            return {"items": items, "truncated": cut, "files_changed": files}

        return {"session": summary, **self._cached(("detail", session_id, end), build)}

    def graph(self, session_id: str, project_id: str | None = None, agent_name: str = "Claude Code") -> dict | None:
        found = self._newest(session_id)
        if found is None:
            return None
        summary, entries, truncated, end = found
        key = ("graph", session_id, end, summary.status, project_id, agent_name)
        return self._cached(
            key, lambda: session_graph(summary, entries, self.redact, truncated, project_id, agent_name)
        )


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
        "activity": None,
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
    found["activity"] = current_activity(tail)
    return found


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
        content = (entry.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            kind = block.get("type")
            if entry.get("type") == "assistant" and kind == "tool_use":
                args = block.get("input") if isinstance(block.get("input"), dict) else {}
                pending[str(block.get("id"))] = (tool_summary(str(block.get("name") or "tool"), args), at)
            elif entry.get("type") == "assistant" and kind == "text" and str(block.get("text") or "").strip():
                last = ("answered", block["text"].strip().splitlines()[0][:200], at)
            elif entry.get("type") == "user" and kind == "tool_result":
                pending.pop(str(block.get("tool_use_id")), None)
                last = ("thinking", "Thinking", at)
    if pending:
        text, since = list(pending.values())[-1]
        return {"state": "tool", "text": text, "since": since}
    return {"state": last[0], "text": last[1], "since": last[2]} if last else None


def _redact_activity(activity: dict | None, redact) -> dict | None:
    return {**activity, "text": redact(activity["text"])} if activity else None


def tool_summary(name: str, args: dict) -> str:
    if name.startswith("mcp__"):  # a connected tool: mcp__<server>__<tool>
        parts = name.split("__")
        tool = parts[-1].replace("_", " ")
        server = parts[1].replace("_", " ") if len(parts) > 2 else ""
        return f"Used {tool} ({server})" if server else f"Used {tool}"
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


def _new_turn(index: int, text: str, at: str | None) -> dict:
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
    "Task": "helper", "Agent": "helper",
}  # fmt: skip


def category(name: str) -> str:
    """read, edit, run, search, web, plan, helper, tool (a connected tool) or other."""
    if name.startswith("mcp__"):
        return "tool"
    return CATEGORIES.get(name, "other")


GROUPED = {  # consecutive actions of these kinds make one node
    "Read": "Read {n} files",
    "Grep": "Searched {n} times",
    "Glob": "Listed files {n} times",
    "WebFetch": "Opened {n} pages",
    "WebSearch": "Searched the web {n} times",
    "TodoWrite": "Updated the to-do list",
    "LS": "Listed {n} folders",
}


def _zero_usage(duration: float | None = None) -> dict:
    return {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0, "steps": 0, "tool_calls": 0, "duration_s": duration}


def _read_turns(entries: list[dict]) -> tuple[list[dict], bool]:
    """The requests of a session, each with its answers, actions, tokens and times. True when the first request
    is not in these entries (a long session read from its middle)."""
    turns: list[dict] = []
    by_call: dict[str, dict] = {}
    cut = False
    for entry in entries:
        at = _iso(entry.get("timestamp"))
        text = prompt_text(entry)
        if text:
            turns.append(_new_turn(len(turns) + 1, text, at))
            continue
        if entry.get("isSidechain") or entry.get("type") not in ("assistant", "user"):
            continue
        if not turns:
            turns.append(_new_turn(1, "(an earlier request, not shown)", at))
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
                        "name": name,
                        "summary": tool_summary(name, args),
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
) -> dict:
    """The session as an execution graph (the same shape as an Atelier task's map): one step per typed request,
    chained in order. Each of the newest requests leads to the chain of its actions (Claude's own work, or a helper it
    started), the one happening now marked running; older requests keep their helpers as branches. The session's
    last answer is the result. An edge is active only while its target is at work."""
    sid = summary.id
    turns, cut = _read_turns(entries)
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
        for number, group in enumerate(shown, start=1):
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
        while self.size > PAGE_TAIL_BYTES and self.entries:
            _, gone = self.entries.popleft()
            self.size -= gone
            self.truncated = True
