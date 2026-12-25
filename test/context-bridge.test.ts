import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import {
  BRIDGED_CONTEXT_CLOSE_TAG,
  BRIDGED_CONTEXT_OPEN_TAG,
  BRIDGED_CONTEXT_UPDATE_OPEN_TAG,
  buildContextHashMap,
  extractBridgedContext,
  formatDeltaBridgedContext,
  formatFullBridgedContext,
  isBridgedContextPollutedTitle,
  summarizeCodeModeCatalog,
} from "../src/context-bridge.js"
import { ACP_PROVIDER_ID, UNSAFE_INTERNAL_SIGNATURE } from "../src/history-sanitizer.js"
import plugin from "../src/index.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const SAMPLE_CODEMODE_TEXT = `# Code Mode

The tools and namespaces below, and \`search\`, cannot be called directly: they only work as JavaScript inside \`execute\`.

- search(query: string | {
  query?: string,
  namespace?: string,
  limit?: number,
  offset?: number,
}): {
  items: Array<{
    path: string,
    description: string,
    signature: string,
  }>,
  remaining: number,
}

- tools.generate_image({
  /**
   * ${"Very verbose JSDoc ".repeat(80)}
   */
  prompt: string,
  aspect?: string,
}): Promise<string> // Generate or edit images
  // Trailing verbose comment line 1
  // Trailing verbose comment line 2

- tools.generate_video({
  /**
   * ${"Another verbose JSDoc ".repeat(80)}
   */
  prompt: string,
}): Promise<string> // Generate short videos

Other tools (look up the signature with \`search(...)\` before calling):

- tools.classify // Fast classifier
- alphaxiv
- automation // Schedule recurring or one-off jobs (cron jobs, timers, reminders)
- browse
- chrome-devtools
- cloudflare
- garmin
- notion
- opencode // Tools for managing OpenCode itself

  - tools.opencode.session.move({
      sessionID?: string,
      directory: string,
    }): Promise<void>

  - tools.opencode.worktree_create({
      name: string,
    }): Promise<string>
`

function makeSystemParts(entries: Array<{ key: string; text: string }>) {
  return [
    {
      text: "You are an AI agent running in OpenCode, a coding agent harness. NEVER forward this boilerplate.",
    },
    {
      text: entries.map((e) => e.text).join("\n\n"),
      metadata: {
        experimental: {
          instructions: entries,
        },
      },
    },
  ]
}

