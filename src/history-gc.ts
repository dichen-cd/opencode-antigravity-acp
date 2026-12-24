import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Safe disk garbage collector for `agy acp` sessions created by this plugin.
 *
 * `agy acp` writes every `session/new` to `~/.gemini/antigravity-cli/conversations/<id>*`
 * and `~/.gemini/antigravity-cli/brain/<id>/` and never removes them.
 *
 * Safety invariants:
 * - Whitelist-only: ONLY session IDs recorded by this plugin in `made-sessions.json`
 *   are ever eligible for removal. Native `agy` CLI conversations are never touched.
 * - Strict path containment: resolves `realpath(agyDir)`, verifies `conversations/`
 *   and `brain/` stay inside it, and never follows or deletes symlinks.
 * - Recency & active-session guards: TTL pruning skips any ID currently held by a
 *   live session and skips any session whose files were modified after `cutoff`.
 */

export const HISTORY_TTL_ENV = "ANTIGRAVITY_ACP_HISTORY_TTL_MS"
export const DEFAULT_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000 // At most once per 6h
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

interface MadeSessionEntry {
  readonly dir: string
  at: number
}

interface MadeSessionsManifest {
  version: 1
  prunedAt: number
  sessions: Record<string, MadeSessionEntry>
}

export interface HistoryGcOptions {
  readonly manifestFile?: string
  readonly agyDir?: string
  readonly ttlMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly enabled?: boolean
}

export function resolveHistoryTtlMs(
  option?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parse = (v: unknown): number | undefined => {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v)
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v.trim())
      if (Number.isFinite(n) && n >= 0) return Math.floor(n)
    }
    return undefined
  }
  const fromEnv = parse(env[HISTORY_TTL_ENV])
  if (fromEnv !== undefined) return fromEnv
  const fromOpt = parse(option)
  if (fromOpt !== undefined) return fromOpt
  return DEFAULT_HISTORY_TTL_MS
}

export function defaultManifestFile(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode-antigravity-acp", "made-sessions.json")
}

export function defaultAgyDataDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli")
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === "EPERM"
  }
}

