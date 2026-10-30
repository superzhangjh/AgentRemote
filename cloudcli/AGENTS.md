# Repository guidance

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.

For AgentRemote UI design or visual changes, use `$motionsites-agentremote-ui` from `.agents/skills/motionsites-agentremote-ui/SKILL.md`. It adapts the public MotionSites Taskly and Task Engine references to this application's existing components and mobile workflows.

## Deployment

- User policy (2026-10-31): port 3001 remains the production service. Port 3002 is a backup endpoint that runs only the current deployed build, with an isolated fresh database; do not add version archives or point it at the production database.
- Build frontend assets into an isolated staging directory, then publish to cloudcli/dist with index.html copied last. Backend updates use the existing dev.agentremote.cloudcli LaunchAgent on port 3001.
- Preserve the production database and existing user data. Keep backup data isolated and never overwrite production data.
- The 3002 backup is served by `dev.agentremote.cloudcli.backup` from `~/.agent-remote/backup-runtime` (port 3002, database `~/.cloudcli/backup.db`). Its wrapper preserves the production `~/.cloudcli/local-server.json` marker after startup so the 3001 watchdog keeps probing production.
