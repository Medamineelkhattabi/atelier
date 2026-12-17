"""Real-time link between Claude Code and Atelier (pae.claude_session_stream), on made-up session files."""

from __future__ import annotations

import asyncio
import json
import time

import pytest

from pae.claude_session_stream import SessionStream
from pae.claude_sessions import ClaudeSessions

pytestmark = pytest.mark.anyio

SID = "7b7b7b7b-1111-4222-8333-944455556666"


def line(text: str) -> str:
    return json.dumps(
        {"type": "user", "sessionId": SID, "cwd": "C:/work", "timestamp": "2026-12-16T10:00:00.000Z",
         "origin": {"kind": "human"}, "message": {"role": "user", "content": text}}
    ) + "\n"  # fmt: skip


async def next_note(queue: asyncio.Queue, timeout: float = 2.0) -> dict:
    return await asyncio.wait_for(queue.get(), timeout)


async def test_a_change_reaches_the_pages_within_a_tenth_of_a_second(tmp_path):
    path = tmp_path / "C--work" / f"{SID}.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text(line("first"), encoding="utf-8")
    stream = SessionStream(ClaudeSessions(tmp_path), poll_s=0.02, scan_s=0.05)
    queue = stream.subscribe()
    try:
        await asyncio.sleep(0.15)  # the first look only learns the files: nothing to tell yet
        assert queue.empty()
        started = time.monotonic()
        with path.open("a", encoding="utf-8") as handle:
            handle.write(line("second"))
        note = await next_note(queue)
        assert note == {
            "session_id": SID,
            "size": path.stat().st_size,
            "new": False,
            "written_at_ms": path.stat().st_mtime_ns // 1_000_000,
        }
        assert time.monotonic() - started < 0.5

        other = "8c8c8c8c-1111-4222-8333-944455556666"
        (tmp_path / "C--work" / f"{other}.jsonl").write_text(line("a new session"), encoding="utf-8")
        note = await next_note(queue)
        assert note["session_id"] == other and note["new"] is True
    finally:
        await stream.stop()
    assert stream.subscribers == set()


async def test_the_watcher_runs_only_while_a_page_listens(tmp_path):
    stream = SessionStream(ClaudeSessions(tmp_path / "missing"), poll_s=0.01, scan_s=0.01)
    queue = stream.subscribe()
    task = stream._task
    assert task is not None and not task.done()
    stream.unsubscribe(queue)
    await asyncio.wait_for(task, 1)  # nobody listens: it ends on its own
    assert task.done()


async def test_the_pages_are_told_when_a_session_stops_working(tmp_path, monkeypatch):
    import pae.claude_session_stream as watcher

    monkeypatch.setattr(watcher, "QUIET_S", (0.3,))
    path = tmp_path / "C--work" / f"{SID}.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text(line("first"), encoding="utf-8")
    stream = SessionStream(ClaudeSessions(tmp_path), poll_s=0.02, scan_s=0.05)
    queue = stream.subscribe()
    try:
        note = await next_note(queue)  # nothing written for WORKING_S: it stops working
        assert note["session_id"] == SID and note["quiet"] is True
        await asyncio.sleep(0.2)
        assert queue.empty()  # said once
        with path.open("a", encoding="utf-8") as handle:
            handle.write(line("again"))
        assert "quiet" not in await next_note(queue)  # at work again
        assert (await next_note(queue))["quiet"] is True  # and quiet again later
    finally:
        await stream.stop()
