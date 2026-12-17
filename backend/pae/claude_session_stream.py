"""Real-time link between Claude Code and Atelier: a note to every open page the moment a session file changes.

Claude Code writes each step of a session to its file as it happens (pae.claude_sessions). This watcher checks the
size and time of the files that are active right now every POLL_S seconds, and the whole folder every SCAN_S
seconds for new or newly active sessions, so a change reaches the pages within about POLL_S. It only runs while at
least one page listens (GET /api/claude-sessions/stream), and reads nothing but file sizes and times: the pages then
fetch what changed through the usual routes. No extra library: a `stat` of a handful of files is cheap.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from pathlib import Path

from pae.claude_sessions import THINKING_S, WAITING_S, WORKING_S, ClaudeSessions

log = logging.getLogger("pae.claude_session_stream")

POLL_S = 0.05  # how often the active files are checked
SCAN_S = 2.0  # how often the folder is listed (new sessions, sessions waking up)
HOT_S = WAITING_S + 5 * 60  # a file changed this recently is checked at POLL_S (past the last QUIET_S)
#: How long after its last write a session may stop working with nothing written (see claude_sessions.session_status):
#: the pages are told at each, since no write tells them.
QUIET_S = (WORKING_S, THINKING_S, WAITING_S)
QUEUE_SIZE = 200


class SessionStream:
    def __init__(self, sessions: ClaudeSessions, poll_s: float = POLL_S, scan_s: float = SCAN_S) -> None:
        self.sessions = sessions
        self.poll_s, self.scan_s = poll_s, scan_s
        self.subscribers: set[asyncio.Queue] = set()
        self._task: asyncio.Task | None = None

    def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_SIZE)
        self.subscribers.add(queue)
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._watch(), name="claude-session-stream")
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self.subscribers.discard(queue)

    async def stop(self) -> None:
        self.subscribers.clear()
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
            self._task = None

    def _publish(self, note: dict) -> None:
        for queue in list(self.subscribers):
            try:
                queue.put_nowait(note)
            except asyncio.QueueFull:  # a page that stopped reading: it refreshes on its own anyway
                pass

    async def _watch(self) -> None:
        known: dict[Path, tuple[int, int]] = {}
        hot: set[Path] = set()
        quiet: dict[Path, int] = {}  # how many of QUIET_S each file has been announced quiet for
        last_scan = 0.0
        first = True
        try:
            while self.subscribers:
                now = time.monotonic()
                if now - last_scan >= self.scan_s:
                    last_scan = now
                    for path in await asyncio.to_thread(self.sessions.files):
                        with contextlib.suppress(OSError):
                            stat = path.stat()
                            recent = time.time() - stat.st_mtime < HOT_S
                            if path in known or first:
                                known.setdefault(path, (stat.st_size, stat.st_mtime_ns))
                                if recent:
                                    hot.add(path)
                            else:
                                hot.add(path)  # a new session: announced by the check below, as new
                    first = False
                for path in list(hot):
                    try:
                        stat = path.stat()
                    except OSError:
                        hot.discard(path)
                        known.pop(path, None)
                        continue
                    key = (stat.st_size, stat.st_mtime_ns)
                    before = known.get(path)
                    if before != key:
                        known[path] = key
                        quiet.pop(path, None)
                        self._publish(
                            {
                                "session_id": path.stem,
                                "size": stat.st_size,
                                "new": before is None,
                                "written_at_ms": stat.st_mtime_ns // 1_000_000,  # to measure the delay
                            }
                        )
                    elif (told := quiet.get(path, 0)) < len(QUIET_S) and time.time() - stat.st_mtime > QUIET_S[told]:
                        # A session can stop working when its file has been quiet this long: nothing is written then,
                        # so this note is what tells the pages at once (its status, the live list, the badge).
                        quiet[path] = told + 1
                        self._publish({"session_id": path.stem, "size": stat.st_size, "new": False, "quiet": True})
                    elif time.time() - stat.st_mtime > HOT_S:
                        hot.discard(path)
                        quiet.pop(path, None)
                await asyncio.sleep(self.poll_s)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - the pages keep their slow refresh if the watcher stops
            log.exception("the session watcher stopped")
