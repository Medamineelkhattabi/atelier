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
            assert (
                first["status"] == "working" and first["group"] == "Shop" and listed["items"][1]["group"] == "elsewhere"
            )
            assert first["id"] == SID and first["project_id"] == "shop" and first["project_name"] == "Shop"
            assert "path" not in first and listed["items"][1]["project_id"] is None
            only_shop = (await client.get("/api/claude-sessions", params={"project_id": "shop"})).json()
            assert [i["id"] for i in only_shop["items"]] == [SID]
            found = (await client.get("/api/claude-sessions", params={"q": "trip"})).json()
            assert [i["id"] for i in found["items"]] == [other]
            detail = (await client.get(f"/api/claude-sessions/{SID}")).json()
            assert detail["session"]["project_name"] == "Shop" and detail["items"][0]["kind"] == "prompt"
            assert (await client.get("/api/claude-sessions/ffffffff-0000")).status_code == 404
            graph = (await client.get(f"/api/claude-sessions/{SID}/graph")).json()
            assert graph["project_id"] == "shop" and graph["nodes"][0]["kind"] == "root"
            assert (await client.get("/api/claude-sessions/ffffffff-0000/graph")).status_code == 404
            changes = (await client.get(f"/api/claude-sessions/{SID}/changes")).json()
            assert [f["path"] for f in changes["files"]] == ["app/login.py"]
            assert (await client.get("/api/claude-sessions/ffffffff-0000/changes")).status_code == 404

            # A session started in another folder shows as working even while the page is narrowed to one project.
            third = "3" * 8 + "-3333-4333-8333-" + "3" * 12
            write_session(
                sessions_dir, [entry("user", "Sort the pay files", origin={"kind": "human"}, cwd="D:/pay")], third
            )
            only_shop = (await client.get("/api/claude-sessions", params={"project_id": "shop"})).json()
            assert [i["id"] for i in only_shop["items"]] == [SID]
            assert {i["id"] for i in only_shop["live"]} == {SID, third}
    finally:
        await plat.stop()


def helper_lines() -> list[dict]:
    helper_call = entry(
        "assistant",
        [{"type": "tool_use", "id": "h1", "name": "Task",
          "input": {"subagent_type": "Explore", "description": "Find the login tests", "prompt": "Look for tests"}}],
        message={"id": "m9", "usage": {"input_tokens": 100, "cache_creation_input_tokens": 20, "output_tokens": 7}},
        at="2026-12-16T10:07:00.000Z",
    )  # fmt: skip
    helper_result = entry(
        "user",
        [{"type": "tool_result", "tool_use_id": "h1", "content": "tests/test_login.py"}],
        at="2026-12-16T10:08:00.000Z",
    )
    lines = session_lines()
    return lines[:12] + [helper_call, helper_result] + lines[12:]


def idle(path: Path) -> None:
    old = time.time() - 3600
    os.utime(path, (old, old))


