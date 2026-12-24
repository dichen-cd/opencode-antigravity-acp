/**
 * Sanitizes MCP tool JSON Schemas for `agy acp` -> CloudCode / Gemini compatibility.
 *
 * `agy` validates tool schemas with Go's RE2 regex engine and translates them for
 * Gemini/CloudCode function declarations, which drop or reject several JSON Schema
 * constructs: `$ref`/`$defs`, `allOf`, `const`, untyped `array` (missing `items`),
 * nullable `anyOf`/`oneOf`, and non-RE2 ECMA-262 `pattern` constructs (lookarounds,
 * backreferences, `\uXXXX` escapes).
 */

const MAX_DEPTH = 32
const MAX_INLINED_NODES = 2048

const CONTAINER_MAPS = ["properties", "patternProperties", "dependentSchemas"] as const
const SCHEMA_CHILDREN = [
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "contains",
  "if",
  "then",
  "else",
  "not",
  "items",
] as const
const SCHEMA_ARRAYS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const
const POINTER_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"])

function isPlainObject(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function appendHint(node: Record<string, any>, hint: string): void {
  if (!hint) return
  if (typeof node.description === "string" && node.description.trim()) {
    if (!node.description.includes(hint)) {
      node.description = `${node.description} (${hint})`
    }
  } else {
    node.description = hint
  }
}

function resolveLocalRef(root: Record<string, any>, ref: string): unknown {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let parts: string[]
  try {
    parts = decodeURIComponent(ref.slice(2)).split("/")
  } catch {
    return undefined
  }
  let target: any = root
  let inMap = false
  for (const part of parts) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
    if ((!isPlainObject(target) && !Array.isArray(target)) || !Object.prototype.hasOwnProperty.call(target, key)) {
      return undefined
    }
    const entersMap: boolean = !inMap && isPlainObject(target) && POINTER_MAPS.has(key)
    target = (target as any)[key]
    inMap = entersMap
  }
  if (inMap) return undefined
  return isPlainObject(target) || typeof target === "boolean" ? target : undefined
}

function isNullSchema(node: unknown): boolean {
  if (!isPlainObject(node)) return false
  if (node.type === "null") return true
  if (Array.isArray(node.type) && node.type.length === 1 && node.type[0] === "null") return true
  if (node.const === null && node.type === undefined) return true
  return false
}

function addNullToType(type: unknown): string | string[] | undefined {
  if (typeof type === "string") return type === "null" ? "null" : [type, "null"]
  if (Array.isArray(type)) return type.includes("null") ? [...type] : [...type, "null"]
  return undefined
}

function mergeAllOf(branches: readonly Record<string, any>[]): Record<string, any> {
  const merged: Record<string, any> = {}
  const required = new Set<string>()
  const descriptions: string[] = []

  for (const branch of branches) {
    if (!isPlainObject(branch)) continue
    if (typeof branch.description === "string" && branch.description.trim()) {
      if (!descriptions.includes(branch.description.trim())) {
        descriptions.push(branch.description.trim())
      }
    }
    if (branch.type !== undefined && merged.type === undefined) {
      merged.type = branch.type
    }
    if (isPlainObject(branch.properties)) {
      merged.properties = { ...(merged.properties ?? {}), ...branch.properties }
    }
    if (Array.isArray(branch.required)) {
      for (const req of branch.required) {
        if (typeof req === "string") required.add(req)
      }
    }
    for (const [k, v] of Object.entries(branch)) {
      if (k === "properties" || k === "required" || k === "description" || k === "type") continue
      if (merged[k] === undefined) merged[k] = v
    }
  }
  if (required.size > 0) merged.required = [...required]
  if (descriptions.length > 0) merged.description = descriptions.join(" ")
  if (!merged.type && merged.properties) merged.type = "object"
  return merged
}

/**
 * Translates ECMA-262 `\uXXXX` / `\u{...}` escapes (including surrogate pairs)
 * into Go RE2 `\x{...}` escapes.
 */
export function translateEcmaUnicodeToRe2(pattern: string): string {
  let out = ""
  let i = 0
  const len = pattern.length

  const parseEscape = (idx: number): { end: number; cp: number } | null => {
    if (pattern[idx] !== "\\") return null
    const rest = pattern.slice(idx + 1)
    let m = /^u\{([0-9a-fA-F]+)\}/.exec(rest)
    if (m) return { end: idx + 1 + m[0].length, cp: parseInt(m[1], 16) }
    m = /^u([0-9a-fA-F]{4})/.exec(rest)
    if (m) return { end: idx + 1 + m[0].length, cp: parseInt(m[1], 16) }
    return null
  }

  const fmt = (cp: number) => {
    const hex = cp.toString(16).toUpperCase()
    return `\\x{${cp <= 0xffff ? hex.padStart(4, "0") : hex}}`
  }

  while (i < len) {
    const parsed = parseEscape(i)
    if (parsed) {
      if (parsed.cp >= 0xd800 && parsed.cp <= 0xdbff) {
        const next = parseEscape(parsed.end)
        if (next && next.cp >= 0xdc00 && next.cp <= 0xdfff) {
          const joined = 0x10000 + ((parsed.cp - 0xd800) << 10) + (next.cp - 0xdc00)
          out += fmt(joined)
          i = next.end
          continue
        }
        if (parsed.end < len) {
          const rawLow = pattern.charCodeAt(parsed.end)
          if (rawLow >= 0xdc00 && rawLow <= 0xdfff) {
            const joined = 0x10000 + ((parsed.cp - 0xd800) << 10) + (rawLow - 0xdc00)
            out += fmt(joined)
            i = parsed.end + 1
            continue
          }
        }
      }
      out += fmt(parsed.cp)
      i = parsed.end
      continue
    }
    if (pattern[i] === "\\") {
      out += pattern[i++]
      if (i < len) out += pattern[i++]
      continue
    }
    out += pattern[i++]
  }
  return out
}

