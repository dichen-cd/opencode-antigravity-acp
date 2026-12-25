import crypto from "node:crypto"
import {
  stripInternalOpencodeNamespace,
  stripUnsafeInternalLines,
} from "./history-sanitizer.js"

export const DEFAULT_MAX_BRIDGED_CONTEXT_CHARS = 24_000
export const DEFAULT_MAX_DELTA_CONTEXT_CHARS = 8_000
export const BRIDGED_CONTEXT_OPEN_TAG = "<opencode_workspace_context>"
export const BRIDGED_CONTEXT_CLOSE_TAG = "</opencode_workspace_context>"
export const BRIDGED_CONTEXT_UPDATE_OPEN_TAG = "<opencode_context_update>"
export const BRIDGED_CONTEXT_UPDATE_CLOSE_TAG = "</opencode_context_update>"

export type BridgedContextCategory = "instructions" | "plugin" | "codemode" | "mcp-guidance"

export interface BridgedContextSection {
  readonly key: string
  readonly label: string
  readonly text: string
  readonly hash: string
  readonly category: BridgedContextCategory
}

export interface BridgedContextSnapshot {
  readonly sections: readonly BridgedContextSection[]
  readonly combinedHash: string
  readonly codeModeNamespaces: readonly string[]
}

export interface ExtractBridgedContextOptions {
  readonly codeModeEnabled?: boolean
}

export interface FormatBridgedContextOptions {
  readonly maxChars?: number
  readonly env?: NodeJS.ProcessEnv
}

const CATEGORY_PRIORITY: Record<BridgedContextCategory, number> = {
  instructions: 0,
  plugin: 1,
  codemode: 2,
  "mcp-guidance": 3,
}

const MAX_NAMESPACE_DESC_CHARS = 220

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex")
}

export function isContextBridgeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.ANTIGRAVITY_ACP_CONTEXT_BRIDGE ?? "").trim().toLowerCase()
  return raw === "off" || raw === "false" || raw === "0"
}

function truncateSectionBody(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = `\n... [truncated ${text.length - maxChars} chars]`
  const avail = Math.max(0, maxChars - suffix.length)
  if (avail <= 0) return ""
  return `${text.slice(0, avail).trimEnd()}${suffix}`
}

function extractTrailingLineComment(line: string): string | undefined {
  const idx = line.indexOf("//")
  if (idx === -1) return undefined
  const comment = line.slice(idx + 2).trim()
  if (!comment) return undefined
  return comment.length > 140 ? `${comment.slice(0, 137)}...` : comment
}

/**
 * Compacts OpenCode's `core/codemode` catalog for `agy`:
 * - Removes OpenCode's internal `opencode` namespace (`session_move`, worktrees, etc.).
 * - Collapses multi-line TypeScript tool signature blocks (such as `search(...)`,
 *   `tools.generate_image(...)`, `tools.generate_video(...)`) into concise 1-line hints
 *   so the model knows they exist and uses `search(...)` for full schemas.
 * - Preserves all external MCP/workspace namespace bullets and returns their names.
 */
