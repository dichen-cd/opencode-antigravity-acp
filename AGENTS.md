# `opencode-antigravity-acp` Repository Guide

This repository provides the `opencode-antigravity-acp` OpenCode plugin, bridging OpenCode to Google Antigravity models over the official local `agy acp` stdio protocol.

## Compliance & Safety Guardrails

- **Google ToS boundary**: Only wrap the unmodified official `agy` CLI (`agy acp --stdio --process-per-session`). Never modify the `agy` binary, extract credentials, or tamper with upstream auth or endpoints.
- **No unsolicited releases**: Do not push release tags or publish GitHub Releases unless explicitly requested.

## Editing & Testing Workflow

- **Avoid mid-turn live-reload cutoffs**: When this repository is loaded directly as a local OpenCode plugin, editing files under `src/` triggers OpenCode's file watcher and calls `disposeAll()`, terminating an active `Antigravity (ACP)` turn. Develop, typecheck, and run tests in an isolated clone or git worktree first, then fast-forward or apply changes to the live checkout as the final step.
- **Verification commands**:
  - Typecheck: `bun run typecheck` (or `BUN_BE_BUN=1 opencode run typecheck` when using OpenCode's embedded Bun)
  - Tests: `bun test` (or `BUN_BE_BUN=1 opencode test`; in an isolated clone without `node_modules`, run `bun install --offline` / `BUN_BE_BUN=1 opencode install --offline` first)
  - Note: 2 loopback `127.0.0.1` HTTP tests in `test/plugin.test.ts` require running outside an OS network sandbox.

## Documentation Hygiene

- Whenever a change adds, removes, or alters user-visible behavior, slash commands (`/agy-reload`, `/agy-reset`), environment flags (`ANTIGRAVITY_ACP_*`), Plan/Build permission rules, or context bridging, review `README.md` and `TODO.md` to keep repository docs accurate.