async function drain(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

describe("Selective OpenCode Context Bridge (unit)", () => {
  test("summarizeCodeModeCatalog strips opencode namespace, compacts schemas, and extracts namespaces", () => {
    const res = summarizeCodeModeCatalog(SAMPLE_CODEMODE_TEXT)
    expect(res.namespaces).toEqual([
      "alphaxiv",
      "automation",
      "browse",
      "chrome-devtools",
      "cloudflare",
      "garmin",
      "notion",
    ])
    expect(res.text).toContain("- tools.generate_image(...) // Generate or edit images")
    expect(res.text).toContain("- tools.generate_video(...) // Generate short videos")
    expect(res.text).toContain("- tools.classify // Fast classifier")
    expect(res.text).toContain("- garmin")
    expect(res.text).toContain("- notion")
    expect(res.text).not.toContain("Very verbose JSDoc")
    expect(res.text).not.toContain("Another verbose JSDoc")
    expect(res.text).not.toContain("opencode")
    expect(UNSAFE_INTERNAL_SIGNATURE.test(res.text)).toBe(false)
    expect(res.text.length).toBeLessThan(1_500)
  })

  test("extractBridgedContext keeps only AGENTS.md, Code Mode/MCP guidance, and api/* entries", () => {
    const system = makeSystemParts([
      { key: "core/instructions", text: "Global AGENTS.md: Always pass instructions_version 0.0.6." },
      { key: "core/cwd-instructions", text: "Repo AGENTS.md: Run bun test before pushing." },
      { key: "core/codemode", text: SAMPLE_CODEMODE_TEXT },
      { key: "core/mcp-guidance", text: "Notion holds docs, notes, wikis, and projects." },
      { key: "api/notion-sync", text: "Notion context is stale. Read the Agent Operating Guide." },
      { key: "core/skill-guidance", text: "SHOULD_BE_EXCLUDED_SKILLS" },
      { key: "core/agent", text: "SHOULD_BE_EXCLUDED_AGENT_PROMPT" },
      { key: "core/date", text: "Fri Dec 25 2026" },
      { key: "core/environment", text: "<env>Working directory: /Users/dean</env>" },
      { key: "core/temp-dir", text: "/tmp/opencode" },
    ])

    const snap = extractBridgedContext(system, { codeModeEnabled: true })
    expect(snap.sections.map((s) => s.key)).toEqual([
      "core/instructions",
      "core/cwd-instructions",
      "api/notion-sync",
      "core/codemode",
      "core/mcp-guidance",
    ])
    expect(snap.codeModeNamespaces).toContain("garmin")
    expect(snap.codeModeNamespaces).toContain("notion")

    const full = formatFullBridgedContext(snap)
    expect(full).toBeDefined()
    expect(full!).toContain(BRIDGED_CONTEXT_OPEN_TAG)
    expect(full!).toContain(BRIDGED_CONTEXT_CLOSE_TAG)
    expect(full!).toContain("instructions_version 0.0.6")
    expect(full!).toContain("Repo AGENTS.md")
    expect(full!).toContain("Notion context is stale")
    expect(full!).toContain("Notion holds docs, notes, wikis")
    expect(full!).not.toContain("NEVER forward this boilerplate")
    expect(full!).not.toContain("SHOULD_BE_EXCLUDED_SKILLS")
    expect(full!).not.toContain("SHOULD_BE_EXCLUDED_AGENT_PROMPT")
    expect(UNSAFE_INTERNAL_SIGNATURE.test(full!)).toBe(false)
  })

  test("Pure ACP (codeModeEnabled: false) omits core/codemode and core/mcp-guidance but keeps AGENTS.md and api/*", () => {
    const system = makeSystemParts([
      { key: "core/instructions", text: "Global AGENTS.md rule" },
      { key: "core/codemode", text: SAMPLE_CODEMODE_TEXT },
      { key: "core/mcp-guidance", text: "MCP server guidance" },
      { key: "api/notion-sync", text: "Notion context is stale" },
    ])

    const snap = extractBridgedContext(system, { codeModeEnabled: false })
    expect(snap.sections.map((s) => s.key)).toEqual(["core/instructions", "api/notion-sync"])
    expect(snap.codeModeNamespaces).toEqual([])
  })

  test("formatFullBridgedContext enforces priority budget (AGENTS.md & api/* preserved over large MCP guidance)", () => {
    const system = makeSystemParts([
      { key: "core/instructions", text: "KEEP_AGENTS_RULE" },
      { key: "api/notion-sync", text: "KEEP_PLUGIN_NOTICE" },
      { key: "core/mcp-guidance", text: "M".repeat(5_000) },
    ])
    const snap = extractBridgedContext(system, { codeModeEnabled: true })
    const formatted = formatFullBridgedContext(snap, { maxChars: 1_200 })
    expect(formatted).toBeDefined()
    expect(formatted!.length).toBeLessThanOrEqual(1_200)
    expect(formatted!).toContain("KEEP_AGENTS_RULE")
    expect(formatted!).toContain("KEEP_PLUGIN_NOTICE")
    expect(formatted!).toContain("[truncated")
  })

  test("formatDeltaBridgedContext returns undefined when unchanged, emits only changed/cleared sections", () => {
    const initial = extractBridgedContext(
      makeSystemParts([
        { key: "core/instructions", text: "AGENTS v1" },
        { key: "api/notion-sync", text: "Notion context is stale." },
        { key: "core/mcp-guidance", text: "MCP v1" },
      ]),
    )
    const hashes = buildContextHashMap(initial)

    // Unchanged -> undefined
    expect(formatDeltaBridgedContext(initial, hashes)).toBeUndefined()

    // Plugin notice updated -> delta contains only api/notion-sync
    const updated = extractBridgedContext(
      makeSystemParts([
        { key: "core/instructions", text: "AGENTS v1" },
        { key: "api/notion-sync", text: "Local config changed. Run /save-context." },
        { key: "core/mcp-guidance", text: "MCP v1" },
      ]),
    )
    const delta = formatDeltaBridgedContext(updated, hashes)
    expect(delta).toBeDefined()
    expect(delta!).toContain(BRIDGED_CONTEXT_UPDATE_OPEN_TAG)
    expect(delta!).toContain("Local config changed. Run /save-context.")
    expect(delta!).not.toContain("AGENTS v1")
    expect(delta!).not.toContain("MCP v1")

    // Plugin notice cleared -> delta reports Cleared
    const cleared = extractBridgedContext(
      makeSystemParts([
        { key: "core/instructions", text: "AGENTS v1" },
        { key: "core/mcp-guidance", text: "MCP v1" },
      ]),
    )
    const clearedDelta = formatDeltaBridgedContext(cleared, buildContextHashMap(updated))
    expect(clearedDelta).toBeDefined()
    expect(clearedDelta!).toContain("Cleared: Plugin Notice (notion-sync)")
  })

  test("ANTIGRAVITY_ACP_CONTEXT_BRIDGE=off disables both full and delta formatting", () => {
    const snap = extractBridgedContext(
      makeSystemParts([{ key: "core/instructions", text: "AGENTS rule" }]),
    )
    expect(formatFullBridgedContext(snap, { env: { ANTIGRAVITY_ACP_CONTEXT_BRIDGE: "off" } })).toBeUndefined()
    expect(
      formatDeltaBridgedContext(snap, {}, { env: { ANTIGRAVITY_ACP_CONTEXT_BRIDGE: "off" } }),
    ).toBeUndefined()
  })

  test("isBridgedContextPollutedTitle blocks context-hijacked titles while allowing genuine matching topics", () => {
    const snap = extractBridgedContext(
      makeSystemParts([
        { key: "core/instructions", text: "# Notion context system\nAGENTS.md rules" },
      ]),
    )
    expect(
      isBridgedContextPollutedTitle(
        "Configure Notion context system and AGENTS.md",
        "Fix a macOS shortcut shell script error",
        snap,
      ),
    ).toBe(true)
    expect(
      isBridgedContextPollutedTitle(
        "Fix macOS Shortcut Shell Script Error",
        "Fix a macOS shortcut shell script error",
        snap,
      ),
    ).toBe(false)
    expect(
      isBridgedContextPollutedTitle(
        "Update Notion context system in AGENTS.md",
        "Please update my AGENTS.md Notion rules",
        snap,
      ),
    ).toBe(false)
  })
})

describe("Selective OpenCode Context Bridge (SessionBridgeManager integration)", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  function makeBridge(opts?: {
    store?: Map<string, unknown>
    failFirstPrompt?: boolean
    resumeResult?: any
  }) {
    const store = opts?.store ?? new Map<string, unknown>()
    const prompts: Array<{ sid: string; texts: string[] }> = []
    let failOnce = opts?.failFirstPrompt ?? false
    let sessionSeq = 0

    const ctx: any = {
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/ctx-bridge-test" } }),
        update: () => Effect.void,
      },
      permission: { assert: () => Effect.void },
    }

    const bridge = new SessionBridgeManager(ctx, "/tmp/ctx-bridge-test", undefined, {
      readPreamble: () => undefined,
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-ctx-${++sessionSeq}` }),
          resumeSession: async () => opts?.resumeResult ?? {},
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async (sid: string, blocks: any[]) => {
            prompts.push({
              sid,
              texts: blocks.filter((b) => b.type === "text").map((b) => b.text),
            })
            if (failOnce) {
              failOnce = false
              throw new Error("transient network glitch")
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    const send = async (
      sessionID: string,
      text: string,
      extraHeaders?: Record<string, string>,
    ) => {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers: { "x-opencode-session-id": sessionID, ...extraHeaders },
      } as any)
      return drain(res.stream)
    }

    return { bridge, store, prompts, send }
  }

  test("Turn 1 delivers full context, Turn 2 unchanged adds 0 blocks, mid-session change delivers delta only", async () => {
    const { bridge, store, prompts, send } = makeBridge()
    try {
      const snapV1 = extractBridgedContext(
        makeSystemParts([
          { key: "core/instructions", text: "Rule: never publish release without ask." },
          { key: "core/codemode", text: SAMPLE_CODEMODE_TEXT },
          { key: "api/notion-sync", text: "Notion context is stale." },
        ]),
      )
      bridge.updateContextSnapshot("ses-ctx-1", {
        systemText: "",
        bridgedContext: snapV1,
        agent: "build",
        tools: {},
      })

      // Turn 1: full context appended AFTER user's message so agy's auto-titler sees the user's request first
      await send("ses-ctx-1", "hello turn 1")
      expect(prompts[0].texts).toHaveLength(2)
      expect(prompts[0].texts[0]).toBe("hello turn 1")
      expect(prompts[0].texts[1]).toContain(BRIDGED_CONTEXT_OPEN_TAG)
      expect(prompts[0].texts[1]).toContain("never publish release without ask")
      expect(prompts[0].texts[1]).toContain("Notion context is stale")
      expect(store.get("antigravity-acp:ctx-bridge:ses-ctx-1")).toBeDefined()

      // Turn 2: unchanged -> zero extra blocks
      await send("ses-ctx-1", "hello turn 2")
      expect(prompts[1].texts).toEqual(["hello turn 2"])

      // Turn 3: api/notion-sync updates -> compact delta appended after user's message
      const snapV2 = extractBridgedContext(
        makeSystemParts([
          { key: "core/instructions", text: "Rule: never publish release without ask." },
          { key: "core/codemode", text: SAMPLE_CODEMODE_TEXT },
          { key: "api/notion-sync", text: "Local config changed. Mention /save-context." },
        ]),
      )
      bridge.updateContextSnapshot("ses-ctx-1", {
        systemText: "",
        bridgedContext: snapV2,
        agent: "build",
        tools: {},
      })
      await send("ses-ctx-1", "hello turn 3")
      expect(prompts[2].texts).toHaveLength(2)
      expect(prompts[2].texts[0]).toBe("hello turn 3")
      expect(prompts[2].texts[1]).toContain(BRIDGED_CONTEXT_UPDATE_OPEN_TAG)
      expect(prompts[2].texts[1]).toContain("Mention /save-context")
      expect(prompts[2].texts[1]).not.toContain("never publish release without ask")

      // Turn 4: unchanged after delta -> zero extra blocks
      await send("ses-ctx-1", "hello turn 4")
      expect(prompts[3].texts).toEqual(["hello turn 4"])

      // Auxiliary request (generate) never gets bridged context
      await send("ses-ctx-1", "summarize this", { "x-opencode-request-kind": "generate" })
      expect(prompts[4].texts).toEqual(["summarize this"])

      // resetSession removes persisted context-bridge storage key
      await bridge.resetSession("ses-ctx-1")
      expect(store.has("antigravity-acp:ctx-bridge:ses-ctx-1")).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("failed Turn 1 rolls back delivery state so retry still delivers full bridged context", async () => {
    const { bridge, prompts, send } = makeBridge({ failFirstPrompt: true })
    try {
      const snap = extractBridgedContext(
        makeSystemParts([{ key: "core/instructions", text: "Important AGENTS rule" }]),
      )
      bridge.updateContextSnapshot("ses-ctx-retry", {
        systemText: "",
        bridgedContext: snap,
        agent: "build",
        tools: {},
      })

      await send("ses-ctx-retry", "first attempt")
      expect(prompts[0].texts[0]).toBe("first attempt")
      expect(prompts[0].texts[1]).toContain(BRIDGED_CONTEXT_OPEN_TAG)

      // Retry after transient error must still deliver full context
      await send("ses-ctx-retry", "second attempt")
      expect(prompts[1].texts[0]).toBe("second attempt")
      expect(prompts[1].texts[1]).toContain(BRIDGED_CONTEXT_OPEN_TAG)

      // Turn 3 after settled Turn 2 sends no duplicate context
      await send("ses-ctx-retry", "third attempt")
      expect(prompts[2].texts).toEqual(["third attempt"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("resumed session restores persisted context hashes and avoids redundant full re-injection", async () => {
    const snapV1 = extractBridgedContext(
      makeSystemParts([
        { key: "core/instructions", text: "Persisted AGENTS rule" },
        { key: "api/notion-sync", text: "Status A" },
      ]),
    )
    const store = new Map<string, unknown>([
      ["antigravity-acp:session:ses-ctx-resume", "acp-existing"],
      ["antigravity-acp:preamble:ses-ctx-resume", "acp-existing"],
      [
        "antigravity-acp:ctx-bridge:ses-ctx-resume",
        { acpSessionId: "acp-existing", hashes: buildContextHashMap(snapV1) },
      ],
    ])
    const { bridge, prompts, send } = makeBridge({ store, resumeResult: {} })
    try {
      bridge.updateContextSnapshot("ses-ctx-resume", {
        systemText: "",
        bridgedContext: snapV1,
        agent: "build",
        tools: {},
      })
      // Unchanged on resume -> no redundant injection
      await send("ses-ctx-resume", "resume unchanged")
      expect(prompts[0].texts).toEqual(["resume unchanged"])

      // Changed notice -> delta only
      const snapV2 = extractBridgedContext(
        makeSystemParts([
          { key: "core/instructions", text: "Persisted AGENTS rule" },
          { key: "api/notion-sync", text: "Status B" },
        ]),
      )
      bridge.updateContextSnapshot("ses-ctx-resume", {
        systemText: "",
        bridgedContext: snapV2,
        agent: "build",
        tools: {},
      })
      await send("ses-ctx-resume", "resume changed")
      expect(prompts[1].texts[0]).toBe("resume changed")
      expect(prompts[1].texts[1]).toContain(BRIDGED_CONTEXT_UPDATE_OPEN_TAG)
      expect(prompts[1].texts[1]).toContain("Status B")
      expect(prompts[1].texts[1]).not.toContain("Persisted AGENTS rule")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("session_info_update drops polluted bridged-context titles and accepts clean titles", async () => {
    const updatedTitles: string[] = []
    let onUpdateCb: ((sid: string, update: any) => void) | undefined
    const ctx: any = {
      storage: {
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        remove: () => Effect.void,
      },
      session: {
        get: () =>
          Effect.succeed({
            title: "Fix macOS shortcut shell issue",
            location: { directory: "/tmp/ctx-title-test" },
          }),
        update: ({ title }: { title: string }) =>
          Effect.sync(() => void updatedTitles.push(title)),
      },
      permission: { assert: () => Effect.void },
    }
    const bridge = new SessionBridgeManager(ctx, "/tmp/ctx-title-test", undefined, {
      readPreamble: () => undefined,
      createProc: (opts) => {
        onUpdateCb = opts.onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-title-1" }),
          resumeSession: async () => ({}),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async (sid: string) => {
            onUpdateCb?.(sid, {
              sessionUpdate: "session_info_update",
              title: "Configure Notion context system and AGENTS.md",
            })
            await new Promise((r) => setTimeout(r, 10))
            onUpdateCb?.(sid, {
              sessionUpdate: "session_info_update",
              title: "Fix macOS Shortcut Shell Error",
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })
    try {
      bridge.recordFallbackTitle("ses-title-guard", "Fix macOS shortcut shell issue")
      bridge.updateContextSnapshot("ses-title-guard", {
        systemText: "",
        bridgedContext: extractBridgedContext(
          makeSystemParts([
            { key: "core/instructions", text: "# Notion context system\nAGENTS.md rules" },
          ]),
        ),
        agent: "build",
        tools: {},
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await drain(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Fix macOS shortcut shell issue" }] }],
            headers: { "x-opencode-session-id": "ses-title-guard" },
          } as any)
        ).stream,
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(updatedTitles).toEqual(["Fix macOS Shortcut Shell Error"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("plugin context hook extracts bridged context while still clearing input.system to []", async () => {
    const regs: Array<{ name: string; fn: (input: any) => any }> = []
    const ctx: any = {
      location: { directory: "/tmp/ctx-hook-test" },
      storage: {
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        remove: () => Effect.void,
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/ctx-hook-test" } }),
        update: () => Effect.void,
        hook: (name: string, fn: any) => (regs.push({ name, fn }), Effect.void),
      },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      rpc: { register: () => Effect.void },
      event: { subscribe: () => Stream.empty },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          const contextHook = regs.find((r) => r.name === "context")!
          const input: any = {
            sessionID: "ses-hook",
            agent: "build",
            model: { providerID: ACP_PROVIDER_ID },
            messages: [],
            system: makeSystemParts([{ key: "core/instructions", text: "Hook AGENTS rule" }]),
            tools: {},
          }
          yield* contextHook.fn(input)
          expect(input.system).toEqual([])
        }),
      ),
    )
  })
})
