# `opencode-antigravity-acp` Repository Guide

This repository (`dichen-cd/opencode-antigravity-acp`) is a standalone personal fork of `system1970/opencode-antigravity-acp`, loaded directly by OpenCode from `~/.local/share/opencode/repos/opencode-antigravity-acp` on the `main` branch.

## Fork & Compliance Guardrails

- **Personal fork only**: `origin` is `dichen-cd/opencode-antigravity-acp`; `upstream` points to `system1970/opencode-antigravity-acp` for selective `git fetch` / cherry-pick only. Do **not** submit PRs upstream.
- **Google ToS boundary**: Only wrap the unmodified official `agy` CLI (`agy acp --stdio --process-per-session`). Never modify the `agy` binary, extract credentials, or tamper with upstream auth/endpoints.
- **No unsolicited releases**: Never push git tags or publish GitHub Releases unless explicitly requested in the current turn.

## Editing & Testing Workflow

- **Avoid mid-turn live-reload cutoffs**: OpenCode watches `src/` in `~/.local/share/opencode/repos/opencode-antigravity-acp` and calls `disposeAll()` on changes, terminating an active `Antigravity (ACP)` turn. Develop, typecheck, and run tests in an isolated clone first, push to `origin/main`, and fast-forward the live checkout only as the final step (or let the user run `git merge --ff-only origin/main`).
- **Verification commands** (using OpenCode's embedded Bun):
  - Install dev deps in an isolated clone: `BUN_BE_BUN=1 ~/.opencode/bin/opencode install --offline`
  - Typecheck: `BUN_BE_BUN=1 ~/.opencode/bin/opencode run typecheck`
  - Tests: `BUN_BE_BUN=1 ~/.opencode/bin/opencode test` (note: 2 loopback `127.0.0.1` tests in `test/plugin.test.ts` require running outside the terminal sandbox)

## Keeping Global Instructions & Notion in Sync

- Whenever a change adds, removes, or alters user-visible behavior, slash commands (`/agy-reload`, `/agy-reset`), environment flags (e.g. `ANTIGRAVITY_ACP_CONTEXT_BRIDGE`, `ANTIGRAVITY_ACP_PREAMBLE*`, `ANTIGRAVITY_ACP_NATIVE_TOOLS`), Plan/Build permission rules, or context bridging, **check `~/.config/opencode/AGENTS.md` (`## Antigravity provider`) before finishing** and remind the user (or offer) to update it if anything drifted.
- Keep `~/.config/opencode/AGENTS.md` concise and focused on stable facts; keep implementation details and backlog items in this repository (`README.md`, `TODO.md`, and this file). Mention `/save-context` once when durable decisions change so Notion stays current.
