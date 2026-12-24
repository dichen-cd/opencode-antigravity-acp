/**
 * Fine-grained upstream error classification and quota reset parsing for `agy acp`.
 *
 * Extracts actionable diagnostics for Google Antigravity's distinct 403 / 429
 * failure modes (ToS disablement, #3501 license refusal, VALIDATION_REQUIRED
 * verification links, region eligibility, and Individual vs Third-party quota
 * pools with `Resets in ...` durations) without modifying or bypassing `agy`.
 */

export type DiagnosticQuotaBucket = "claude-gpt" | "gemini" | "other"
export type DiagnosticCooldownBucket = DiagnosticQuotaBucket | "global"

export type UpstreamErrorKind =
  | "tos_disabled"
  | "license_refused"
  | "verification_required"
  | "eligibility_refused"
  | "auth_forbidden"
  | "quota_exhausted"

export interface UpstreamErrorDiagnosis {
  readonly kind: UpstreamErrorKind
  readonly isGlobal: boolean
  readonly bucket: DiagnosticCooldownBucket
  readonly cooldownMs: number
  readonly resetLabel?: string
  readonly verifyLink?: string
  readonly userMessage: string
}

const DEFAULT_COOLDOWN_MS = 60_000
const MIN_DYNAMIC_COOLDOWN_MS = 5_000
const MAX_LOCAL_COOLDOWN_MS = 5 * 60_000 // Cap local breaker so plan upgrades aren't locked out for days.

const TOS_DISABLED_RE =
  /This\s+service\s+has\s+been\s+disabled\s+in\s+this\s+account\s+for\s+violation\s+of\s+Terms\s+of\s+Service/i
const LICENSE_REFUSAL_RE = /valid license of this product|\(#3501\)/i
const VERIFY_REFUSAL_RE =
  /VALIDATION_REQUIRED|Verification\s+Required|please\s+verify\s+your\s+account|verify\s+your\s+account\s+to\s+continue/i
const ELIGIBILITY_REFUSAL_RE =
  /eligibility\s+check\s+failed|not\s+eligible|unsupported\s+(?:country|region)|does\s+not\s+support\s+google\s+tos/i
const NETWORK_NOISE_RE =
  /\b(?:eof|timeout|timed out|deadline exceeded|no such host|connection\s+(?:refused|reset)|tls|ssl|certificate)\b/i
const AUTH_FORBIDDEN_RE = /\(code 403\)|PERMISSION_DENIED/i

const RESET_DURATION_RE =
  /\bresets?\s+in\s+((?:\d+\s*d)?\s*(?:\d+\s*h)?\s*(?:\d+\s*m)?\s*(?:\d+(?:\.\d+)?\s*s)?)/i

/**
 * Parses `Resets in 95h50m36s` / `Resets in 2h15m` / `Resets in 45s` / `Resets in 1d2h`
 * into milliseconds and a normalized label.
 */
export function parseQuotaResetMs(message: string): { ms: number; label: string } | undefined {
  const match = RESET_DURATION_RE.exec(message)
  if (!match) return undefined
  const raw = match[1].replace(/\s+/g, "")
  if (!raw) return undefined

  let totalMs = 0
  let matchedAny = false
  const tokenRe = /(\d+(?:\.\d+)?)([dhms])/gi
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(raw)) !== null) {
    const n = Number(m[1])
    if (!Number.isFinite(n) || n < 0) continue
    matchedAny = true
    const unit = m[2].toLowerCase()
    if (unit === "d") totalMs += n * 86_400_000
    else if (unit === "h") totalMs += n * 3_600_000
    else if (unit === "m") totalMs += n * 60_000
    else if (unit === "s") totalMs += n * 1_000
  }
  if (!matchedAny || totalMs <= 0) return undefined
  return { ms: Math.round(totalMs), label: raw }
}

