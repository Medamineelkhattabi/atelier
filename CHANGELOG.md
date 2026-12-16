# Changelog

## 2026-12-16

- **Real time.** What your coding agent does shows in Atelier about an eighth of a second later (it was 2 to 5 seconds):
  Atelier watches the session files and pushes each change to the open pages.
- **A detailed map made for sessions.** Rich cards for each request and action, coloured by kind of work, with
  files, commands, durations and tokens, a live glow, a legend and a mini-map.
- **Talk to a session from Atelier.** A session's page has a message box: the message runs in that same Claude Code
  session, with your own Claude Code, in the session's folder and mode, and the reply shows live. Anything Claude
  Code would ask you about is refused, and a session working in Claude Code can't receive one.
- **Name your coding agent.** Settings › Account › "Your coding agent's name" renames Claude Code everywhere in the
  interface.
- **Your personal coding agent in Atelier.** Every session you start in Claude Code (desktop app or terminal) shows
  on the new Personal coding agent page, live and read-only, filed under its project, with the same Steps and
  Detailed map views as an Atelier task: one step per request, a branch per helper, files changed.
- **Hand-offs from Claude Code.** Claude Code can list Atelier's projects and give a task to its team. The task is
  filed under the project that owns the folder, so that project's notes and private folders apply.

## 2026-11-16: first public release

**Any agent, no API keys**
- Team members can run on any agent that speaks the Agent Client Protocol: Gemini CLI, Codex, GitHub Copilot,
  Cursor, goose, OpenCode, Qwen Code, Mistral Vibe, or one you add in Settings. Claude Code stays built in.
- Each agent runs on its own sign-in. Atelier starts it without its vendor's API keys, and the secret store refuses
  AI vendors' model keys.
- An agent's permission requests and file access go through the same gate as Claude Code's tools: the project
  boundary, private folders, secret files, approvals and auto mode.
- To choose an agent, use **Runs on** on a member's page. Tools & Connections lists the agents, whether each is
  installed, and how to install it and sign in.

**The team**
- 15 specialists: Coordinator, Software Engineer, Security Engineer, Architect, Debugger, Tester, Code Reviewer,
  Deployer, Researcher, Planner, Technical Writer, Data Analyst, Document Specialist, Automation Specialist and
  Grader.
- Direct mode: in a code project, a request goes straight to the Software Engineer, which works like a Claude Code
  session and continues that session for follow-ups.
- Plans you approve before work starts, with dependencies, parallel steps, hand-offs, retries, pause and stop.

**Safety**
- One permission and approval gate, with an Approvals inbox, and an auto mode whose exceptions (deploys, pushes,
  publishing, data leaving your machine) you choose.
- An automatic security review of every code change, with a verdict, findings with file and line, and
  **Fix what blocks**.
- Encrypted, write-only secrets, redacted everywhere. An audit log. Project folders, secrets and events kept apart.

**Everyday use**
- Home, Live Workspace with the detailed map, My Work, Approvals, My AI Team, My Projects, Tools & Connections and
  Settings, all in plain language, in light and dark, and at phone width.
- An app watcher with Windows notifications and a read-only diagnosis when something breaks.
- Starts at Windows logon. A Docker image is available.