def test_a_sessions_map_chains_each_requests_actions(tmp_path):
    idle(write_session(tmp_path, helper_lines()))
    graph = cs.ClaudeSessions(tmp_path).graph(SID, "shop")
    nodes = {n["id"]: n for n in graph["nodes"]}
    t1, t2 = f"task:{SID}:t1", f"task:{SID}:t2"
    assert set(nodes) == {f"run:{SID}", t1, f"{t1}:a1", f"{t1}:a2", f"{t1}:a3", t2, f"{t2}:a1", f"result:{SID}"}
    first, second = nodes[t1], nodes[t2]
    assert first["title"] == "Fix the login page" and first["tools_used"] == {"Read": 1, "Edit": 1, "Bash": 1}
    assert first["output_preview"] == "I'll look at **login.py** first." and "1 action(s) failed" in first["error"]
    assert second["depends_on"] == [t1] and second["usage"]["input_tokens"] == 120
    actions = [nodes[f"{t1}:a{k}"] for k in (1, 2, 3)]
    assert [(a["title"], a["status"]) for a in actions] == [
        ("Read app/login.py", "completed"),
        ("Edit app/login.py", "completed"),
        ("Ran pytest -q", "failed"),
    ]
    assert actions[1]["depends_on"] == [actions[0]["id"]] and actions[0]["parent_id"] == t1
    assert actions[0]["output_preview"] == "def login(): ..."
    helper = nodes[f"{t2}:a1"]
    assert helper["agent_id"] == "helper:Explore" and helper["title"] == "Helper: Find the login tests"
    assert helper["output_preview"] == "tests/test_login.py" and helper["parent_id"] == t2
    assert graph["agents"]["helper:Explore"]["name"] == "Explore helper"
    assert nodes[f"result:{SID}"]["output_preview"] == "All green." and graph["status"] == "completed"
    assert graph["project_id"] == "shop" and graph["title"] == "Login fix" and graph["truncated"] is False
    edges = {(e["source"], e["target"], e["kind"]) for e in graph["edges"]}
    assert edges == {
        (f"run:{SID}", t1, "delegates"),
        (t1, f"{t1}:a1", "delegates"),
        (f"{t1}:a1", f"{t1}:a2", "depends_on"),
        (f"{t1}:a2", f"{t1}:a3", "depends_on"),
        (t1, t2, "depends_on"),
        (t2, f"{t2}:a1", "delegates"),
        (t2, f"result:{SID}", "consolidates"),
    }
    assert not any(e["active"] for e in graph["edges"])  # an idle session: nothing at work


def test_the_action_happening_now_is_live_on_the_map_and_in_the_list(tmp_path):
    running = entry(
        "assistant",
        [{"type": "tool_use", "id": "b9", "name": "Bash", "input": {"command": "npm run build"}}],
        at="2026-12-16T10:09:00.000Z",
    )
    path = write_session(tmp_path, [*session_lines()[:12], running])
    sessions = cs.ClaudeSessions(tmp_path)
    summary = sessions.summary(path)
    assert summary.status == "working"
    assert summary.activity == {
        "state": "tool", "text": "Ran npm run build", "since": "2026-12-16T10:09:00.000Z", "turn": None
    }  # fmt: skip
    graph = sessions.graph(SID)
    nodes = {n["id"]: n for n in graph["nodes"]}
    live = nodes[f"task:{SID}:t2:a1"]
    assert live["status"] == "running" and live["title"] == "Ran npm run build"
    assert nodes[f"task:{SID}:t2"]["status"] == "running" and nodes[f"result:{SID}"]["status"] == "pending"
    active = [(e["source"], e["target"]) for e in graph["edges"] if e["active"]]
    assert (f"task:{SID}:t2", live["id"]) in active and (f"task:{SID}:t1", f"task:{SID}:t2") in active
    idle(path)
    graph = sessions.graph(SID)
    stopped = {n["id"]: n for n in graph["nodes"]}[f"task:{SID}:t2:a1"]
    assert stopped["status"] == "cancelled" and not any(e["active"] for e in graph["edges"])


def test_what_a_session_is_doing_now():
    assert cs.current_activity(session_lines()) == {
        "state": "answered", "text": "All green.", "since": "2026-12-16T10:06:00.000Z", "turn": None
    }  # fmt: skip
    asked = [entry("user", "Go", origin={"kind": "human"}, at="2026-12-16T11:00:00.000Z")]
    assert cs.current_activity(asked) == {
        "state": "thinking", "text": "Thinking", "since": "2026-12-16T11:00:00.000Z", "turn": "open"
    }  # fmt: skip
    assert cs.current_activity([]) is None


