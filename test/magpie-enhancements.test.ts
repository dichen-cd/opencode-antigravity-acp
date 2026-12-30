import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildAgySpawnEnv, type AcpProcess, type AcpProcessOptions } from "../src/acp-client.js"
import { cleanupSessionAttachments } from "../src/attachments.js"
import {
  classifyUpstreamError,
  extractVerificationLink,
  parseQuotaResetMs,
} from "../src/error-diagnostics.js"
import { DEFAULT_HISTORY_TTL_MS, HistoryGc, resolveHistoryTtlMs } from "../src/history-gc.js"
import {
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractToolResultsFromPrompt,
} from "../src/history-sanitizer.js"
import { McpRelayServer, normalizeMcpInputSchema } from "../src/mcp-relay.js"
import { isRe2SafePattern, translateEcmaUnicodeToRe2 } from "../src/mcp-schema.js"
import {
  BUILD_MODE_HINT,
  PLAN_MODE_HINT,
  SessionBridgeManager,
  effectiveAcpMode,
  isAllowedPlanArtifactWrite,
  isReadOnlyAcpPermission,
  mapAcpPermissionAction,
  sanitizeMcpToolName,
} from "../src/session-bridge.js"

describe("buildAgySpawnEnv auto-update guard (#4)", () => {
  test("sets AGY_CLI_DISABLE_AUTO_UPDATE=true by default and preserves explicit overrides", () => {
    const def = buildAgySpawnEnv({ PATH: "/usr/bin" }, "darwin")
    expect(def.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")

    const explicit = buildAgySpawnEnv(
      { PATH: "/usr/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "false" },
      "darwin",
    )
    expect(explicit.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("false")

    const winExplicit = buildAgySpawnEnv(
      { Path: "C:\\Windows", agy_cli_disable_auto_update: "0" },
      "win32",
    )
    expect(winExplicit.agy_cli_disable_auto_update).toBe("0")
    expect(winExplicit.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined()
  })
})

describe("MCP schema sanitization & tool name shortening (#2)", () => {
  test("expands local $ref, flattens allOf, lowers const, and simplifies nullable unions", () => {
    const raw = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: {
        Tag: { type: "string", minLength: 1 },
        Base: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      allOf: [
        { $ref: "#/$defs/Base" },
        {
          type: "object",
          properties: {
            kind: { const: "item" },
            note: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional note" },
            tags: { type: "array", items: { $ref: "#/$defs/Tag" } },
            rawList: { type: "array" },
          },
          required: ["kind"],
        },
      ],
    }

    const out = normalizeMcpInputSchema(raw)
    expect(out.$schema).toBeUndefined()
    expect(out.$defs).toBeUndefined()
    expect(out.type).toBe("object")
    expect(out.required).toEqual(["id", "kind"])
    expect(out.properties.id).toEqual({ type: "string" })
    expect(out.properties.kind).toEqual({ type: "string", enum: ["item"] })
    expect(out.properties.note.type).toEqual(["string", "null"])
    expect(out.properties.tags).toEqual({ type: "array", items: { type: "string", minLength: 1 } })
    expect(Array.isArray(out.properties.rawList.items.anyOf)).toBe(true)
  })

  test("handles recursive $ref without crashing", () => {
    const raw = {
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            child: { $ref: "#/$defs/Node" },
          },
        },
      },
      $ref: "#/$defs/Node",
    }
    const out = normalizeMcpInputSchema(raw)
    expect(out.type).toBe("object")
    expect(out.properties.name).toEqual({ type: "string" })
    expect(out.properties.child.description).toContain("Recursive")
  })

  test("translates ECMA unicode escapes to RE2 and drops non-RE2 patterns into description hints", () => {
    expect(translateEcmaUnicodeToRe2("^\\u0041\\u{1F600}$")).toBe("^\\x{0041}\\x{1F600}$")
    expect(translateEcmaUnicodeToRe2("\\uD83D\\uDE00")).toBe("\\x{1F600}")
    expect(isRe2SafePattern("^[a-z0-9_-]+$")).toBe(true)
    expect(isRe2SafePattern("^(?!bad).*$")).toBe(false)
    expect(isRe2SafePattern("([a-z])\\1")).toBe(false)

    const out = normalizeMcpInputSchema({
      type: "object",
      properties: {
        ok: { type: "string", pattern: "^\\u0041+$" },
        lookahead: { type: "string", pattern: "^(?!admin)[a-z]+$", description: "Username" },
      },
    })
    expect(out.properties.ok.pattern).toBe("^\\x{0041}+$")
    expect(out.properties.lookahead.pattern).toBeUndefined()
    expect(out.properties.lookahead.description).toContain("pattern: ^(?!admin)[a-z]+$")
  })

  test("shortens tool names over 50 chars deterministically and resolves collisions within 50 chars", () => {
    const used = new Set<string>()
    expect(sanitizeMcpToolName("execute", used)).toBe("execute")

    const longA = "mcp__plugin_very_long_namespace_server__operation_alpha_extra_long_name"
    const longB = "mcp__plugin_very_long_namespace_server__operation_beta_extra_long_name"
    const safeA = sanitizeMcpToolName(longA, used)
    const safeB = sanitizeMcpToolName(longB, used)
    expect(safeA.length).toBeLessThanOrEqual(50)
    expect(safeB.length).toBeLessThanOrEqual(50)
    expect(safeA).not.toBe(safeB)

    const dupA = sanitizeMcpToolName(longA, used)
    expect(dupA.length).toBeLessThanOrEqual(50)
    expect(dupA).not.toBe(safeA)
  })
})

describe("Upstream error diagnostics & dynamic quota reset (#3)", () => {
  test("parses Resets in durations accurately", () => {
    expect(parseQuotaResetMs("Resets in 95h50m36s")).toEqual({
      ms: (95 * 3600 + 50 * 60 + 36) * 1000,
      label: "95h50m36s",
    })
    expect(parseQuotaResetMs("Please retry. Resets in 25s.")).toEqual({
      ms: 25_000,
      label: "25s",
    })
    expect(parseQuotaResetMs("Resets in 1d2h")).toEqual({
      ms: (24 + 2) * 3600 * 1000,
      label: "1d2h",
    })
    expect(parseQuotaResetMs("no duration here")).toBeUndefined()
  })

  test("extracts verification links while skipping support.google.com", () => {
    const body =
      'VALIDATION_REQUIRED {"url":"https://support.google.com/antigravity","description":"Learn more"} ' +
      '{"url":"https://accounts.google.com/verify/challenge?id=123\\u0026foo=bar","description":"Verify account"}'
    expect(extractVerificationLink(body)).toBe(
      "https://accounts.google.com/verify/challenge?id=123&foo=bar",
    )
  })

  test("classifies 403 subtypes and pool-specific 429 resets", () => {
    const tos = classifyUpstreamError(
      "PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service.",
      "gemini",
    )
    expect(tos.kind).toBe("tos_disabled")
    expect(tos.isGlobal).toBe(true)

    const lic = classifyUpstreamError(
      "Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501).",
      "gemini",
    )
    expect(lic.kind).toBe("license_refused")
    expect(lic.isGlobal).toBe(true)

    const verify = classifyUpstreamError(
      "Verification Required. Please verify your account in your browser to continue: https://accounts.google.com/verify/abc",
      "claude-gpt",
    )
    expect(verify.kind).toBe("verification_required")
    expect(verify.isGlobal).toBe(true)
    expect(verify.verifyLink).toBe("https://accounts.google.com/verify/abc")
    expect(verify.userMessage).toContain("https://accounts.google.com/verify/abc")

    const thirdParty = classifyUpstreamError(
      "Third-party quota reached. Resets in 20s.: RESOURCE_EXHAUSTED (code 429)",
      "other",
    )
    expect(thirdParty.kind).toBe("quota_exhausted")
    expect(thirdParty.isGlobal).toBe(false)
    expect(thirdParty.bucket).toBe("claude-gpt")
    expect(thirdParty.cooldownMs).toBe(20_000)
    expect(thirdParty.userMessage).toContain("reset in 20s")

    const longIndividual = classifyUpstreamError(
      "Individual quota reached. Resets in 95h50m36s.: RESOURCE_EXHAUSTED (code 429)",
      "other",
    )
    expect(longIndividual.bucket).toBe("gemini")
    expect(longIndividual.cooldownMs).toBe(5 * 60_000) // capped local breaker
    expect(longIndividual.userMessage).toContain("reset in 95h50m36s")

    // Known model bucket stays authoritative (e.g. Claude hitting Individual quota message)
    const claudeQuota = classifyUpstreamError(
      "Individual quota reached. Resets in 30s.: RESOURCE_EXHAUSTED (code 429)",
      "claude-gpt",
    )
    expect(claudeQuota.bucket).toBe("claude-gpt")
    expect(claudeQuota.cooldownMs).toBe(30_000)
  })
})

describe("Non-image attachments & prompt image cap (#5)", () => {
  test("decodes text/JSON attachments inline, stages PDF/audio/video to disk, and enforces image cap", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-att-test-"))
    try {
      const jsonB64 = Buffer.from('{"hello":"world"}', "utf8").toString("base64")
      const pdfBytes = Buffer.from("%PDF-1.4\nfake-pdf-body\n", "utf8")
      const smallImgB64 = Buffer.alloc(1024, 0xaa).toString("base64")
      const bigImgB64 = Buffer.alloc(4096, 0xbb).toString("base64")

      const prompt = [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "Check these files" },
            {
              type: "file" as const,
              filename: "config.json",
              mediaType: "application/json",
              data: `data:application/json;base64,${jsonB64}`,
            },
            {
              type: "file" as const,
              filename: "report.pdf",
              mediaType: "application/pdf",
              data: new Uint8Array(pdfBytes),
            },
            {
              type: "file" as const,
              filename: "ok.png",
              mediaType: "image/png",
              data: smallImgB64,
            },
            {
              type: "file" as const,
              filename: "too-big.png",
              mediaType: "image/png",
              data: bigImgB64,
            },
          ],
        },
      ]

      const blocks = buildThinAcpPromptBlocks(prompt as any, {
        sessionID: "ses_att_1",
        attachmentRootDir: tmpRoot,
        maxImageBytes: 2048,
      })

      expect(blocks[0]).toEqual({ type: "text", text: "Check these files" })
      expect(blocks[1]).toEqual({
        type: "text",
        text: '[Attached file: config.json (application/json)]\n{"hello":"world"}\n[End of attached file]',
      })
      expect(blocks[2].type).toBe("text")
      const pdfText = (blocks[2] as { type: "text"; text: string }).text
      expect(pdfText).toContain("Attached PDF: report.pdf")
      const match = /saved at ([^\s]+\.pdf)\./.exec(pdfText)
      expect(match).not.toBeNull()
      const stagedPath = match![1]
      expect(fs.existsSync(stagedPath)).toBe(true)
      expect(fs.readFileSync(stagedPath)).toEqual(pdfBytes)

      expect(blocks[3]).toEqual({ type: "image", data: smallImgB64, mimeType: "image/png" })
      expect(blocks[4].type).toBe("text")
      expect((blocks[4] as { type: "text"; text: string }).text).toContain("Attached image omitted: too-big.png")

      // Handoff builder shares the same attachment behavior
      const handoff = buildTextOnlyHandoffPromptBlocks(prompt as any, {
        sessionID: "ses_att_1",
        attachmentRootDir: tmpRoot,
        maxImageBytes: 2048,
      })
      expect(handoff.some((b) => b.type === "text" && b.text.includes('{"hello":"world"}'))).toBe(true)

      // Cleanup removes staged files
      cleanupSessionAttachments("ses_att_1", tmpRoot)
      expect(fs.existsSync(stagedPath)).toBe(false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe("Plugin-owned session disk GC (#7)", () => {
  test("prunes only expired plugin-owned sessions while protecting native, held, fresh, and symlinked entries", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-gc-test-"))
    try {
      const agyDir = path.join(tmp, "antigravity-cli")
      const convDir = path.join(agyDir, "conversations")
      const brainDir = path.join(agyDir, "brain")
      fs.mkdirSync(convDir, { recursive: true })
      fs.mkdirSync(brainDir, { recursive: true })

      const makeSession = (id: string, mtimeMs: number) => {
        const db = path.join(convDir, `${id}.db`)
        const wal = path.join(convDir, `${id}.db-wal`)
        const brain = path.join(brainDir, id)
        fs.writeFileSync(db, "db")
        fs.writeFileSync(wal, "wal")
        fs.mkdirSync(brain, { recursive: true })
        fs.writeFileSync(path.join(brain, "log.txt"), "log")
        const t = new Date(mtimeMs)
        fs.utimesSync(db, t, t)
        fs.utimesSync(wal, t, t)
        fs.utimesSync(brain, t, t)
      }

      const now = Date.now()
      const oldTime = now - 10 * 24 * 60 * 60 * 1000
      const freshTime = now - 1000

      makeSession("owned-expired", oldTime)
      makeSession("owned-held", oldTime)
      makeSession("owned-touched-externally", freshTime)
      makeSession("native-untracked", oldTime)

      // Symlink trap: must never follow or delete target outside agyDir
      const outside = path.join(tmp, "outside-secret.txt")
      fs.writeFileSync(outside, "keep")
      fs.symlinkSync(outside, path.join(convDir, "owned-symlink.db"))

      const manifestFile = path.join(tmp, "state", "made-sessions.json")
      const gc = new HistoryGc({
        manifestFile,
        agyDir,
        ttlMs: 7 * 24 * 60 * 60 * 1000,
      })

      await gc.recordSession("owned-expired", oldTime)
      await gc.recordSession("owned-held", oldTime)
      await gc.recordSession("owned-touched-externally", oldTime)
      await gc.recordSession("owned-symlink", oldTime)

      const res = await gc.pruneStaleSessions(() => new Set(["owned-held"]), { now, force: true })
      expect(res.removed).toBe(1)

      // Expired owned session was removed
      expect(fs.existsSync(path.join(convDir, "owned-expired.db"))).toBe(false)
      expect(fs.existsSync(path.join(convDir, "owned-expired.db-wal"))).toBe(false)
      expect(fs.existsSync(path.join(brainDir, "owned-expired"))).toBe(false)

      // Held, externally modified, native untracked, and symlinked entries remain intact
      expect(fs.existsSync(path.join(convDir, "owned-held.db"))).toBe(true)
      expect(fs.existsSync(path.join(convDir, "owned-touched-externally.db"))).toBe(true)
      expect(fs.existsSync(path.join(convDir, "native-untracked.db"))).toBe(true)
      expect(fs.existsSync(outside)).toBe(true)
      expect(fs.lstatSync(path.join(convDir, "owned-symlink.db")).isSymbolicLink()).toBe(true)

      // Immediate delete of owned session works, unowned is refused
      expect(await gc.removeOwnedSession("native-untracked")).toBe("unowned")
      expect(fs.existsSync(path.join(convDir, "native-untracked.db"))).toBe(true)

      expect(await gc.removeOwnedSession("owned-held", new Set(["owned-held"]))).toBe("unowned")
      expect(await gc.removeOwnedSession("owned-held")).toBe("removed")
      expect(fs.existsSync(path.join(convDir, "owned-held.db"))).toBe(false)

      // Default TTL is 30 days; TTL=0 disables GC
      expect(DEFAULT_HISTORY_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000)
      expect(resolveHistoryTtlMs(undefined, {})).toBe(30 * 24 * 60 * 60 * 1000)
      expect(resolveHistoryTtlMs(undefined, { ANTIGRAVITY_ACP_HISTORY_TTL_MS: "0" })).toBe(0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("OpenCode Plan/Build mode synchronization", () => {
  test("effectiveAcpMode overrides to plan for OpenCode plan agent and restores configured mode otherwise", () => {
    expect(effectiveAcpMode("auto", "plan")).toBe("plan")
    expect(effectiveAcpMode("accept-edits", "Plan")).toBe("plan")
    expect(effectiveAcpMode("default", "plan")).toBe("plan")
    expect(effectiveAcpMode("auto", "build")).toBe("auto")
    expect(effectiveAcpMode("accept-edits", "build")).toBe("accept-edits")
    expect(effectiveAcpMode("plan", "build")).toBe("plan")
    expect(effectiveAcpMode("default", undefined)).toBe("default")
  })

  test("isReadOnlyAcpPermission and mapAcpPermissionAction classify tools conservatively", () => {
    expect(isReadOnlyAcpPermission({ toolCallId: "1", name: "read_file", kind: "read" })).toBe(true)
    expect(isReadOnlyAcpPermission({ toolCallId: "2", name: "grep_search", kind: "search" })).toBe(true)
    expect(isReadOnlyAcpPermission({ toolCallId: "3", name: "search_web", kind: "fetch" })).toBe(true)
    expect(isReadOnlyAcpPermission({ toolCallId: "4", name: "write_file", kind: "edit" })).toBe(false)
    expect(isReadOnlyAcpPermission({ toolCallId: "5", name: "edit_file", kind: "edit" })).toBe(false)
    expect(isReadOnlyAcpPermission({ toolCallId: "6", name: "run_command", kind: "execute" })).toBe(false)
    expect(isReadOnlyAcpPermission({ toolCallId: "7", name: "mystery_tool" })).toBe(false)

    expect(mapAcpPermissionAction({ toolCallId: "1", name: "write_file", kind: "edit" })).toBe("edit")
    expect(mapAcpPermissionAction({ toolCallId: "2", name: "run_command", kind: "execute" })).toBe("bash")
    expect(mapAcpPermissionAction({ toolCallId: "3", name: "read_file", kind: "read" })).toBe("read")
    expect(mapAcpPermissionAction({ toolCallId: "4", name: "find_by_name", kind: "search" })).toBe("glob")
    expect(mapAcpPermissionAction({ toolCallId: "5", name: "list_dir", kind: "read" })).toBe("list")
    expect(mapAcpPermissionAction({ toolCallId: "6", name: "grep_search", kind: "search" })).toBe("grep")
    expect(mapAcpPermissionAction({ toolCallId: "7", name: "search_web", kind: "fetch" })).toBe("webfetch")
  })

  test("emits Plan/Build transition hints, hard-denies non-read-only in Plan (2A), and maps actions/resources in Ask mode", async () => {
    const modeCalls: string[] = []
    const promptCalls: any[][] = []
    const permAssertions: Array<{ agent: string; action: string; resources: string[] }> = []
    let permissionHandler: AcpProcessOptions["onPermissionRequest"]
    let updateHandler: AcpProcessOptions["onUpdate"]
    let nextToolCall: any = {
      toolCallId: "tc-1",
      name: "write_file",
      kind: "edit",
      title: "Write file",
      rawInput: { Path: "/repo/foo.ts", Content: "hi" },
    }
    let permissionOutcome: any

    const fakeProc = {
      isClosed: false,
      async initialize() {
        return { protocolVersion: 1 }
      },
      async authenticate() {
        return {}
      },
      async newSession() {
        return { sessionId: "acp-plan-sync" }
      },
      async resumeSession(p: { sessionId: string }) {
        return { sessionId: p.sessionId }
      },
      async setModel() {
        return {}
      },
      async setMode(_sid: string, modeId: string) {
        modeCalls.push(modeId)
        return {}
      },
      async setConfigOption() {
        return {}
      },
      async prompt(sid: string, blocks: any[]) {
        promptCalls.push(blocks)
        if (permissionHandler && nextToolCall) {
          permissionOutcome = await permissionHandler({
            sessionId: sid,
            toolCall: nextToolCall,
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" },
            ],
          })
        }
        updateHandler?.(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done" },
        })
        return { stopReason: "end_turn" }
      },
      notifyCancel() {},
      async cancel() {
        return true
      },
      async closeSession() {
        return {}
      },
      killImmediate() {},
      async dispose() {},
    } as unknown as AcpProcess

    const store = new Map<string, string>()
    const ctx = {
      storage: {
        get: (k: string) => Effect.sync(() => store.get(k) ?? null),
        set: (k: string, v: string) => Effect.sync(() => { store.set(k, v) }),
        remove: (k: string) => Effect.sync(() => { store.delete(k) }),
      },
      session: {
        get: () => Effect.succeed(undefined),
        update: () => Effect.void,
      },
      permission: {
        assert: (req: any) =>
          Effect.tryPromise(async () => {
            permAssertions.push({
              agent: req.agent,
              action: req.action,
              resources: req.resources,
            })
          }),
      },
    } as any

    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      createProc: (opts) => {
        permissionHandler = opts.onPermissionRequest
        updateHandler = opts.onUpdate
        return fakeProc
      },
    })

    const drain = async (stream: ReadableStream<any>) => {
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
    }

    try {
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const userPrompt = (text: string) => [{ role: "user", content: [{ type: "text", text }] }] as any

      // Turn 1: Build mode (default auto) -> NO mode hint injected; auto-approves
      await drain(
        (await lm.doStream({
          prompt: userPrompt("start"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "build" },
        } as any)).stream,
      )
      expect(modeCalls).toEqual(["auto"])
      expect(promptCalls[0].map((b) => b.text)).toEqual(["start"])
      expect(permAssertions.length).toBe(0)
      expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })

      // Turn 2: Switch to Plan mode -> syncs setMode("plan"), prepends PLAN_MODE_HINT, hard-denies write_file (2A)
      await drain(
        (await lm.doStream({
          prompt: userPrompt("let us plan"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "plan" },
        } as any)).stream,
      )
      expect(modeCalls).toEqual(["auto", "plan"])
      expect(promptCalls[1].map((b) => b.text)).toEqual([PLAN_MODE_HINT, "let us plan"])
      expect(permAssertions.length).toBe(0)
      expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "reject_once" })

      // Turn 3: Consecutive Plan turn -> does NOT repeat PLAN_MODE_HINT; read_file passes through to OpenCode permission
      nextToolCall = {
        toolCallId: "tc-2",
        name: "read_file",
        kind: "read",
        title: "Read file",
        rawInput: { Path: "/repo/README.md" },
      }
      await drain(
        (await lm.doStream({
          prompt: userPrompt("check readme"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "plan" },
        } as any)).stream,
      )
      expect(promptCalls[2].map((b) => b.text)).toEqual(["check readme"])
      expect(permAssertions).toEqual([
        { agent: "plan", action: "read", resources: ["/repo/README.md"] },
      ])
      expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })

      // Turn 4: Switch back to Build mode -> restores setMode("auto"), prepends BUILD_MODE_HINT
      nextToolCall = {
        toolCallId: "tc-3",
        name: "write_file",
        kind: "edit",
        title: "Write file",
        rawInput: { Path: "/repo/foo.ts" },
      }
      await drain(
        (await lm.doStream({
          prompt: userPrompt("implement now"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "build" },
        } as any)).stream,
      )
      expect(modeCalls).toEqual(["auto", "plan", "auto"])
      expect(promptCalls[3].map((b) => b.text)).toEqual([BUILD_MODE_HINT, "implement now"])
      expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })

      // Turn 5: Default (Ask) mode in Build -> maps write_file to OpenCode action "edit" with real Path resource
      await bridge.setMode("ses-plan", "default")
      await drain(
        (await lm.doStream({
          prompt: userPrompt("edit with ask"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "build" },
        } as any)).stream,
      )
      expect(permAssertions.at(-1)).toEqual({
        agent: "build",
        action: "edit",
        resources: ["/repo/foo.ts"],
      })

      // Turn 6: Explicit /plan slash command still receives PLAN_MODE_HINT on Build -> Plan transition
      // so OpenCode's no-plan-file-unless-requested rule takes precedence over agy's /plan artifact macro
      await drain(
        (await lm.doStream({
          prompt: userPrompt("/plan design next step"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "plan" },
        } as any)).stream,
      )
      expect(promptCalls[5].map((b) => b.text)).toEqual([PLAN_MODE_HINT, "/plan design next step"])
      expect(PLAN_MODE_HINT).toContain("Output your plan directly in your final response")

      // Turn 7: Plan mode allows .md writes inside .opencode/plans/ while still denying workspace files
      nextToolCall = {
        toolCallId: "tc-plan-md",
        name: "write_file",
        kind: "edit",
        title: "Write plan",
        rawInput: { Path: "/tmp/.opencode/plans/design.md" },
      }
      await drain(
        (await lm.doStream({
          prompt: userPrompt("save plan"),
          headers: { "x-opencode-session-id": "ses-plan", "x-opencode-agent": "plan" },
        } as any)).stream,
      )
      expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("isAllowedPlanArtifactWrite strictly limits Plan writes to verified Antigravity and OpenCode plan dirs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-plan-allow-"))
    try {
      const home = path.join(tmp, "home")
      const cwd = path.join(tmp, "repo")
      const agyDir = path.join(home, ".gemini", "antigravity-cli")
      const brainConv = path.join(agyDir, "brain", "conv-1")
      const appBrain = path.join(home, ".gemini", "antigravity", "brain", "conv-2")
      const plansDir = path.join(cwd, ".opencode", "plans")
      const globalPlanDir = path.join(home, ".opencode", "plan")
      const xdgData = path.join(tmp, "xdg-data")
      fs.mkdirSync(brainConv, { recursive: true })
      fs.mkdirSync(appBrain, { recursive: true })
      fs.mkdirSync(plansDir, { recursive: true })
      fs.mkdirSync(globalPlanDir, { recursive: true })
      fs.mkdirSync(xdgData, { recursive: true })

      // Allowed: Antigravity CLI/App brain, project .opencode/plans & plan, global ~/.opencode/plan(s) & XDG data plans
      for (const allowedPath of [
        path.join(brainConv, "implementation_plan.md"),
        path.join(appBrain, "walkthrough.md"),
        path.join(plansDir, "sub", "plan.MD"),
        path.join(cwd, ".opencode", "plan", "roadmap.md"),
        path.join(globalPlanDir, "opencode-sidecar.md"),
        path.join(home, ".opencode", "plans", "global-plan.md"),
        path.join(home, ".local", "share", "opencode", "plans", "default-xdg.md"),
      ]) {
        expect(
          isAllowedPlanArtifactWrite(
            {
              toolCallId: "ok",
              name: "write_file",
              kind: "edit",
              rawInput: { Path: allowedPath },
            },
            cwd,
            agyDir,
            {},
            home,
          ),
        ).toBe(true)
      }

      // Allowed: custom XDG_DATA_HOME/opencode/plans/
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "xdg",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(xdgData, "opencode", "plans", "custom.md") },
          },
          cwd,
          agyDir,
          { XDG_DATA_HOME: xdgData },
          home,
        ),
      ).toBe(true)

      // Denied: workspace TODO.md / plan.md / code files
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "3",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(cwd, "TODO.md") },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "4",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(cwd, "plan.md") },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)

      // Denied: non-.md inside allowed dir, path traversal, shell command
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "5",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(plansDir, "run.sh") },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "6",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(plansDir, "..", "..", "README.md") },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "7",
            name: "run_command",
            kind: "execute",
            rawInput: { Path: path.join(plansDir, "plan.md"), CommandLine: "echo hi" },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)

      // Denied: symlink escape from inside .opencode/plans/ to workspace file
      const outside = path.join(cwd, "README.md")
      fs.writeFileSync(outside, "real")
      const symlinkFile = path.join(plansDir, "escape.md")
      fs.symlinkSync(outside, symlinkFile)
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "8",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: symlinkFile },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)

      // Denied: symlinked subdir escape
      const symlinkSub = path.join(plansDir, "linked")
      fs.symlinkSync(cwd, symlinkSub)
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "9",
            name: "write_file",
            kind: "edit",
            rawInput: { Path: path.join(symlinkSub, "TODO.md") },
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)

      // Denied: mixed batch locations where one path escapes
      expect(
        isAllowedPlanArtifactWrite(
          {
            toolCallId: "10",
            name: "edit_file",
            kind: "edit",
            locations: [
              { path: path.join(plansDir, "ok.md") },
              { path: path.join(cwd, "TODO.md") },
            ],
          },
          cwd,
          agyDir,
          {},
          home,
        ),
      ).toBe(false)

      // Mode hints end with blank line separator
      expect(PLAN_MODE_HINT.endsWith("\n\n")).toBe(true)
      expect(BUILD_MODE_HINT.endsWith("\n\n")).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("oc MCP relay multimodal image & attachment passthrough", () => {
  const TINY_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const JPEG_B64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRof"

  test("preserves image-data, image file-data (incl. /9j/ JPEG), and data-URI image-url as MCP image blocks", () => {
    const prompt: any = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-img-1",
            toolName: "execute",
            output: {
              type: "content",
              value: [
                { type: "text", text: "AX tree line 1" },
                { type: "text", text: "AX tree line 2" },
                { type: "image-data", data: TINY_PNG_B64, mediaType: "IMAGE/PNG; charset=binary" },
                { type: "file-data", data: JPEG_B64, mediaType: "image/jpeg", filename: "shot.jpg" },
                { type: "image-url", url: `data:image/webp;base64,${TINY_PNG_B64}` },
                { type: "image-url", url: "https://example.com/remote.png" },
              ],
            },
          },
        ],
      },
    ]

    const extracted = extractToolResultsFromPrompt(prompt, new Set(["call-img-1"]))
    const res = extracted.get("call-img-1")
    expect(res).toBeDefined()
    expect(res!.isError).toBe(false)
    expect(res!.content).toEqual([
      { type: "text", text: "AX tree line 1\nAX tree line 2" },
      { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
      { type: "image", data: JPEG_B64, mimeType: "image/jpeg" },
      { type: "image", data: TINY_PNG_B64, mimeType: "image/webp" },
      { type: "text", text: "[Attachment URL: https://example.com/remote.png]" },
    ])
    // Plain-text summary must not dump raw base64
    expect(res!.text).toContain("AX tree line 1")
    expect(res!.text).toContain("[Image image/png]")
    expect(res!.text).toContain("[Image image/jpeg: shot.jpg]")
    expect(res!.text).not.toContain(TINY_PNG_B64)
  })

  test("rejects filesystem paths / invalid base64 in image-data and enforces image budget with disk staging", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-relay-img-"))
    try {
      const prompt: any = [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-edge",
              toolName: "execute",
              output: {
                type: "content",
                value: [
                  { type: "image-data", data: "/tmp/not-base64.png", mediaType: "image/png" },
                  { type: "image-data", data: TINY_PNG_B64, mediaType: "image/png" },
                  {
                    type: "file-data",
                    data: Buffer.from("hello tool text").toString("base64"),
                    mediaType: "text/plain",
                    filename: "log.txt",
                  },
                  {
                    type: "file-data",
                    data: Buffer.from("%PDF-1.4\n%fake\n").toString("base64"),
                    mediaType: "application/pdf",
                    filename: "report.pdf",
                  },
                ],
              },
            },
          ],
        },
      ]

      // Tiny budget (10 bytes) forces TINY_PNG_B64 (~67 bytes) to stage to disk
      const extracted = extractToolResultsFromPrompt(prompt, new Set(["call-edge"]), {
        sessionID: "ses-img-test",
        attachmentRootDir: tmpRoot,
        maxImageBytes: 10,
      })
      const res = extracted.get("call-edge")!
      expect(res.content).toHaveLength(1)
      expect(res.content[0].type).toBe("text")
      const combined = (res.content[0] as { type: "text"; text: string }).text
      expect(combined).toContain("[Attachment image/png]")
      expect(combined).toContain("exceeds")
      expect(combined).toContain(".png")
      expect(combined).toContain("hello tool text")
      expect(combined).toContain("[Attached PDF: report.pdf (application/pdf) saved at ")
      expect(combined).toContain(".pdf")

      // Verify staged files actually exist on disk and clean up properly
      const sessionDir = path.join(tmpRoot, "ses-img-test")
      const files = fs.readdirSync(sessionDir)
      expect(files.some((f) => f.endsWith(".png"))).toBe(true)
      expect(files.some((f) => f.endsWith(".pdf"))).toBe(true)
      cleanupSessionAttachments("ses-img-test", tmpRoot)
      expect(fs.existsSync(sessionDir)).toBe(false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test("McpRelayServer returns MCP image content blocks verbatim from callTool", async () => {
    const relay = new McpRelayServer({
      getTools: () => [
        {
          name: "execute",
          description: "Run JS",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      callTool: async () => ({
        content: [
          { type: "text", text: "Captured window" },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
        ],
      }),
    })
    try {
      await relay.start()
      const resp = await fetch(relay.urlForSession("img-s1"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${relay.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "return 1" } },
        }),
      })
      expect(resp.status).toBe(200)
      const json = (await resp.json()) as any
      expect(json.result).toEqual({
        content: [
          { type: "text", text: "Captured window" },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
        ],
      })
    } finally {
      await relay.stop()
    }
  })

  test("SessionBridgeManager relays multimodal image tool-results back to pending oc MCP calls", async () => {
    let settlePrompt!: (v: any) => void
    const promptDone = new Promise<any>((resolve) => {
      settlePrompt = resolve
    })
    const mockCtx: any = {
      session: {
        get: () => Effect.succeed({ id: "img-bridge-s1", title: "Test", directory: "/tmp" }),
        update: () => Effect.succeed(undefined),
        messages: () => Effect.succeed([]),
      },
      storage: {
        get: () => Effect.succeed(undefined),
        set: () => Effect.succeed(undefined),
      },
      permission: {
        assert: () => Effect.succeed(undefined),
      },
      toast: () => Effect.succeed(undefined),
      log: {
        debug: () => Effect.succeed(undefined),
        info: () => Effect.succeed(undefined),
        warn: () => Effect.succeed(undefined),
        error: () => Effect.succeed(undefined),
      },
    }
    const bridge = new SessionBridgeManager(mockCtx, "/tmp/acp-img-test", undefined, {
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-img-1" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          dispose: async () => {},
          prompt: () => promptDone,
        }) as any,
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "img-bridge-s1" }
    const user = { role: "user", content: [{ type: "text", text: "Screenshot Finder" }] }

    const readStream = async (stream: ReadableStream<any>) => {
      const reader = stream.getReader()
      const parts: any[] = []
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value)
      }
      return parts
    }

    try {
      const firstStream = (await lm.doStream({ prompt: [user], headers } as any)).stream
      const session = (bridge as any).sessions.get("img-bridge-s1")
      const turn = session.activeTurn
      const pendingCall = (bridge as any).handleIncomingMcpCall(
        "img-bridge-s1",
        "execute",
        { code: "return await tools['open-computer-use'].get_app_state({ app: 'Finder' })" },
        new AbortController().signal,
      )
      ;(bridge as any).tryFlushToolCalls(session, turn)
      const firstParts = await readStream(firstStream)
      const call = firstParts.find((p) => p.type === "tool-call")
      expect(call).toBeDefined()

      const continuationStream = (
        await lm.doStream({
          prompt: [
            user,
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: call.toolCallId,
                  toolName: "execute",
                  output: {
                    type: "content",
                    value: [
                      { type: "text", text: "Finder AX tree" },
                      { type: "image-data", data: TINY_PNG_B64, mediaType: "image/png" },
                    ],
                  },
                },
              ],
            },
          ],
          headers,
        } as any)
      ).stream

      const mcpResult = await pendingCall
      expect(mcpResult.isError).toBe(false)
      expect(mcpResult.content).toHaveLength(3)
      expect(mcpResult.content[0]).toEqual({ type: "text", text: "Finder AX tree" })
      expect(mcpResult.content[1]).toEqual({
        type: "image",
        data: TINY_PNG_B64,
        mimeType: "image/png",
      })
      expect(mcpResult.content[2].type).toBe("text")
      const hintText = (mcpResult.content[2] as { type: "text"; text: string }).text
      expect(hintText).toContain("saved at ")
      expect(hintText).toContain("read_file")
      const pathMatch = /saved at ([^\s]+?)\. If the inline/.exec(hintText)
      expect(pathMatch).not.toBeNull()
      expect(fs.existsSync(pathMatch![1])).toBe(true)

      settlePrompt({ stopReason: "end_turn" })
      const finalParts = await readStream(continuationStream)
      expect(finalParts.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
      cleanupSessionAttachments("img-bridge-s1")
    }
  })

  test("extractToolResultsFromPrompt lifts trailing synthetic user file attachments after tool-result", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-relay-trailing-"))
    try {
      const prompt: any = [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-split-1",
              toolName: "execute",
              output: { type: "text", value: "App=Ghostty AX tree" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "file",
              data: `data:image/jpeg;base64,${JPEG_B64}`,
              mediaType: "image/jpeg",
            },
          ],
        },
      ]

      const extracted = extractToolResultsFromPrompt(prompt, new Set(["call-split-1"]), {
        sessionID: "ses-split-test",
        attachmentRootDir: tmpRoot,
      })
      const res = extracted.get("call-split-1")!
      expect(res.content[0]).toEqual({ type: "text", text: "App=Ghostty AX tree" })
      expect(res.content[1]).toEqual({
        type: "image",
        data: JPEG_B64,
        mimeType: "image/jpeg",
      })
      expect(res.content[2].type).toBe("text")
      expect((res.content[2] as { type: "text"; text: string }).text).toContain(".jpg")
      expect((res.content[2] as { type: "text"; text: string }).text).toContain("read_file")
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