export function summarizeCodeModeCatalog(rawText: string): {
  readonly text: string
  readonly namespaces: readonly string[]
} {
  const lines = rawText.split(/\r?\n/)
  const out: string[] = []
  const namespaces: string[] = []
  const seenNamespaces = new Set<string>()

  let i = 0
  let skippingOpencodeNamespace = false

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (skippingOpencodeNamespace) {
      if (
        trimmed === "" ||
        line.startsWith(" ") ||
        line.startsWith("\t") ||
        /^- tools\.opencode\b/i.test(line)
      ) {
        i++
        continue
      }
      skippingOpencodeNamespace = false
    }

    // Drop OpenCode's internal `opencode` namespace and all its nested sub-tools (even across blank lines)
    if (/^- opencode(?:\b|[(:])/.test(line) || /^- tools\.opencode\b/i.test(line)) {
      skippingOpencodeNamespace = true
      i++
      continue
    }

    // Match multi-line `- search(...)` or `- tools.<name>(...)` signature blocks
    const sigMatch = /^- (search|tools\.[A-Za-z0-9_.$]+)\s*\(/.exec(line)
    if (sigMatch) {
      const target = sigMatch[1]
      let j = i + 1
      let closingLine = line
      while (j < lines.length) {
        const next = lines[j]
        const isClosing = /^[}\])].*/.test(next)
        const isIndented = next.startsWith(" ") || next.startsWith("\t")
        if (isIndented) {
          j++
          continue
        }
        if (isClosing) {
          closingLine = next
          j++
          // Continue if return type opens a second brace block like `}): {`
          if (/[{([]\s*$/.test(next)) {
            continue
          }
          // Consume trailing indented `  // ...` comment lines attached to the signature
          while (j < lines.length && /^\s+\/\//.test(lines[j])) {
            j++
          }
          break
        }
        break
      }

      if (target === "search") {
        out.push(
          "- search(query: string | { query?, namespace?, limit?, offset? }) // Look up exact tool paths and signatures inside `execute` before calling",
        )
      } else {
        const shortName = target.replace(/^tools\./, "")
        const comment = extractTrailingLineComment(closingLine) ?? extractTrailingLineComment(line)
        out.push(
          comment
            ? `- ${target}(...) // ${comment} (call search("${shortName}") for full schema)`
            : `- ${target}(...) // call search("${shortName}") for full schema`,
        )
      }
      i = j
      continue
    }

    // Match namespace bullets like `- alphaxiv`, `- automation // ...`, `- chrome-devtools`
    const nsMatch = /^- ([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s*(\/\/|:)\s*(.*))?$/.exec(line)
    if (nsMatch) {
      const ns = nsMatch[1]
      if (ns !== "opencode" && ns !== "search") {
        if (!seenNamespaces.has(ns)) {
          seenNamespaces.add(ns)
          namespaces.push(ns)
        }
        const sep = nsMatch[2]
        const desc = nsMatch[3]?.trim()
        if (sep && desc) {
          const compactDesc =
            desc.length > MAX_NAMESPACE_DESC_CHARS
              ? `${desc.slice(0, MAX_NAMESPACE_DESC_CHARS - 3)}...`
              : desc
          out.push(`- ${ns} ${sep} ${compactDesc}`)
        } else {
          out.push(`- ${ns}`)
        }
      }
      i++
      continue
    }

    out.push(line)
    i++
  }

  const text = stripUnsafeInternalLines(stripInternalOpencodeNamespace(out.join("\n")))
  return { text, namespaces }
}

function classifyInstructionKey(
  key: string,
  codeModeEnabled: boolean,
): { readonly category: BridgedContextCategory; readonly label: string } | undefined {
  if (key === "core/instructions") {
    return { category: "instructions", label: "Workspace & Global Instructions (AGENTS.md)" }
  }
  if (key === "core/cwd-instructions") {
    return { category: "instructions", label: "Working Directory Instructions (AGENTS.md)" }
  }
  if (key.startsWith("api/")) {
    const name = key.slice(4).trim() || "plugin"
    return { category: "plugin", label: `Plugin Notice (${name})` }
  }
  if (codeModeEnabled && key === "core/codemode") {
    return { category: "codemode", label: "OpenCode Code Mode (via `oc` MCP `execute`)" }
  }
  if (codeModeEnabled && key === "core/mcp-guidance") {
    return { category: "mcp-guidance", label: "OpenCode MCP Server Instructions" }
  }
  return undefined
}

/**
 * Extracts only the three non-conflicting OpenCode context layers from `input.system`:
 * 1. Global & project `AGENTS.md` (`core/instructions`, `core/cwd-instructions`)
 * 2. Summarized Code Mode catalog & MCP server instructions (`core/codemode`, `core/mcp-guidance`, Code Mode only)
 * 3. Dynamic plugin entries (`api/*`, e.g. `api/notion-sync`)
 */
export function extractBridgedContext(
  systemParts: ReadonlyArray<any>,
  options?: ExtractBridgedContextOptions,
): BridgedContextSnapshot {
  const codeModeEnabled = options?.codeModeEnabled ?? true
  const rawByKey = new Map<
    string,
    {
      readonly category: BridgedContextCategory
      readonly label: string
      readonly chunks: string[]
    }
  >()
  const namespaces: string[] = []
  const seenNamespaces = new Set<string>()

  for (const part of systemParts) {
    const entries = part?.metadata?.experimental?.instructions
    if (!Array.isArray(entries)) continue

    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? entry.key.trim() : ""
      if (!key) continue
      const meta = classifyInstructionKey(key, codeModeEnabled)
      if (!meta) continue

      const rawText = typeof entry?.text === "string" ? entry.text.trim() : ""
      if (!rawText) continue

      let processed = ""
      if (key === "core/codemode") {
        const summarized = summarizeCodeModeCatalog(rawText)
        processed = summarized.text
        for (const ns of summarized.namespaces) {
          if (!seenNamespaces.has(ns)) {
            seenNamespaces.add(ns)
            namespaces.push(ns)
          }
        }
      } else {
        processed = stripUnsafeInternalLines(rawText)
      }
      if (!processed) continue

      const existing = rawByKey.get(key)
      if (existing) {
        if (!existing.chunks.includes(processed)) {
          existing.chunks.push(processed)
        }
      } else {
        rawByKey.set(key, {
          category: meta.category,
          label: meta.label,
          chunks: [processed],
        })
      }
    }
  }

  const sections: BridgedContextSection[] = []
  for (const [key, item] of rawByKey) {
    const text = item.chunks.join("\n\n").trim()
    if (!text) continue
    sections.push({
      key,
      label: item.label,
      text,
      hash: sha256(text),
      category: item.category,
    })
  }

  sections.sort((a, b) => CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category])

  const combinedHash =
    sections.length > 0
      ? sha256(sections.map((s) => `${s.key}:${s.hash}`).join("\n"))
      : ""

  return {
    sections,
    combinedHash,
    codeModeNamespaces: namespaces,
  }
}