def test_consecutive_reads_make_one_node_and_long_requests_count_earlier_actions(tmp_path, monkeypatch):
    monkeypatch.setattr(cs, "ACTION_LIMIT", 3)
    reads = [
        entry("assistant", [{"type": "tool_use", "id": f"r{k}", "name": "Read", "input": {"file_path": f"f{k}.py"}}])
        for k in range(3)
    ]
    results = [entry("user", [{"type": "tool_result", "tool_use_id": f"r{k}", "content": "x"}]) for k in range(3)]
    steps = []
    for k in range(5):
        steps += [
            entry(
                "assistant", [{"type": "tool_use", "id": f"b{k}", "name": "Bash", "input": {"command": f"step {k}"}}]
            ),
            entry("user", [{"type": "tool_result", "tool_use_id": f"b{k}", "content": "ok"}]),
        ]
    prompt = entry("user", "Do it", origin={"kind": "human"})
    idle(write_session(tmp_path, [prompt, *reads, *results, *steps]))
    nodes = {n["id"]: n for n in cs.ClaudeSessions(tmp_path).graph(SID)["nodes"]}
    t1 = f"task:{SID}:t1"
    chain = [n for n in nodes.values() if n.get("parent_id") == t1]
    assert [n["title"] for n in chain] == ["5 earlier actions", "Ran step 2", "Ran step 3", "Ran step 4"]
    monkeypatch.setattr(cs, "ACTION_LIMIT", 15)
    nodes = {n["id"]: n for n in cs.ClaudeSessions(tmp_path).graph(SID)["nodes"]}
    assert nodes[f"{t1}:a1"]["title"] == "Read 3 files" and nodes[f"{t1}:a1"]["tools_used"] == {"Read": 3}


def test_a_working_sessions_last_request_is_shown_at_work(tmp_path):
    write_session(tmp_path, session_lines())
    graph = cs.ClaudeSessions(tmp_path).graph(SID)
    nodes = {n["id"]: n for n in graph["nodes"]}
    assert nodes[f"task:{SID}:t2"]["status"] == "running" and nodes[f"task:{SID}:t1"]["status"] == "completed"
    assert nodes[f"result:{SID}"]["status"] == "pending" and graph["status"] == "running"
    assert cs.ClaudeSessions(tmp_path).graph("ffffffff-0000-0000") is None


def test_connected_tools_are_named_plainly():
    assert cs.tool_summary("mcp__Claude_Browser__browser_batch", {}) == "Used browser batch (Claude Browser)"
    assert cs.tool_summary("mcp__github__create_issue", {}) == "Used create issue (github)"
    assert cs.tool_summary("Unknown", {}) == "Unknown"


def test_the_map_knows_each_actions_kind_and_each_requests_files(tmp_path):
    idle(write_session(tmp_path, helper_lines()))
    nodes = {n["id"]: n for n in cs.ClaudeSessions(tmp_path).graph(SID)["nodes"]}
    t1, t2 = f"task:{SID}:t1", f"task:{SID}:t2"
    assert [nodes[f"{t1}:a{k}"]["category"] for k in (1, 2, 3)] == ["read", "edit", "run"]
    assert nodes[f"{t1}:a2"]["files"] == ["app/login.py"] and nodes[f"{t2}:a1"]["category"] == "helper"
    assert nodes[t1]["categories"] == {"read": 1, "edit": 1, "run": 1} and nodes[t1]["files_changed"] == [
        "app/login.py"
    ]
    assert cs.category("mcp__github__create_issue") == "tool" and cs.category("Mystery") == "other"


def test_redaction_is_remembered_but_never_misses_a_new_secret():
    from pae.security import REDACTED, Redactor

    redactor = Redactor()
    assert redactor.text_cached("the key is supersecret-123") == "the key is supersecret-123"
    redactor.add("supersecret-123")  # a secret learned later: the remembered text must not leak it
    assert redactor.text_cached("the key is supersecret-123") == f"the key is {REDACTED}"
    redactor.remove("supersecret-123")
    assert redactor.text_cached("the key is supersecret-123") == "the key is supersecret-123"