/**
 * Checks whether a translated regex pattern is safely compatible with Go RE2
 * (rejects lookarounds, backreferences, JS-only escapes/groups, and key=value
 * Unicode property escapes that cause `agy` to abort toolbox construction).
 */
export function isRe2SafePattern(pattern: string): boolean {
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === "\\") {
      const next = pattern[i + 1]
      if (next === undefined) return false
      if (!inClass && next >= "1" && next <= "9") return false // backreference
      if (next === "z" || next === "A" || next === "a" || next === "Q" || next === "E" || next === "S" || next === "k" || next === "c") {
        return false
      }
      if (next === "p" || next === "P") {
        const rest = pattern.slice(i + 2)
        const m = /^\{([^}]+)\}/.exec(rest)
        if (!m || m[1].includes("=")) return false
      }
      i++
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      continue
    }
    if (ch === "[") {
      inClass = true
      continue
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const third = pattern[i + 2]
      // Reject lookahead/lookbehind (?=, (?!, (?<=, (?<! and JS named group (?<name>
      if (third === "=" || third === "!" || third === "<") return false
    }
  }
  if (inClass) return false
  // Verify basic syntax validity via JS RegExp (ignoring RE2-only \x{...} escapes by replacing them).
  try {
    new RegExp(pattern.replace(/\\x\{[0-9a-fA-F]+\}/g, "a"))
  } catch {
    return false
  }
  return true
}

function sanitizePatternOnNode(node: Record<string, any>): void {
  if (typeof node.pattern === "string") {
    const translated = translateEcmaUnicodeToRe2(node.pattern)
    if (isRe2SafePattern(translated)) {
      node.pattern = translated
    } else {
      const orig = node.pattern
      delete node.pattern
      appendHint(node, `pattern: ${orig}`)
    }
  }
  if (isPlainObject(node.patternProperties)) {
    const clean: Record<string, any> = {}
    let droppedAny = false
    for (const [pat, sub] of Object.entries(node.patternProperties)) {
      const translated = translateEcmaUnicodeToRe2(pat)
      if (isRe2SafePattern(translated)) {
        clean[translated] = sub
      } else {
        droppedAny = true
      }
    }
    if (Object.keys(clean).length > 0) {
      node.patternProperties = clean
    } else {
      delete node.patternProperties
      if (droppedAny && node.additionalProperties === undefined) {
        node.additionalProperties = true
      }
    }
  }
}

function declaresArray(node: Record<string, any>): boolean {
  return node.type === "array" || (Array.isArray(node.type) && node.type.includes("array"))
}

function hasTypedItems(items: unknown): boolean {
  if (!isPlainObject(items)) return false
  if (typeof items.type === "string" && items.type.length > 0) return true
  if (Array.isArray(items.type) && items.type.length > 0) return true
  if (Array.isArray(items.anyOf) || Array.isArray(items.oneOf) || Array.isArray(items.allOf)) return true
  if (isPlainObject(items.properties)) return true
  return false
}

function inferEnumItemType(enumValues: readonly unknown[]): string | undefined {
  const nonNull = enumValues.filter((v) => v !== null && v !== undefined)
  if (nonNull.length === 0) return undefined
  const kinds = new Set(
    nonNull.map((v) =>
      typeof v === "boolean"
        ? "boolean"
        : typeof v === "number"
          ? Number.isInteger(v)
            ? "integer"
            : "number"
          : "string",
    ),
  )
  if (kinds.has("number") && kinds.has("integer")) kinds.delete("integer")
  return kinds.size === 1 ? [...kinds][0] : undefined
}

function ensureArrayItems(node: Record<string, any>): void {
  if (!declaresArray(node)) return
  if (Array.isArray(node.items)) {
    appendHint(node, "positional tuple items")
    return
  }
  if (hasTypedItems(node.items)) return

  const existing = isPlainObject(node.items) ? { ...node.items } : {}
  if (Array.isArray(existing.enum)) {
    const inferred = inferEnumItemType(existing.enum)
    if (inferred) {
      node.items = { ...existing, type: inferred }
      return
    }
  }
  // Fallback permissive item schema so Gemini never fails `items: missing field`.
  node.items = {
    ...existing,
    anyOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "object", properties: {} },
    ],
  }
}

