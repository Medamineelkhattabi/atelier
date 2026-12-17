"""The owner's own Claude Code sessions, read-only (pae.claude_sessions)."""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from datetime import datetime
from pathlib import PureWindowsPath

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from pae.api.agent_routes import _audit
from pae.api.deps import Auth, platform
from pae.claude_session_send import SendRefused
from pae.claude_sessions import agent_name, name_problem, owning_project

router = APIRouter(prefix="/api", tags=["claude-code"])


def _public(summary, projects: list[dict], names: dict | None = None) -> dict:
    data = asdict(summary)
    data.pop("path", None)
    data["agent"] = agent_name(summary.id, names)  # never "Claude Code": each session's agent has its own name
    project = owning_project(summary.folder, projects)
    data["project_id"] = project["id"] if project else None
    data["project_name"] = project["name"] if project else None
    # The list is shown by project: the Atelier project, else the folder's own name.
    folder_name = PureWindowsPath(summary.folder).name if summary.folder else ""
    data["group"] = project["name"] if project else (folder_name or "Other folders")
    return data


def _when(item: dict) -> float:
    try:
        return datetime.fromisoformat(str(item["updated_at"]).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


LIVE_MAX = 50  # sessions listed as working now, at most


@router.get("/claude-sessions")
def list_sessions(
    request: Request,
    identity: dict = Auth,
    project_id: str | None = None,
    q: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    plat = platform(request)
    sessions = plat.claude_sessions
    projects = plat.projects.list(False)
    names = plat.settings.get("coding_agent.session_names") or {}
    items = [_public(s, projects, names) for path in sessions.files() if (s := sessions.summary(path))]
    items.sort(key=_when, reverse=True)
    items.sort(key=lambda item: item["status"] != "working")  # live sessions first (the sort keeps the order)
    working = sum(1 for item in items if item["status"] == "working")
    if q and q.strip():
        needle = q.strip().lower()
        fields = ("title", "folder", "first_prompt", "last_prompt", "project_name")
        items = [i for i in items if needle in " ".join(str(i[f] or "") for f in fields).lower()]
    # The sessions at work now, in every project and folder: whatever the owner starts shows, even while the page
    # is narrowed to one project.
    live = [item for item in items if item["status"] == "working"][:LIVE_MAX]
    if project_id:
        items = [item for item in items if item["project_id"] == project_id]
    return {
        "items": items[offset : offset + limit],
        "total": len(items),
        "working": working,
        "live": live,
        "available": sessions.available,
        "agent_name": (plat.settings.get("coding_agent.name") or "").strip(),
    }


@router.get("/claude-sessions/stream")
async def stream_sessions(request: Request, identity: dict = Auth) -> StreamingResponse:
    """Real-time: one event the moment a session file changes ({"session_id", "size", "new"}), for open pages to
    refresh at once instead of waiting for their next check."""
    stream = platform(request).session_stream

    async def events():
        queue = stream.subscribe()
        try:
            yield "retry: 1000\n\n"
            while not await request.is_disconnected():
                try:
                    note = await asyncio.wait_for(queue.get(), timeout=15)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                yield f"event: session\ndata: {json.dumps(note)}\n\n"
        finally:
            stream.unsubscribe(queue)

    return StreamingResponse(
        events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    )


@router.get("/claude-sessions/{session_id}/graph")
def get_session_graph(session_id: str, request: Request, identity: dict = Auth) -> dict:
    """The session as an execution graph, the same shape as an Atelier task's detailed map."""
    plat = platform(request)
    path = plat.claude_sessions.find(session_id)
    summary = plat.claude_sessions.summary(path) if path else None
    project = owning_project(summary.folder, plat.projects.list(False)) if summary else None
    names = plat.settings.get("coding_agent.session_names") or {}
    graph = plat.claude_sessions.graph(session_id, project["id"] if project else None, agent_name(session_id, names))
    if graph is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    return graph


@router.get("/claude-sessions/{session_id}/changes")
def get_session_changes(session_id: str, request: Request, identity: dict = Auth) -> dict:
    """Every change the session made to files, as diffs, by file."""
    changes = platform(request).claude_sessions.changes(session_id)
    if changes is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    return changes


@router.get("/claude-sessions/{session_id}")
def get_session(session_id: str, request: Request, identity: dict = Auth) -> dict:
    plat = platform(request)
    detail = plat.claude_sessions.detail(session_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    detail["session"] = _public(
        detail["session"], plat.projects.list(False), plat.settings.get("coding_agent.session_names") or {}
    )
    return detail


class MessageBody(BaseModel):
    text: str = Field(min_length=1, max_length=20_000)


@router.get("/claude-sessions/{session_id}/messages")
def session_messages(session_id: str, request: Request, identity: dict = Auth) -> dict:
    """Messages sent from Atelier into this session, and whether one can be sent now."""
    try:
        return platform(request).session_messages.state(session_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="no such Claude Code session") from exc


@router.post("/claude-sessions/{session_id}/messages", status_code=202)
async def send_message(session_id: str, body: MessageBody, request: Request, identity: dict = Auth) -> dict:
    """Run a message in the owner's own Claude Code session, as if typed there (pae.claude_session_send)."""
    plat = platform(request)
    try:
        job = plat.session_messages.send(session_id, body.text)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="no such Claude Code session") from exc
    except SendRefused as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    _audit(plat, identity, "claude_session.message", session_id, {"characters": len(body.text), "mode": job["mode"]})
    return job


@router.post("/claude-sessions/sign-in")
def sign_in_owner_claude_code(request: Request, identity: dict = Auth) -> dict:
    """Open Anthropic's sign-in for the owner's own Claude Code (~/.claude), which sending messages needs."""
    from pae.claude_signin import open_owner_sign_in_window

    plat = platform(request)
    result = open_owner_sign_in_window(plat.config)
    _audit(plat, identity, "claude_session.sign_in_window", None, {"opened": result["opened"]})
    return result


class RenameBody(BaseModel):
    agent: str = Field(max_length=200)


@router.patch("/claude-sessions/{session_id}")
def rename_session_agent(session_id: str, body: RenameBody, request: Request, identity: dict = Auth) -> dict:
    """Give a session's agent a name of the owner's choice ("" puts back the one picked automatically)."""
    plat = platform(request)
    path = plat.claude_sessions.find(session_id)
    summary = plat.claude_sessions.summary(path) if path else None
    if summary is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    name = body.agent.strip()
    problem = name_problem(name)
    if problem:
        raise HTTPException(status_code=400, detail=problem)
    names = dict(plat.settings.get("coding_agent.session_names") or {})
    if name:
        names[session_id] = name
    else:
        names.pop(session_id, None)
    plat.settings.set("coding_agent.session_names", names)
    _audit(plat, identity, "claude_session.rename", session_id, {"name": name or None})
    return _public(summary, plat.projects.list(False), names)