def change_lines() -> list[dict]:
    def at(second: int) -> str:
        return f"2026-12-16T10:{second // 60:02d}:{second % 60:02d}.000Z"

    def use(tool_id, name, args, second):
        return entry("assistant", [{"type": "tool_use", "id": tool_id, "name": name, "input": args}], at=at(second))

    def result(tool_id, text, second, error=False):
        block = {"type": "tool_result", "tool_use_id": tool_id, "content": text, "is_error": error}
        return entry("user", [block], at=at(second))

    hello = "def hello():\n    return 'hi'\n"
    greet = "    name = 'you'\n    return f'hi {name}'"
    multi = [
        {"old_string": "a\nb", "new_string": "a\nc"},
        {"old_string": "z", "new_string": "z\nw", "replace_all": True},
    ]
    return [
        entry("user", "Add a greeting", origin={"kind": "human"}, at=at(0)),
        use("w1", "Write", {"file_path": "app/hello.py", "content": hello}, 1),
        result("w1", "File created successfully at: app/hello.py", 2),
        entry("user", "Say hello to the user, key sk-secret-value", origin={"kind": "human"}, at=at(60)),
        use("e1", "Edit", {"file_path": "app/hello.py", "old_string": "    return 'hi'", "new_string": greet}, 61),
        result("e1", "The file app/hello.py has been updated.", 62),
        use("e2", "Edit", {"file_path": "app/hello.py", "old_string": "missing", "new_string": "x"}, 63),
        result("e2", "String to replace not found", 64, error=True),
        use("m1", "MultiEdit", {"file_path": "app/main.py", "edits": multi}, 65),
    ]


def test_a_sessions_changes_are_diffs_by_file(tmp_path):
    write_session(tmp_path, change_lines())
    changes = cs.ClaudeSessions(tmp_path, redact=lambda text: text.replace("sk-secret-value", "[REDACTED]")).changes(
        SID
    )
    hello, main = changes["files"]
    assert hello["path"] == "app/hello.py" and hello["created"] is True
    written, edited, refused = hello["edits"]
    assert written["kind"] == "write" and written["added"] == 2 and written["removed"] == 0
    assert written["request"] == {"text": "Add a greeting", "at": "2026-12-16T10:00:00.000Z"}
    assert edited["hunks"] == [
        {"old": "    return 'hi'", "new": "    name = 'you'\n    return f'hi {name}'", "all": False}
    ]
    assert (edited["added"], edited["removed"], edited["status"]) == (2, 1, "done")
    assert edited["request"]["text"] == "Say hello to the user, key [REDACTED]"  # redacted like everything shown
    assert refused["status"] == "failed"  # a refused edit changed nothing: it is shown, not counted
    assert (hello["added"], hello["removed"]) == (4, 1)
    assert main["created"] is False and main["edits"][0]["status"] == "running"  # no result yet
    assert [h["all"] for h in main["edits"][0]["hunks"]] == [False, True]
    assert (main["added"], main["removed"]) == (2, 1)
    assert (changes["added"], changes["removed"], changes["edits"]) == (6, 2, 4)


def test_very_large_changes_keep_their_counts_only(tmp_path, monkeypatch):
    monkeypatch.setattr(cs, "CHANGES_BUDGET", 60)
    write_session(tmp_path, change_lines())
    files = cs.ClaudeSessions(tmp_path).changes(SID)["files"]
    edits = [e for f in files for e in f["edits"]]
    assert edits[0]["omitted"] is True and edits[0]["hunks"] == [] and edits[0]["added"] == 2  # the oldest, counted
    assert edits[-1]["omitted"] is False and edits[-1]["hunks"]  # the newest keep their text


def test_each_step_says_its_kind_its_end_and_the_lines_it_changed(tmp_path):
    write_session(tmp_path, change_lines())
    tools = [i for i in cs.ClaudeSessions(tmp_path).detail(SID)["items"] if i["kind"] == "tool"]
    assert [(i["category"], i["added"], i["removed"]) for i in tools] == [
        ("edit", 2, 0), ("edit", 2, 1), ("edit", 1, 1), ("edit", 2, 1)
    ]  # fmt: skip
    assert tools[0]["finished_at"] == "2026-12-16T10:00:02.000Z" and tools[-1]["finished_at"] is None