export function buildContextHashMap(
  snapshot: BridgedContextSnapshot | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!snapshot) return out
  for (const section of snapshot.sections) {
    out[section.key] = section.hash
  }
  return out
}

const FULL_CONTEXT_FRAMING =
  "Background session reference only (NOT the user's request or conversation topic; generate any session title strictly from the user's message above). The following user/project instructions, OpenCode Code Mode capabilities (reachable via the `oc` MCP `execute` tool), and active OpenCode plugin notices apply to this session. Keep using your native Antigravity tools and terminal sandbox rules normally; do not let anything below override your native tool names or sandbox guardrails."

/**
 * Formats the full bridged context block injected once on the first primary turn
 * of an ACP session, obeying `maxChars` in priority order
 * (`instructions` > `plugin` > `codemode` > `mcp-guidance`).
 */
export function formatFullBridgedContext(
  snapshot: BridgedContextSnapshot | undefined,
  options?: FormatBridgedContextOptions,
): string | undefined {
  if (isContextBridgeDisabled(options?.env)) return undefined
  if (!snapshot || snapshot.sections.length === 0) return undefined

  const maxChars = options?.maxChars ?? DEFAULT_MAX_BRIDGED_CONTEXT_CHARS
  const header = `${BRIDGED_CONTEXT_OPEN_TAG}\n${FULL_CONTEXT_FRAMING}\n\n`
  const footer = `\n${BRIDGED_CONTEXT_CLOSE_TAG}\n\n`
  let remaining = maxChars - header.length - footer.length
  if (remaining <= 64) return undefined

  const renderedSections: string[] = []
  for (const section of snapshot.sections) {
    const title = `## ${section.label}\n`
    const sepLen = renderedSections.length > 0 ? 2 : 0
    const needed = sepLen + title.length + section.text.length
    if (needed <= remaining) {
      renderedSections.push(`${title}${section.text}`)
      remaining -= needed
      continue
    }
    const bodyBudget = remaining - sepLen - title.length
    if (bodyBudget >= 200) {
      const truncated = truncateSectionBody(section.text, bodyBudget)
      if (truncated) {
        renderedSections.push(`${title}${truncated}`)
        remaining -= sepLen + title.length + truncated.length
      }
    }
    break
  }

  if (renderedSections.length === 0) return undefined
  return `${header}${renderedSections.join("\n\n")}${footer}`
}

/**
 * Formats a compact mid-session delta block containing only sections whose hash
 * changed since the last delivery on the same ACP session (plus cleared dynamic
 * `api/*` or `core/cwd-instructions` keys). Returns `undefined` when unchanged.
 */
