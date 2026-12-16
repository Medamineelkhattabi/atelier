"""Hands work from any MCP client (Claude Code, for example) to Atelier's team.

Register it for Claude Code (user scope, every folder):
  claude mcp add --scope user atelier -e PAE_API_TOKEN=<token> -- <repo>/backend/.venv/Scripts/pae mcp-serve

The bridge only calls Atelier's HTTP API with that token, so every task still goes through Atelier's permissions,
approvals, limits and history, and appears in its Live Workspace and My Work. A task is filed under the Atelier
project that owns its folder (the folder given, or else the folder the client runs in), so that project's notes and
private folders apply.
"""

from __future__ import annotations

import asyncio
import json
import os
import time

import httpx

TERMINAL = {"completed", "failed", "cancelled", "interrupted"}


def _norm(path: str) -> str:
    return os.path.normcase(os.path.abspath(path)).rstrip("\\/")


def project_for(path: str | None, projects: list[dict]) -> dict | None:
    """The active project whose folder holds `path` (the innermost one), or None."""
    if not path:
        return None
    target = _norm(path)
    best = None
    for project in projects:
        root = _norm(project.get("workspace") or "")
        if root and (target == root or target.startswith(root + os.sep)) and not project.get("archived"):
            if best is None or len(root) > len(_norm(best["workspace"])):
                best = project
    return best


def serve(url: str, token_env: str = "PAE_API_TOKEN") -> None:  # noqa: S107 - an env var name
    from mcp.server.mcpserver import MCPServer
    from mcp.server.mcpserver.exceptions import ToolError  # its message reaches the client

    token = os.environ.get(token_env)
    if not token:
        raise SystemExit(f"set {token_env} to a platform API token")
    headers = {"authorization": f"Bearer {token}"}
    server = MCPServer(
        name="atelier",
        instructions=(
            "Hand tasks to Atelier's AI team. Each task appears in Atelier's Live Workspace and My Work; actions "
            "that need approval wait for the owner there. Without project_id, a task goes to the Atelier project "
            "that owns the folder you work in."
        ),
    )

    async def api(method: str, path: str, **kwargs) -> dict:
        async with httpx.AsyncClient(base_url=url, headers=headers, timeout=60) as client:
            response = await client.request(method, path, **kwargs)
        if response.status_code >= 400:
            raise ToolError(f"Atelier API {response.status_code}: {response.text[:500]}")
        return response.json()

    @server.tool(description="List Atelier's team members that are on, with what each one does.")
    async def list_agents() -> str:
        data = await api("GET", "/api/agents")
        agents = [
            {
                "id": a["id"],
                "name": a["name"],
                "description": a["description"],
                "capabilities": a["capabilities"],
                "input_hint": a["input_hint"],
                "status": a["status"],
            }
            for a in data["items"]
            if a["enabled"]
        ]
        return json.dumps(agents, indent=1)

    @server.tool(
        description="List Atelier's projects: id, name, folder, and the team member that works on it directly."
    )
    async def list_projects() -> str:
        data = await api("GET", "/api/projects")
        return json.dumps(
            [
                {
                    "id": p["id"],
                    "name": p["name"],
                    "folder": p.get("workspace"),
                    "direct_member": p.get("direct_member"),
                }
                for p in data["items"]
            ],
            indent=1,
        )

    @server.tool(
        description=(
            "Give a task to Atelier's team. agent_id: a team member (see list_agents); left out, the project's direct "
            "member works on it (the Software Engineer in a code project), else the Coordinator. project_id: an "
            "Atelier project (see list_projects); left out, the project that owns `workspace`, or the folder you work "
            "in. Waits up to wait_s seconds, then returns the task's status, its result and a link to follow it."
        )
    )
    async def run_agent(
        task: str,
        agent_id: str | None = None,
        project_id: str | None = None,
        workspace: str | None = None,
        wait_s: int = 600,
    ) -> str:
        projects = (await api("GET", "/api/projects"))["items"]
        project = next((p for p in projects if p["id"] == project_id), None) if project_id else None
        if project_id and project is None:
            raise ToolError(f"'{project_id}' is not an Atelier project: see list_projects")
        if project is None:
            project = project_for(workspace or os.getcwd(), projects)
        body: dict = {"task": task, "agent_id": agent_id or (project or {}).get("direct_member") or "orchestrator"}
        if project is not None:
            body["project_id"] = project["id"]
            if workspace and _norm(workspace) != _norm(project["workspace"]):
                body["workspace"] = workspace  # a subfolder of the project's folder
        elif workspace:
            body["workspace"] = workspace
        created = await api("POST", "/api/runs", json=body)
        return await _wait(created["run_id"], wait_s, project)

    @server.tool(description="Get the status and result of an Atelier task, waiting up to wait_s seconds for it.")
    async def get_run(run_id: str, wait_s: int = 0) -> str:
        return await _wait(run_id, wait_s, None)

    async def _wait(run_id: str, wait_s: int, project: dict | None) -> str:
        deadline = time.monotonic() + max(0, wait_s)
        while True:
            run = (await api("GET", f"/api/runs/{run_id}"))["run"]
            if run["status"] in TERMINAL or time.monotonic() >= deadline:
                break
            await asyncio.sleep(2)
        return json.dumps(
            {
                "run_id": run_id,
                "status": run["status"],
                "project": (project or {}).get("name") or run.get("project_id"),
                "agent": run.get("agent_id"),
                "output": run["output"],
                "output_text": run["output_text"],
                "error": run["error"],
                "follow_it": f"{url}/workspace/{run.get('root_run_id') or run_id}",
            },
            indent=1,
            default=str,
        )

    server.run("stdio")