def test_the_to_do_list_is_replayed_to_where_it_stands():
    def plan(args, at="2026-12-16T10:00:00.000Z"):
        return entry(
            "assistant", [{"type": "tool_use", "id": at, "name": "mcp__ccd_turn__update_plan", "input": args}], at=at
        )

    steps = [{"content": "Read", "status": "in_progress"}, {"content": "Fix", "status": "pending"},
             {"content": "Test", "status": "pending"}]  # fmt: skip
    entries = [
        plan({"items": steps}),
        plan({"advance": True}),
        plan({"done": [2], "start": 3}, "2026-12-16T10:09:00.000Z"),
    ]
    shown = cs.current_plan(entries, lambda text: text)
    assert [i["status"] for i in shown["items"]] == ["completed", "completed", "in_progress"]
    assert shown["updated_at"] == "2026-12-16T10:09:00.000Z"
    todo = entry("assistant", [{"type": "tool_use", "id": "x", "name": "TodoWrite",
                               "input": {"todos": [{"content": "Ship", "status": "completed"}]}}])  # fmt: skip
    assert cs.current_plan([*entries, todo], lambda text: text)["items"] == [{"content": "Ship", "status": "completed"}]
    assert cs.current_plan([plan({"advance": True})], lambda text: text) is None  # nothing to advance yet


def test_the_apps_own_tools_are_said_plainly():
    assert cs.tool_summary("mcp__ccd_turn__update_plan", {"items": []}) == "Updated the to-do list"
    assert (
        cs.tool_summary("mcp__ccd_turn__wrap_up", {"recap": "Fixed the login.\nMore."}) == "Summed up: Fixed the login."
    )
    assert cs.tool_summary("PowerShell", {"command": "Get-ChildItem\n"}) == "Ran Get-ChildItem"
    assert cs.tool_summary("AskUserQuestion", {"questions": [{"question": "Which one?"}]}) == "Asked you: Which one?"
    assert cs.category("mcp__ccd_turn__update_plan") == "plan" and cs.category("mcp__other__x") == "tool"


def test_tool_inputs_are_redacted_value_by_value_and_never_break_the_page(tmp_path):
    from pae.security import REDACTED, Redactor

    redactor = Redactor()
    redactor.add('quote"secret-1')
    lines = [
        entry("user", "Call the API", origin={"kind": "human"}),
        entry("assistant", [{"type": "tool_use", "id": "b1", "name": "Bash",
                             "input": {"command": 'curl -d "password=hunter22" -H "X-Api-Key: abcdef" x'}}]),
        entry("assistant", [{"type": "tool_use", "id": "b2", "name": "mcp__api__call",
                             "input": {"password": "hunter2hunter2", "body": 'key quote"secret-1 here', "n": 123456}}]),
    ]  # fmt: skip
    write_session(tmp_path, lines)
    tools = [i for i in cs.ClaudeSessions(tmp_path, redact=redactor.text).detail(SID)["items"] if i["kind"] == "tool"]
    assert "hunter22" not in json.dumps(tools[0]["input"])  # no 500: the input is redacted, not its JSON text
    assert tools[1]["input"]["password"] == REDACTED and tools[1]["input"]["body"] == f"key {REDACTED} here"
    assert tools[1]["input"]["n"] == 123456


def test_a_secret_learned_later_is_hidden_on_pages_already_built(tmp_path):
    from pae.security import REDACTED, Redactor

    redactor = Redactor()
    write_session(tmp_path, [entry("user", "Deploy with key abcdef-123456", origin={"kind": "human"})])
    sessions = cs.ClaudeSessions(tmp_path, redact=redactor.text_cached, redaction=lambda: redactor.generation)
    assert "abcdef-123456" in sessions.detail(SID)["items"][0]["text"]
    redactor.add("abcdef-123456")
    assert sessions.detail(SID)["items"][0]["text"] == f"Deploy with key {REDACTED}"
    assert REDACTED in sessions.summary(sessions.find(SID)).title


