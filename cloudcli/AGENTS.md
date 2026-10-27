# Repository guidance

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.

For AgentRemote UI design or visual changes, use `$motionsites-agentremote-ui` from `.agents/skills/motionsites-agentremote-ui/SKILL.md`. It adapts the public MotionSites Taskly and Task Engine references to this application's existing components and mobile workflows.

## Deployment

- User policy (2026-10-26): deploy all AgentRemote web and API updates to the single service on port 3001. The separate port 3002 preview service is retired; do not recreate it.
- Build frontend assets into an isolated staging directory, then publish to cloudcli/dist with index.html copied last. Backend updates use the existing dev.agentremote.cloudcli LaunchAgent on port 3001.
- Preserve the production database and existing user data. Retired preview data is archived separately and must not overwrite production data.
