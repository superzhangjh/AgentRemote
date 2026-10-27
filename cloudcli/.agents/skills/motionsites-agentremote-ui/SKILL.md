---
name: motionsites-agentremote-ui
description: Apply the MotionSites Taskly and Task Engine visual direction to AgentRemote web workspaces and Android shell controls. Use when redesigning or extending this project's UI; this is a project adaptation, not an official MotionSites skill.
---

# AgentRemote UI from MotionSites

Read [references/design-direction.md](references/design-direction.md) for the selected public prompts and their app-specific adaptation. The website supplies design prompts; this skill turns the selected references into guidance for the existing product.

Use Taskly for the shared white/slate and accessible blue visual language, rounded navigation and controls. Use Task Engine for card hierarchy and grouping of projects, roles, execution progress and outputs. Prefer the existing theme tokens and owned styles over parallel components or dependencies.

AgentRemote is a Chinese-first mobile remote Agent workspace. Preserve real project/task/account data, pixel animal identities, real provider brand icons, approvals, voice, attachments, permission choices and native back behavior. Content must retain its own scroll region while navigation and composer/action areas remain accessible on narrow and keyboard-height screens.

Adapt the reference to an application: do not copy the landing-page headlines, fake metrics, full-screen video, decorative rotating windows, giant hero type, root-rem stage scaling, or external font requirements. Keep code editors and terminals legible in their own themes. Preserve the user's selected light/dark preference for shared web screens.

Before changing cloudcli/src, follow that repository's frontend-module-standards skill. Web UI owners include src/index.css, src/shared/ui, src/modules/agent-office and its modals/styles. Android shell owners include lib/main.dart and lib/shell_web_panel.dart; macOS desktop UI is separate.

Verify relevant existing tests, full client tests, typecheck, lint and client build. Verify page geometry and appearance using the available browser UI tool, including narrow/mobile and keyboard-height cases. When that tool is unavailable, explicitly report that visual verification remains incomplete. A successful build is not visual acceptance.

For preview updates, use the 3002 preview runtime. Before building, inspect the processes’ working directories: the formal 3001 service may serve cloudcli/dist directly. In that case, build the preview frontend into an isolated output directory (for example, npm run build:client -- --outDir /tmp/agentremote-preview-dist), then copy verified assets into ~/.agent-remote/preview-runtime/dist, publishing index.html last. A web-only change needs refreshed static assets; native shell changes require an ARM64 release preview APK with a higher build number and the existing signing identity. Do not restart services for a static-only update. Do not trigger actual Agent tasks to verify a styling change.