function extractHelpLink(said: string): string | undefined {
  if (!/VALIDATION_REQUIRED/i.test(said)) return undefined
  for (const [obj] of said.matchAll(/\{[^{}]*"url"\s*:\s*"https:\/\/[^"]+"[^{}]*\}/g)) {
    const url = /"url"\s*:\s*"(https:\/\/[^"\s\\<>]+)"/.exec(obj)?.[1]
    const desc = /"description"\s*:\s*"([^"]*)"/.exec(obj)?.[1] ?? ""
    if (!url || /^\s*learn more\s*$/i.test(desc)) continue
    try {
      if (new URL(url).hostname === "support.google.com") continue
      return url
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Extracts a safe `https://` account verification URL from an upstream error payload.
 */
export function extractVerificationLink(message: string): string | undefined {
  const said = message.replace(/\\u0026/g, "&").replace(/&amp;/g, "&")
  const named = (key: string) =>
    new RegExp(`"?${key}"?\\s*[:=]\\s*"?(https://[^\\s"'\\\\<>]+)`, "i").exec(said)?.[1]
  const raw =
    named("validation_?link") ??
    named("validation_?url") ??
    extractHelpLink(said) ??
    /in your browser to continue:\s*(https:\/\/[^\s"'\\<>]+)/i.exec(said)?.[1] ??
    /(https:\/\/accounts\.google\.com\/[^\s"'\\<>]+)/i.exec(said)?.[1]
  if (!raw) return undefined
  const trimmed = raw.replace(/[).,;\]}]+$/, "")
  try {
    const u = new URL(trimmed)
    return u.protocol === "https:" && u.host ? trimmed : undefined
  } catch {
    return undefined
  }
}

export function detectQuotaBucketFromError(
  message: string,
  fallbackBucket: DiagnosticQuotaBucket,
): DiagnosticQuotaBucket {
  if (fallbackBucket !== "other") return fallbackBucket
  if (/\bthird-party\s+quota\s+reached\b/i.test(message)) return "claude-gpt"
  if (/\bindividual\s+quota\s+reached\b/i.test(message)) return "gemini"
  return fallbackBucket
}

export function classifyUpstreamError(
  message: string,
  fallbackBucket: DiagnosticQuotaBucket,
  source: "stream" | "rpc" = "rpc",
): UpstreamErrorDiagnosis {
  const trimmed = message.trim()

  if (TOS_DISABLED_RE.test(trimmed)) {
    return {
      kind: "tos_disabled",
      isGlobal: true,
      bucket: "global",
      cooldownMs: DEFAULT_COOLDOWN_MS,
      userMessage:
        `Antigravity ACP halted: Google has disabled Antigravity access on this account for a Terms of Service violation. Submit an appeal with Google before using this account again.\n${trimmed}`,
    }
  }

  if (LICENSE_REFUSAL_RE.test(trimmed)) {
    return {
      kind: "license_refused",
      isGlobal: true,
      bucket: "global",
      cooldownMs: DEFAULT_COOLDOWN_MS,
      userMessage:
        `Antigravity ACP halted: Google rejected this account's Antigravity license (403 #3501). Try updating \`agy\`, running \`/logout\` then \`/login\` in a terminal with a personal Google account, unsetting \`AGY_ADC_AUTH\`, or checking your VPN/region.\n${trimmed}`,
    }
  }

  if (VERIFY_REFUSAL_RE.test(trimmed)) {
    const verifyLink = extractVerificationLink(trimmed)
    const action = verifyLink
      ? `Open ${verifyLink} in a browser signed in to this Google account to complete verification, then try again.`
      : `Open the Antigravity app or run \`agy\` in a terminal signed in to this Google account to complete verification, then try again.`
    return {
      kind: "verification_required",
      isGlobal: true,
      bucket: "global",
      cooldownMs: DEFAULT_COOLDOWN_MS,
      verifyLink,
      userMessage: `Antigravity ACP halted: Google requires account verification before serving more requests. ${action}\n${trimmed}`,
    }
  }

  if (ELIGIBILITY_REFUSAL_RE.test(trimmed) && !NETWORK_NOISE_RE.test(trimmed)) {
    return {
      kind: "eligibility_refused",
      isGlobal: true,
      bucket: "global",
      cooldownMs: DEFAULT_COOLDOWN_MS,
      userMessage:
        `Antigravity ACP halted: Google reported this account or region is not eligible for Antigravity. Check your VPN/proxy region or sign in with an eligible account.\n${trimmed}`,
    }
  }

  if (AUTH_FORBIDDEN_RE.test(trimmed)) {
    const prefix =
      source === "stream"
        ? "Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:"
        : "Antigravity ACP halted immediately after upstream API error to prevent retry loops:"
    return {
      kind: "auth_forbidden",
      isGlobal: true,
      bucket: "global",
      cooldownMs: DEFAULT_COOLDOWN_MS,
      userMessage: `${prefix}\n${trimmed}`,
    }
  }

  const bucket = detectQuotaBucketFromError(trimmed, fallbackBucket)
  const parsedReset = parseQuotaResetMs(trimmed)
  const cooldownMs = parsedReset
    ? Math.min(MAX_LOCAL_COOLDOWN_MS, Math.max(MIN_DYNAMIC_COOLDOWN_MS, parsedReset.ms))
    : DEFAULT_COOLDOWN_MS
  const cooldownSecs = Math.ceil(cooldownMs / 1000)
  const resetNote = parsedReset ? ` — upstream reports reset in ${parsedReset.label}` : ""

  return {
    kind: "quota_exhausted",
    isGlobal: false,
    bucket,
    cooldownMs,
    resetLabel: parsedReset?.label,
    userMessage:
      `Antigravity ACP halted this turn on a ${bucket} quota error (${cooldownSecs}s local cooldown for ${bucket} models${resetNote} — other model pools are unaffected, switch models to continue immediately):\n${trimmed}`,
  }
}
