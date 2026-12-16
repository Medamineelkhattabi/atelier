"""Messages sent from Atelier into the owner's own Claude Code sessions (pae.claude_session_send), with a fake Claude
SDK: no model, no subscription use."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import time
from pathlib import Path

import claude_agent_sdk as sdk
import httpx
import pytest

from pae import claude_session_send as send
from pae.app import create_app
from pae.claude_sessions import AGENT_NAMES, ClaudeSessions
from pae.platform import Platform

from conftest import TEST_SETUP_TOKEN

pytestmark = pytest.mark.anyio

SID = "5a5a5a5a-1111-4222-8333-944455556666"


class FakeClient:
    """Stands in for ClaudeSDKClient: records what Atelier asked for and plays `script`."""

    script: list = []
    seen: list = []
    gate: asyncio.Event | None = None

    def __init__(self, options):
        self.options = options
        FakeClient.seen.append(self)
        self.prompts: list[str] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def query(self, prompt: str) -> None:
        self.prompts.append(prompt)

    async def interrupt(self) -> None:
        self.interrupted = True

    async def receive_response(self):
        if FakeClient.gate is not None:
            await FakeClient.gate.wait()
        for message in FakeClient.script:
            yield message


def result(**kwargs) -> sdk.ResultMessage:
    base = dict(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id=SID)
    base.update(kwargs)
    return sdk.ResultMessage(**base)


def init(source: str = "none") -> sdk.SystemMessage:
    return sdk.SystemMessage(subtype="init", data={"apiKeySource": source, "session_id": SID})


@pytest.fixture
def fake_sdk(monkeypatch):
    FakeClient.script, FakeClient.seen, FakeClient.gate = [init(), result()], [], None
    monkeypatch.setattr(sdk, "ClaudeSDKClient", FakeClient)
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    return FakeClient


def make_session(root: Path, folder: Path, mode: str = "auto", idle: bool = True) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    lines = [
        {"type": "user", "sessionId": SID, "cwd": str(folder), "entrypoint": "claude-desktop",
         "timestamp": "2026-12-16T10:00:00.000Z", "permissionMode": mode, "origin": {"kind": "human"},
         "message": {"role": "user", "content": "Fix the login page"}},
        {"type": "assistant", "sessionId": SID, "cwd": str(folder), "timestamp": "2026-12-16T10:01:00.000Z",
         "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}]}},
    ]  # fmt: skip
    path = root / "C--work" / f"{SID}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")
    if idle:
        old = time.time() - 3600
        os.utime(path, (old, old))
    return path


async def finished(messages: send.SessionMessages, job: dict, timeout: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout
    while job["status"] == "running" and time.monotonic() < deadline:
        await asyncio.sleep(0.01)
    return job


async def test_a_message_runs_in_the_same_session_as_if_typed_there(tmp_path, fake_sdk):
    make_session(tmp_path / "sessions", tmp_path / "shop")
    messages = send.SessionMessages(ClaudeSessions(tmp_path / "sessions"), cli_finder=lambda: "C:/claude/claude.exe")
    job = messages.send(SID, "  Now add a test  ")
    assert job["status"] == "running" and job["mode"] == "auto" and job["text"] == "Now add a test"
    await finished(messages, job)
    assert job["status"] == "done", job
    client = fake_sdk.seen[0]
    options = client.options
    assert client.prompts == ["Now add a test"]
    assert options.resume == SID and options.fork_session is False and options.cwd == str(tmp_path / "shop")
    assert options.permission_mode == "auto" and options.cli_path == "C:/claude/claude.exe"
    assert options.setting_sources == ["user", "project", "local"]
    assert options.system_prompt == {"type": "preset", "preset": "claude_code"}
    assert "CLAUDE_CONFIG_DIR" not in (options.env or {})  # the owner's own ~/.claude, not Atelier's home
    # Anything Claude Code would ask the owner about is refused: nobody can answer from Atelier.
    refused = await options.can_use_tool("Bash", {"command": "git push"}, None)
    assert isinstance(refused, sdk.PermissionResultDeny) and "nobody can approve" in refused.message
    assert messages.state(SID)["items"][-1]["status"] == "done"


async def test_one_message_at_a_time_and_never_while_the_session_works(tmp_path, fake_sdk):
    path = make_session(tmp_path / "sessions", tmp_path / "shop")
    messages = send.SessionMessages(ClaudeSessions(tmp_path / "sessions"), cli_finder=lambda: "claude")
    fake_sdk.gate = asyncio.Event()
    job = messages.send(SID, "first")
    state = messages.state(SID)
    assert state["can_send"] is False and "still running" in state["reason"]
    with pytest.raises(send.SendRefused, match="still running"):
        messages.send(SID, "second")
    fake_sdk.gate.set()
    await finished(messages, job)
    assert messages.state(SID)["can_send"] is True
    os.utime(path, None)  # the session is at work in Claude Code right now
    state = messages.state(SID)
    assert state["can_send"] is False and "working right now" in state["reason"]
    with pytest.raises(send.SendRefused):
        messages.send(SID, "third")
    with pytest.raises(send.SendRefused, match="Write a message"):
        messages.send(SID, "   ")
    with pytest.raises(KeyError):
        messages.send("ffffffff-0000-0000", "hello")


async def test_a_signed_out_claude_code_says_so(tmp_path, fake_sdk):
    make_session(tmp_path / "sessions", tmp_path / "shop")
    fake_sdk.script = [result(is_error=True, subtype="error", result="Not logged in · Please run /login")]
    messages = send.SessionMessages(ClaudeSessions(tmp_path / "sessions"), cli_finder=lambda: "claude")
    job = await finished(messages, messages.send(SID, "hello"))
    assert job["status"] == "failed" and job["code"] == "not_signed_in" and "Not logged in" in job["error"]


async def test_an_api_key_or_paid_usage_stops_the_message(tmp_path, fake_sdk):
    make_session(tmp_path / "sessions", tmp_path / "shop")
    messages = send.SessionMessages(ClaudeSessions(tmp_path / "sessions"), cli_finder=lambda: "claude")
    fake_sdk.script = [init("ANTHROPIC_API_KEY"), result()]
    job = await finished(messages, messages.send(SID, "hello"))
    assert job["status"] == "failed" and job["code"] == "policy_violation"
    overage = sdk.RateLimitEvent(
        rate_limit_info=sdk.RateLimitInfo(status="allowed", rate_limit_type="overage"), uuid="u", session_id=SID
    )
    fake_sdk.script = [init(), overage, result()]
    job = await finished(messages, messages.send(SID, "again"))
    assert job["status"] == "failed" and job["code"] == "usage_limit" and fake_sdk.seen[-1].interrupted


def test_the_owners_own_claude_code_is_the_newest_the_app_installed(tmp_path, monkeypatch):
    for version in ("2.1.99", "2.1.347", "2.1.321"):
        exe = tmp_path / "Claude-Data" / "claude_x" / "claude-code" / version / "abc" / "claude.exe"
        exe.parent.mkdir(parents=True)
        exe.write_text("")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert Path(send.find_owner_cli()).parent.parent.name == "2.1.347"


async def test_the_routes_and_the_agents_name(config, tmp_path, fake_sdk):
    sessions_dir = tmp_path / "sessions"
    make_session(sessions_dir, tmp_path / "shop", mode="bypassPermissions")
    plat = Platform(dataclasses.replace(config, claude_sessions_dir=sessions_dir))
    plat.session_messages.cli_finder = lambda: "claude"
    await plat.start()
    try:
        app = create_app(plat.config, platform=plat)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            setup = await client.post(
                "/api/auth/setup",
                json={"username": "owner", "password": "a-long-password", "setup_token": TEST_SETUP_TOKEN},
            )
            csrf = {"x-csrf-token": setup.json()["csrf_token"]}
            state = (await client.get(f"/api/claude-sessions/{SID}/messages")).json()
            assert state["can_send"] is True and state["mode"] == "bypassPermissions"
            sent = await client.post(f"/api/claude-sessions/{SID}/messages", headers=csrf, json={"text": "Add a test"})
            assert sent.status_code == 202 and sent.json()["mode"] == "bypassPermissions"
            await finished(plat.session_messages, plat.session_messages.jobs[SID][-1])
            items = (await client.get(f"/api/claude-sessions/{SID}/messages")).json()["items"]
            assert [i["status"] for i in items] == ["done"]
            assert (
                await client.post(f"/api/claude-sessions/{SID}/messages", headers=csrf, json={"text": ""})
            ).status_code == 422
            assert (await client.get("/api/claude-sessions/ffffffff-0000/messages")).status_code == 404
            os.utime(sessions_dir / "C--work" / f"{SID}.jsonl", None)
            busy = await client.post(f"/api/claude-sessions/{SID}/messages", headers=csrf, json={"text": "x"})
            assert busy.status_code == 409 and "working right now" in busy.json()["detail"]

            # The coding agent's name, everywhere it is named.
            too_long = await client.patch("/api/settings", headers=csrf, json={"coding_agent.name": "x" * 61})
            assert too_long.status_code == 400
            named = await client.patch(
                "/api/settings", headers=csrf, json={"coding_agent.name": "Ada personal AI agent"}
            )
            assert named.status_code == 200
            listed = (await client.get("/api/claude-sessions")).json()
            assert listed["agent_name"] == "Ada personal AI agent"
            # Each session's agent has a name of its own, never "Claude Code"; the owner can choose it.
            auto = listed["items"][0]["agent"]
            assert auto in AGENT_NAMES and auto == listed["items"][0]["agent"]
            graph = (await client.get(f"/api/claude-sessions/{SID}/graph")).json()
            assert graph["nodes"][0]["label"] == auto and graph["agents"]["coding-agent"]["name"] == auto
            renamed = await client.patch(f"/api/claude-sessions/{SID}", headers=csrf, json={"agent": " Scout "})
            assert renamed.status_code == 200 and renamed.json()["agent"] == "Scout"
            assert (await client.get(f"/api/claude-sessions/{SID}")).json()["session"]["agent"] == "Scout"
            assert (await client.get(f"/api/claude-sessions/{SID}/graph")).json()["nodes"][0]["label"] == "Scout"
            bad = await client.patch(f"/api/claude-sessions/{SID}", headers=csrf, json={"agent": "x" * 41})
            assert bad.status_code == 400
            reset = await client.patch(f"/api/claude-sessions/{SID}", headers=csrf, json={"agent": ""})
            assert reset.json()["agent"] == auto
            missing = await client.patch("/api/claude-sessions/ffffffff-0000", headers=csrf, json={"agent": "A"})
            assert missing.status_code == 404
            engines = (await client.get("/api/engines")).json()["items"]
            assert engines[0]["name"] == "Ada personal AI agent"
    finally:
        await plat.stop()