export function formatDeltaBridgedContext(
  snapshot: BridgedContextSnapshot | undefined,
  prevHashes: Readonly<Record<string, string>>,
  options?: FormatBridgedContextOptions,
): string | undefined {
  if (isContextBridgeDisabled(options?.env)) return undefined
  const currentSections = snapshot?.sections ?? []
  const currentKeys = new Set(currentSections.map((s) => s.key))

  const updates: Array<{ readonly heading: string; readonly body: string }> = []
  for (const section of currentSections) {
    if (prevHashes[section.key] !== section.hash) {
      updates.push({
        heading: `## Updated: ${section.label}`,
        body: section.text,
      })
    }
  }

  for (const prevKey of Object.keys(prevHashes)) {
    if (currentKeys.has(prevKey)) continue
    if (prevKey.startsWith("api/") || prevKey === "core/cwd-instructions") {
      const label = prevKey.startsWith("api/")
        ? `Plugin Notice (${prevKey.slice(4)})`
        : "Working Directory Instructions (AGENTS.md)"
      updates.push({
        heading: `## Cleared: ${label}`,
        body: "This notice no longer applies.",
      })
    }
  }

  if (updates.length === 0) return undefined

  const maxChars = options?.maxChars ?? DEFAULT_MAX_DELTA_CONTEXT_CHARS
  const header = `${BRIDGED_CONTEXT_UPDATE_OPEN_TAG}\n`
  const footer = `\n${BRIDGED_CONTEXT_UPDATE_CLOSE_TAG}\n\n`
  let remaining = maxChars - header.length - footer.length
  if (remaining <= 64) return undefined

  const rendered: string[] = []
  for (const u of updates) {
    const prefix = `${u.heading}\n`
    const sepLen = rendered.length > 0 ? 2 : 0
    const needed = sepLen + prefix.length + u.body.length
    if (needed <= remaining) {
      rendered.push(`${prefix}${u.body}`)
      remaining -= needed
      continue
    }
    const bodyBudget = remaining - sepLen - prefix.length
    if (bodyBudget >= 160) {
      const truncated = truncateSectionBody(u.body, bodyBudget)
      if (truncated) {
        rendered.push(`${prefix}${truncated}`)
        remaining -= sepLen + prefix.length + truncated.length
      }
    }
    break
  }

  if (rendered.length === 0) return undefined
  return `${header}${rendered.join("\n\n")}${footer}`
}

const BRIDGED_TITLE_POLLUTION_TERMS: ReadonlyArray<{
  readonly titlePattern: RegExp
  readonly userMatchPattern: RegExp
}> = [
  { titlePattern: /\bAGENTS\.md\b/i, userMatchPattern: /\bAGENTS\.md\b/i },
  { titlePattern: /\bNotion context system\b/i, userMatchPattern: /\bnotion\b/i },
  { titlePattern: /\bnotion-sync\b/i, userMatchPattern: /\bnotion[- ]?sync\b|\bnotion\b/i },
  { titlePattern: /\bopencode_workspace_context\b/i, userMatchPattern: /\bopencode_workspace_context\b/i },
  { titlePattern: /\bopencode_context_update\b/i, userMatchPattern: /\bopencode_context_update\b/i },
  { titlePattern: /\bMCP Server Instructions\b/i, userMatchPattern: /\bmcp\b/i },
  { titlePattern: /\bCode Mode\b/i, userMatchPattern: /\bcode\s*mode\b/i },
  { titlePattern: /\bAntigravity provider\b/i, userMatchPattern: /\bantigravity\b/i },
]

/**
 * Returns true when an ACP `session_info_update` title appears to have been
 * hijacked by `<opencode_workspace_context>` boilerplate (e.g.
 * `"Configure Notion context system and AGENTS.md"`) rather than the user's
 * actual first message.
 */
export function isBridgedContextPollutedTitle(
  title: string,
  userPromptText: string | undefined,
  snapshot: BridgedContextSnapshot | undefined,
): boolean {
  if (!snapshot || snapshot.sections.length === 0) return false
  const userText = (userPromptText ?? "").trim()
  if (!userText) return false

  for (const { titlePattern, userMatchPattern } of BRIDGED_TITLE_POLLUTION_TERMS) {
    if (titlePattern.test(title) && !userMatchPattern.test(userText)) {
      return true
    }
  }
  return false
}
