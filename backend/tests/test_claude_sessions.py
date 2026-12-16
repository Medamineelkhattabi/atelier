"""The owner's own Claude Code sessions, read-only (pae.claude_sessions), on made-up session files."""

from __future__ import annotations

import dataclasses
import json
import os
import time
from pathlib import Path

import httpx
import pytest

from pae import claude_sessions as cs
from pae.app import create_app
from pae.platform import Platform

from conftest import TEST_SETUP_TOKEN

pytestmark = pytest.mark.anyio

SID = "0f6e2a4b-1111-4222-8333-944455556666"


def entry(kind: str, content, **extra) -> dict:
    return {
        "type": kind,
        "sessionId": SID,
        "cwd": extra.pop("cwd", "C:/work/shop"),
        "entrypoint": extra.pop("entrypoint", "claude-desktop"),
        "timestamp": extra.pop("at", "2026-12-16T10:00:00.000Z"),
        "message": {"role": "user" if kind == "user" else "assistant", "content": content, **extra.pop("message", {})},
        **extra,
    }


def session_lines() -> list[dict]:
    return [
        {"type": "queue-operation", "operation": "enqueue", "sessionId": SID},
        entry("user", "Fix the login page", origin={"kind": "human"}),
        entry(
            "assistant",
            [
                {"type": "thinking", "thinking": "private reasoning"},
                {"type": "text", "text": "I'll look at **login.py** first."},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "app/login.py"}},
            ],
            message={"model": "claude-opus-5-5"},
        ),
        entry("user", [{"type": "tool_result", "tool_use_id": "t1", "content": "def login(): ..."}]),
        entry(
            "assistant",
            [
                {
                    "type": "tool_use",
                    "id": "t2",
                    "name": "Edit",
                    "input": {"file_path": "app/login.py", "old_string": "a"},
                },
                {"type": "tool_use", "id": "t3", "name": "Bash", "input": {"command": "pytest -q\necho done"}},
            ],
        ),
        entry("user", [{"type": "tool_result", "tool_use_id": "t2", "content": "ok"}]),
        entry(
            "user",
            [
                {
                    "type": "tool_result",
                    "tool_use_id": "t3",
                    "content": "1 failed, token sk-secret-value",
                    "is_error": True,
                }
            ],
        ),
        entry("user", "<task-notification>done</task-notification>", origin={"kind": "task-notification"}),
        entry("user", "Caveat: injected", isMeta=True),
        entry("assistant", [{"type": "text", "text": "helper says hi"}], isSidechain=True),
        entry("user", "Now run the full suite", origin={"kind": "human"}, at="2026-12-16T10:05:00.000Z"),
        entry("assistant", [{"type": "text", "text": "All green."}], at="2026-12-16T10:06:00.000Z"),
        {"type": "custom-title", "customTitle": "Login fix", "sessionId": SID},
        {"type": "last-prompt", "lastPrompt": "Now run the full suite", "sessionId": SID},
        {"type": "cost-state", "totalLinesAdded": 12, "totalLinesRemoved": 3, "sessionId": SID},
    ]


def write_session(folder: Path, lines: list[dict], session_id: str = SID, slug: str = "C--work-shop") -> Path:
    path = folder / slug / f"{session_id}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")
    return path


def test_a_session_is_summarised_from_its_file(tmp_path):
    path = write_session(tmp_path, session_lines())
    sessions = cs.ClaudeSessions(tmp_path)
    summary = sessions.summary(path)
    assert summary.title == "Login fix" and summary.folder == "C:/work/shop" and summary.source == "desktop"
    assert summary.first_prompt == "Fix the login page" and summary.last_prompt == "Now run the full suite"
    assert summary.model == "claude-opus-5-5" and (summary.lines_added, summary.lines_removed) == (12, 3)
    assert summary.started_at == "2026-12-16T10:00:00.000Z" and summary.updated_at == "2026-12-16T10:06:00.000Z"
    assert summary.status == "working"  # just written
    old = time.time() - 3600
    os.utime(path, (old, old))
    assert sessions.summary(path).status == "idle"


def test_a_long_session_is_read_by_its_start_and_its_end(tmp_path, monkeypatch):
    monkeypatch.setattr(cs, "HEAD_BYTES", 2048)
    monkeypatch.setattr(cs, "TAIL_BYTES", 2048)
    filler = [entry("assistant", [{"type": "text", "text": "x" * 500}]) for _ in range(40)]
    lines = session_lines()
    path = write_session(tmp_path, lines[:3] + filler + lines[3:])
    summary = cs.ClaudeSessions(tmp_path).summary(path)
    assert summary.first_prompt == "Fix the login page" and summary.title == "Login fix"
    assert summary.last_prompt == "Now run the full suite" and summary.lines_added == 12