async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T | undefined> {
  const lock = `${file}.lock`
  let handle: fs.promises.FileHandle | undefined
  for (let attempt = 0; attempt < 50 && !handle; attempt++) {
    try {
      handle = await fs.promises.open(lock, "wx", 0o600)
      await handle.writeFile(JSON.stringify({ pid: process.pid }))
    } catch (err: any) {
      if (handle) break
      if (err?.code !== "EEXIST") return undefined
      try {
        const owner = JSON.parse(await fs.promises.readFile(lock, "utf8"))
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && !processExists(owner.pid)) {
          await fs.promises.rm(lock, { force: true })
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  if (!handle) return undefined
  try {
    return await fn()
  } finally {
    await handle.close().catch(() => {})
    await fs.promises.rm(lock, { force: true }).catch(() => {})
  }
}

async function readManifest(file: string): Promise<(MadeSessionsManifest & { missing?: boolean }) | null> {
  let raw: string
  try {
    raw = await fs.promises.readFile(file, "utf8")
  } catch (err: any) {
    return err?.code === "ENOENT"
      ? { version: 1, prunedAt: 0, sessions: {}, missing: true }
      : null
  }
  try {
    const data = JSON.parse(raw)
    if (
      data?.version !== 1 ||
      !data.sessions ||
      typeof data.sessions !== "object" ||
      Array.isArray(data.sessions)
    ) {
      return null
    }
    return {
      version: 1,
      prunedAt: Number.isFinite(data.prunedAt) ? data.prunedAt : 0,
      sessions: data.sessions,
    }
  } catch {
    return null
  }
}

async function updateManifest(
  file: string,
  mutate: (manifest: MadeSessionsManifest) => boolean | void,
  create = true,
): Promise<boolean> {
  try {
    if (create) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    } else {
      await fs.promises.access(file)
    }
  } catch {
    return false
  }
  const res = await withFileLock(file, async () => {
    const manifest = await readManifest(file)
    if (!manifest) return false
    if (manifest.missing && !create) return false
    const changed = mutate(manifest)
    if (changed === false) return true
    const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`
    try {
      const payload: MadeSessionsManifest = {
        version: 1,
        prunedAt: manifest.prunedAt,
        sessions: manifest.sessions,
      }
      await fs.promises.writeFile(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
      await fs.promises.rename(tmp, file)
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
    }
    return true
  })
  return res === true
}

async function realSubdirInside(rootReal: string, name: string): Promise<string | null | undefined> {
  let real: string
  try {
    real = await fs.promises.realpath(path.join(rootReal, name))
  } catch (err: any) {
    return err?.code === "ENOENT" ? null : undefined
  }
  return real.startsWith(rootReal + path.sep) ? real : undefined
}

async function lstatOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(p)
  } catch (err: any) {
    if (err?.code === "ENOENT") return null
    throw err
  }
}

/**
 * Safely removes `<agyDir>/conversations/<id>` / `<id>.*` and `<agyDir>/brain/<id>`.
 * If `cutoffMs` is finite, refuses to delete if any matching file was modified after `cutoffMs`.
 * Never follows or deletes symlinks.
 */
export async function removeSessionDiskFiles(
  agyDir: string,
  sessionId: string,
  cutoffMs: number,
): Promise<"removed" | "gone" | "kept"> {
  if (!SESSION_ID_RE.test(sessionId) || !path.isAbsolute(agyDir)) return "kept"
  let rootReal: string
  try {
    rootReal = await fs.promises.realpath(agyDir)
  } catch (err: any) {
    return err?.code === "ENOENT" ? "gone" : "kept"
  }

  const candidates: string[] = []
  let links = 0
  try {
    const convDir = await realSubdirInside(rootReal, "conversations")
    if (convDir === undefined) return "kept"
    if (convDir) {
      for (const name of await fs.promises.readdir(convDir)) {
        if (name !== sessionId && !name.startsWith(`${sessionId}.`)) continue
        candidates.push(path.join(convDir, name))
      }
    }
    const brainDir = await realSubdirInside(rootReal, "brain")
    if (brainDir === undefined) return "kept"
    if (brainDir) {
      candidates.push(path.join(brainDir, sessionId))
    }
  } catch {
    return "kept"
  }

  const doomed: Array<{ path: string; isDir: boolean }> = []
  for (const target of candidates) {
    let stat: fs.Stats | null
    try {
      stat = await lstatOrNull(target)
    } catch {
      return "kept"
    }
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      links++
      continue
    }
    if (!stat.isFile() && !stat.isDirectory()) continue
    if (Number.isFinite(cutoffMs) && stat.mtimeMs > cutoffMs) return "kept"
    doomed.push({ path: target, isDir: stat.isDirectory() })
  }

  let removed = 0
  for (const item of doomed) {
    try {
      const stat = await lstatOrNull(item.path)
      if (!stat || stat.isSymbolicLink() || stat.isDirectory() !== item.isDir) continue
      if ((await fs.promises.realpath(item.path)) !== item.path) continue
      await fs.promises.rm(item.path, { recursive: item.isDir, force: true })
      removed++
    } catch {
      return "kept"
    }
  }

  return removed > 0 ? "removed" : links > 0 ? "kept" : "gone"
}

export class HistoryGc {
  readonly enabled: boolean
  readonly manifestFile: string
  readonly agyDir: string
  readonly ttlMs: number

  constructor(options?: HistoryGcOptions) {
    const env = options?.env ?? process.env
    this.enabled = options?.enabled ?? true
    this.manifestFile = options?.manifestFile ?? defaultManifestFile(env)
    this.agyDir = options?.agyDir ?? defaultAgyDataDir()
    this.ttlMs = resolveHistoryTtlMs(options?.ttlMs, env)
  }

  /** Records a session ID created by this plugin via `session/new`. */
  async recordSession(sessionId: string, now = Date.now()): Promise<void> {
    if (!this.enabled || !SESSION_ID_RE.test(sessionId)) return
    await updateManifest(
      this.manifestFile,
      (m) => {
        const prev = Object.prototype.hasOwnProperty.call(m.sessions, sessionId)
          ? m.sessions[sessionId]
          : undefined
        if (prev && prev.at >= now) return false
        m.sessions[sessionId] = { dir: prev?.dir ?? this.agyDir, at: now }
        return true
      },
      true,
    )
  }

  /** Updates last-used timestamp ONLY if `sessionId` was already created by this plugin. */
  async touchSession(sessionId: string, now = Date.now()): Promise<void> {
    if (!this.enabled || !SESSION_ID_RE.test(sessionId)) return
    await updateManifest(
      this.manifestFile,
      (m) => {
        if (!Object.prototype.hasOwnProperty.call(m.sessions, sessionId)) return false
        const entry = m.sessions[sessionId]
        if (entry.at >= now) return false
        entry.at = now
        return true
      },
      false,
    )
  }

  /**
   * Immediately removes disk artifacts for a plugin-owned session (e.g. on OpenCode
   * `session.deleted`), provided it is in the manifest and not currently held.
   */
  async removeOwnedSession(
    sessionId: string,
    heldIds: ReadonlySet<string> = new Set(),
  ): Promise<"removed" | "gone" | "kept" | "unowned"> {
    if (!this.enabled || !SESSION_ID_RE.test(sessionId) || heldIds.has(sessionId)) {
      return "unowned"
    }
    const manifest = await readManifest(this.manifestFile)
    if (!manifest || !Object.prototype.hasOwnProperty.call(manifest.sessions, sessionId)) {
      return "unowned"
    }
    const entry = manifest.sessions[sessionId]
    const outcome = await removeSessionDiskFiles(entry.dir, sessionId, Infinity)
    if (outcome === "removed" || outcome === "gone") {
      await updateManifest(
        this.manifestFile,
        (m) => {
          if (!Object.prototype.hasOwnProperty.call(m.sessions, sessionId)) return false
          delete m.sessions[sessionId]
          return true
        },
        false,
      )
    }
    return outcome
  }

  /**
   * Prunes plugin-owned sessions older than `ttlMs`, throttled to once per 6h
   * unless `force` is true. Never touches sessions held in `heldIds` or modified
   * more recently than `now - ttlMs`.
   */
  async pruneStaleSessions(
    getHeldIds: () => ReadonlySet<string>,
    options?: { readonly now?: number; readonly force?: boolean },
  ): Promise<{ readonly removed: number; readonly skipped: number }> {
    if (!this.enabled || this.ttlMs <= 0) return { removed: 0, skipped: 0 }
    const now = options?.now ?? Date.now()
    const manifest = await readManifest(this.manifestFile)
    if (!manifest || manifest.missing) return { removed: 0, skipped: 0 }
    if (!options?.force && manifest.prunedAt > 0 && now - manifest.prunedAt < PRUNE_INTERVAL_MS) {
      return { removed: 0, skipped: 0 }
    }

    const cutoff = now - this.ttlMs
    const held = getHeldIds()
    const removable: string[] = []
    let removed = 0
    let skipped = 0

    for (const [id, entry] of Object.entries(manifest.sessions)) {
      if (!entry || typeof entry.at !== "number" || entry.at > cutoff || held.has(id)) {
        skipped++
        continue
      }
      const outcome = await removeSessionDiskFiles(entry.dir, id, cutoff)
      if (outcome === "removed") {
        removed++
        removable.push(id)
      } else if (outcome === "gone") {
        removable.push(id)
      } else {
        skipped++
      }
    }

    await updateManifest(
      this.manifestFile,
      (m) => {
        m.prunedAt = now
        for (const id of removable) {
          if (m.sessions[id] && m.sessions[id].at <= cutoff) {
            delete m.sessions[id]
          }
        }
        return true
      },
      false,
    )

    return { removed, skipped }
  }
}