def test_the_redaction_memo_never_keeps_a_result_made_before_a_new_secret():
    from pae.security import REDACTED, Redactor

    redactor = Redactor()
    plain_text = redactor.text

    def text_while_a_secret_arrives(value):
        out = plain_text(value)
        redactor.add("arrived-secret")  # another request stores a secret in the middle
        return out

    redactor.text = text_while_a_secret_arrives
    assert redactor.text_cached("has arrived-secret") == f"has {REDACTED}"


def test_a_session_waiting_on_an_action_stays_at_work(tmp_path):
    path = write_session(tmp_path, [
        entry("user", "Run the long build", origin={"kind": "human"}),
        entry("assistant", [{"type": "tool_use", "id": "l1", "name": "Bash", "input": {"command": "make all"}}]),
    ])  # fmt: skip
    five_minutes_ago = time.time() - 300
    os.utime(path, (five_minutes_ago, five_minutes_ago))
    sessions = cs.ClaudeSessions(tmp_path)
    assert sessions.summary(path).status == "working"  # nothing written for 5 minutes, but the command still runs
    long_ago = time.time() - cs.WAITING_S - 60
    os.utime(path, (long_ago, long_ago))
    assert sessions.summary(path).status == "idle"  # most likely closed in the middle


def test_a_session_belongs_to_the_folder_its_file_is_named_after(tmp_path):
    lines = [
        entry("user", "Start", origin={"kind": "human"}, cwd="C:/work/shop"),
        entry("assistant", [{"type": "text", "text": "ok"}], cwd="C:/work/shop/.worktrees/fix"),
    ]
    path = write_session(tmp_path, lines)  # stored under C--work-shop
    assert cs.ClaudeSessions(tmp_path).summary(path).folder == "C:/work/shop"


def test_unusual_lines_duplicates_and_huge_lines_do_not_break_anything(tmp_path, monkeypatch):
    write_session(tmp_path, [*session_lines(), {"type": "system", "message": "plain text"}])
    sessions = cs.ClaudeSessions(tmp_path)
    assert sessions.summary(sessions.find(SID)) is not None and sessions.detail(SID) is not None
    copy = write_session(tmp_path, session_lines()[:3], slug="C--copy-of-shop")  # the same id in another folder
    later = time.time() + 5  # newer for sure (two files written in the same clock tick share their time)
    os.utime(copy, (later, later))
    assert [p for p in sessions.files() if p.stem == SID] == [copy] and sessions.find(SID) == copy
    monkeypatch.setattr(cs, "PAGE_TAIL_BYTES", 50)
    huge = cs.ClaudeSessions(tmp_path)
    write_session(tmp_path, [entry("user", "x" * 500, origin={"kind": "human"})], slug="C--copy-of-shop")
    assert huge.detail(SID)["items"][0]["kind"] == "prompt"  # the newest line stays, however large


def test_requests_keep_their_numbers_in_steps_and_on_the_map(tmp_path):
    write_session(tmp_path, session_lines())
    sessions = cs.ClaudeSessions(tmp_path)
    prompts = [i for i in sessions.detail(SID)["items"] if i["kind"] == "prompt"]
    assert [p["number"] for p in prompts] == [1, 2]
    turns, cut = cs._read_turns(session_lines()[3:], first=5)  # read from the middle of a request
    assert cut and [(t["index"], t.get("earlier", False)) for t in turns] == [(4, True), (5, False)]


