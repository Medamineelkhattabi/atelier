"""The owner's own Claude Code sessions, read-only (pae.claude_sessions)."""

from __future__ import annotations

from dataclasses import asdict
from datetime import datetime
from pathlib import PureWindowsPath

from fastapi import APIRouter, HTTPException, Query, Request

from pae.api.deps import Auth, platform
from pae.claude_sessions import owning_project

router = APIRouter(prefix="/api", tags=["claude-code"])


def _public(summary, projects: list[dict]) -> dict:
    data = asdict(summary)
    data.pop("path", None)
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
    items = [_public(s, projects) for path in sessions.files() if (s := sessions.summary(path))]
    items.sort(key=_when, reverse=True)
    items.sort(key=lambda item: item["status"] != "working")  # live sessions first (the sort keeps the order)
    working = sum(1 for item in items if item["status"] == "working")
    if project_id:
        items = [item for item in items if item["project_id"] == project_id]
    if q and q.strip():
        needle = q.strip().lower()
        fields = ("title", "folder", "first_prompt", "last_prompt", "project_name")
        items = [i for i in items if needle in " ".join(str(i[f] or "") for f in fields).lower()]
    return {
        "items": items[offset : offset + limit],
        "total": len(items),
        "working": working,
        "available": sessions.available,
    }


@router.get("/claude-sessions/{session_id}/graph")
def get_session_graph(session_id: str, request: Request, identity: dict = Auth) -> dict:
    """The session as an execution graph, the same shape as an Atelier task's detailed map."""
    plat = platform(request)
    path = plat.claude_sessions.find(session_id)
    summary = plat.claude_sessions.summary(path) if path else None
    project = owning_project(summary.folder, plat.projects.list(False)) if summary else None
    graph = plat.claude_sessions.graph(session_id, project["id"] if project else None)
    if graph is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    return graph


@router.get("/claude-sessions/{session_id}")
def get_session(session_id: str, request: Request, identity: dict = Auth) -> dict:
    plat = platform(request)
    detail = plat.claude_sessions.detail(session_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="no such Claude Code session")
    detail["session"] = _public(detail["session"], plat.projects.list(False))
    return detail