def test_a_sessions_page_shows_prompts_replies_and_actions(tmp_path):
    write_session(tmp_path, session_lines())
    sessions = cs.ClaudeSessions(tmp_path, redact=lambda text: text.replace("sk-secret-value", "[REDACTED]"))
    detail = sessions.detail(SID)
    kinds = [(i["kind"], i.get("text") or i.get("summary")) for i in detail["items"]]
    assert kinds == [
        ("prompt", "Fix the login page"),
        ("reply", "I'll look at **login.py** first."),
        ("tool", "Read app/login.py"),
        ("tool", "Edit app/login.py"),
        ("tool", "Ran pytest -q"),
        ("prompt", "Now run the full suite"),
        ("reply", "All green."),
    ]  # no thinking, no notices, no injected text, no helper's side conversation
    bash = detail["items"][4]
    assert (
        bash["is_error"] is True
        and "[REDACTED]" in bash["output"]
        and "sk-secret-value" not in json.dumps(detail, default=str)
    )
    assert detail["items"][2]["output"] == "def login(): ..."
    assert detail["files_changed"] == ["app/login.py"] and detail["truncated"] is False


def test_what_is_not_a_typed_prompt():
    assert cs.prompt_text(entry("user", "hello", origin={"kind": "human"})) == "hello"
    assert cs.prompt_text(entry("user", "hello")) == "hello"  # older files have no origin
    assert cs.prompt_text(entry("user", "<command-name>/clear</command-name>")) is None
    assert cs.prompt_text(entry("user", "done", origin={"kind": "task-notification"})) is None
    assert cs.prompt_text(entry("user", "x", turnOrigin="host_synthetic")) is None
    assert cs.prompt_text(entry("user", [{"type": "tool_result", "tool_use_id": "a", "content": "x"}])) is None
    assert (
        cs.prompt_text(entry("user", [{"type": "text", "text": "with an image"}, {"type": "image"}])) == "with an image"
    )


def test_only_session_files_are_read(tmp_path):
    write_session(tmp_path, session_lines())
    (tmp_path / "C--work-shop" / "notes.jsonl").write_text("{}\n")  # not a session id
    write_session(tmp_path, [{"type": "summary", "summary": "x"}], session_id="1" * 36)  # no conversation
    sessions = cs.ClaudeSessions(tmp_path)
    assert [p.stem for p in sessions.files()] == [SID, "1" * 36]
    assert sessions.summary(sessions.find("1" * 36)) is None
    assert sessions.find("../etc/passwd") is None and sessions.detail("nope!") is None
    assert cs.ClaudeSessions(tmp_path / "missing").available is False


async def test_the_sessions_route_files_them_under_atelier_projects(config, tmp_path):
    sessions_dir = tmp_path / "claude-projects"
    shop = config.workspace_roots[0] / "shop"
    (shop / "app").mkdir(parents=True)
    write_session(
        sessions_dir, [{**line, "cwd": str(shop / "app")} if "cwd" in line else line for line in session_lines()]
    )
    other = "2" * 8 + "-2222-4222-8222-" + "2" * 12
    write_session(sessions_dir, [entry("user", "Plan the trip", origin={"kind": "human"}, cwd="D:/elsewhere")], other)
    old = time.time() - 3600
    os.utime(sessions_dir / "C--work-shop" / f"{other}.jsonl", (old, old))

    plat = Platform(dataclasses.replace(config, claude_sessions_dir=sessions_dir))
    plat.projects.create(name="Shop", actor="owner", workspace=str(shop))
    await plat.start()
    try:
        app = create_app(plat.config, platform=plat)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            assert (await client.get("/api/claude-sessions")).status_code == 401
            await client.post(
                "/api/auth/setup",
                json={"username": "owner", "password": "a-long-password", "setup_token": TEST_SETUP_TOKEN},
            )
            listed = (await client.get("/api/claude-sessions")).json()
            assert listed["available"] is True and listed["total"] == 2 and listed["working"] == 1
            first = listed["items"][0]
            assert first["id"] == SID and first["project_id"] == "shop" and first["project_name"] == "Shop"
            assert "path" not in first and listed["items"][1]["project_id"] is None
            only_shop = (await client.get("/api/claude-sessions", params={"project_id": "shop"})).json()
            assert [i["id"] for i in only_shop["items"]] == [SID]
            found = (await client.get("/api/claude-sessions", params={"q": "trip"})).json()
            assert [i["id"] for i in found["items"]] == [other]
            detail = (await client.get(f"/api/claude-sessions/{SID}")).json()
            assert detail["session"]["project_name"] == "Shop" and detail["items"][0]["kind"] == "prompt"
            assert (await client.get("/api/claude-sessions/ffffffff-0000")).status_code == 404
    finally:
        await plat.stop()