def test_steps_name_files_from_the_sessions_folder():
    from pae.claude_sessions import shown_path, tool_summary

    assert shown_path("C:\\code\\shop\\src\\app.py", "C:\\code\\shop") == "src/app.py"
    assert shown_path("c:/Code/Shop/src/app.py", "C:\\code\\shop\\") == "src/app.py"
    assert shown_path("C:\\code\\shopping\\a.py", "C:\\code\\shop") == "C:\\code\\shopping\\a.py"
    assert shown_path("D:\\notes.md", None) == "D:\\notes.md"
    assert tool_summary("Edit", {"file_path": "C:\\code\\shop\\app.py"}, "C:\\code\\shop") == "Edit app.py"


def ended(text: str = "Done.", **extra) -> dict:
    return entry("assistant", [{"type": "text", "text": text}], message={"stop_reason": "end_turn"}, **extra)


def at_work(tool_id: str = "b1") -> dict:
    use = [{"type": "tool_use", "id": tool_id, "name": "Bash", "input": {"command": "pytest"}}]
    return entry("assistant", use, message={"stop_reason": "tool_use"})


def quiet_for(path: Path, seconds: float) -> Path:
    when = time.time() - seconds
    os.utime(path, (when, when))
    return path


def status_of(tmp_path: Path, lines: list[dict], quiet: float = 0) -> str:
    return cs.ClaudeSessions(tmp_path).summary(quiet_for(write_session(tmp_path, lines), quiet)).status


def test_a_session_stops_working_the_moment_its_request_is_answered(tmp_path):
    ask = entry("user", "Fix the login", origin={"kind": "human"})
    answer = ended("Fixed and committed.")
    hook = {"type": "system", "subtype": "stop_hook_summary", "timestamp": "2026-12-16T10:00:05.000Z"}
    note = {"type": "custom-title", "customTitle": "Login fix", "sessionId": SID}
    assert status_of(tmp_path, [ask, at_work(), answer, hook, note]) == "idle"  # written just now, but finished

    # Until then it works, even with nothing written for minutes (the model thinking, a long command).
    result = entry("user", [{"type": "tool_result", "tool_use_id": "b1", "content": "ok"}])
    assert status_of(tmp_path, [ask], quiet=300) == "working"
    assert status_of(tmp_path, [ask, at_work(), result], quiet=300) == "working"
    assert status_of(tmp_path, [ask, at_work()], quiet=20 * 60) == "working"  # a command or a permission prompt
    # Past those limits Claude Code was most likely closed in the middle.
    assert status_of(tmp_path, [ask], quiet=cs.THINKING_S + 60) == "idle"
    assert status_of(tmp_path, [ask, at_work()], quiet=cs.WAITING_S + 60) == "idle"

    # A new request after an answer: at work again.
    assert status_of(tmp_path, [ask, answer, entry("user", "Now push it", origin={"kind": "human"})]) == "working"


def test_a_stopped_request_or_a_command_of_its_own_leaves_the_session_idle(tmp_path):
    ask = entry("user", "Refactor everything", origin={"kind": "human"})
    stopped = entry("user", [{"type": "text", "text": "[Request interrupted by user for tool use]"}])
    assert status_of(tmp_path, [ask, at_work(), stopped]) == "idle"
    command = entry("user", "<command-name>/cost</command-name>")
    output = entry("user", "<local-command-stdout>Total cost: $0.00</local-command-stdout>")
    assert status_of(tmp_path, [ask, ended(), command, output]) == "idle"
    meta = entry("user", "Caveat: the messages below were generated by the user", isMeta=True)
    assert status_of(tmp_path, [ask, ended(), meta]) == "idle"  # injected context is not a request
    helper = {**ended("helper done"), "isSidechain": True}
    assert status_of(tmp_path, [ask, at_work(), helper]) == "working"  # a helper finishing is not the request


def test_older_files_without_stop_reasons_keep_the_time_rule(tmp_path):
    lines = [entry("user", "Hello", origin={"kind": "human"}), entry("assistant", [{"type": "text", "text": "Hi"}])]
    assert status_of(tmp_path, lines) == "working"
    assert status_of(tmp_path, lines, quiet=cs.WORKING_S + 30) == "idle"