interface SanitizeState {
  readonly root: Record<string, any>
  inlinedNodes: number
}

function transformNode(
  raw: unknown,
  state: SanitizeState,
  depth: number,
  activeRefs: ReadonlySet<string>,
): any {
  if (raw === true) return {}
  if (raw === false) return { not: {} }
  if (!isPlainObject(raw)) return raw
  if (depth > MAX_DEPTH) {
    return { type: raw.type ?? "object", description: "Schema depth limit reached." }
  }

  // Expand local $ref
  if (typeof raw.$ref === "string") {
    const ref = raw.$ref
    if (activeRefs.has(ref) || state.inlinedNodes >= MAX_INLINED_NODES) {
      const { $ref: _ignored, ...rest } = raw
      const fallback: Record<string, any> = { ...rest }
      appendHint(fallback, "Recursive or truncated schema reference.")
      return fallback
    }
    const resolved = resolveLocalRef(state.root, ref)
    if (resolved !== undefined) {
      state.inlinedNodes++
      const nextRefs = new Set(activeRefs)
      nextRefs.add(ref)
      const expanded = transformNode(resolved, state, depth + 1, nextRefs)
      const { $ref: _ignored, ...siblings } = raw
      if (isPlainObject(expanded) && Object.keys(siblings).length > 0) {
        const cleanSiblings = transformNode(siblings, state, depth + 1, activeRefs)
        if (isPlainObject(cleanSiblings)) {
          return mergeAllOf([expanded, cleanSiblings])
        }
      }
      return expanded
    }
  }

  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k === "$schema" || k === "$defs" || k === "definitions" || k === "$id") continue
    out[k] = v
  }

  // Lower `const`
  if (Object.prototype.hasOwnProperty.call(out, "const")) {
    const val = out.const
    delete out.const
    if (val === null) {
      out.type = "null"
      appendHint(out, "Must be null.")
    } else {
      out.enum = [val]
      if (out.type === undefined) {
        if (typeof val === "string") out.type = "string"
        else if (typeof val === "boolean") out.type = "boolean"
        else if (typeof val === "number") out.type = Number.isInteger(val) ? "integer" : "number"
      }
    }
  }

  // Recurse into maps, children, arrays
  for (const mapKey of CONTAINER_MAPS) {
    if (isPlainObject(out[mapKey])) {
      const nextMap: Record<string, any> = {}
      for (const [prop, sub] of Object.entries(out[mapKey])) {
        nextMap[prop] = transformNode(sub, state, depth + 1, activeRefs)
      }
      out[mapKey] = nextMap
    }
  }
  for (const childKey of SCHEMA_CHILDREN) {
    if (out[childKey] !== undefined) {
      if (childKey === "additionalProperties" && typeof out[childKey] === "boolean") continue
      out[childKey] = transformNode(out[childKey], state, depth + 1, activeRefs)
    }
  }
  for (const arrKey of SCHEMA_ARRAYS) {
    if (Array.isArray(out[arrKey])) {
      out[arrKey] = out[arrKey].map((item: unknown) => transformNode(item, state, depth + 1, activeRefs))
    }
  }

  // Flatten `allOf`
  if (Array.isArray(out.allOf) && out.allOf.length > 0) {
    const branches = out.allOf.filter(isPlainObject)
    const { allOf: _dropped, ...rest } = out
    const merged = mergeAllOf([rest, ...branches])
    Object.keys(out).forEach((k) => delete out[k])
    Object.assign(out, merged)
  }

  // Simplify nullable `anyOf` / `oneOf` (e.g. [{ type: "string" }, { type: "null" }])
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = out[unionKey]
    if (!Array.isArray(branches) || branches.length < 2) continue
    const nullBranches = branches.filter(isNullSchema)
    const nonNull = branches.filter((b) => !isNullSchema(b))
    if (nullBranches.length > 0 && nonNull.length === 1 && isPlainObject(nonNull[0])) {
      const single = { ...nonNull[0] }
      const nullableType = addNullToType(single.type)
      if (nullableType !== undefined) single.type = nullableType
      const outerDesc = typeof out.description === "string" ? out.description : undefined
      delete out[unionKey]
      Object.assign(out, single)
      if (outerDesc) appendHint(out, outerDesc)
    }
  }

  // Ensure object schemas with properties declare type: "object"
  if (!out.type && isPlainObject(out.properties)) {
    out.type = "object"
  }

  sanitizePatternOnNode(out)
  ensureArrayItems(out)
  return out
}

export function sanitizeMcpInputSchema(schema: any): Record<string, any> {
  if (!isPlainObject(schema)) {
    return { type: "object", properties: {} }
  }
  const state: SanitizeState = { root: schema, inlinedNodes: 0 }
  const transformed = transformNode(schema, state, 0, new Set())
  const out: Record<string, any> = isPlainObject(transformed) ? transformed : { type: "object", properties: {} }
  if (!out.type) {
    out.type = "object"
  }
  if (out.type === "object" && !isPlainObject(out.properties)) {
    out.properties = {}
  }
  delete out.$schema
  return out
}
