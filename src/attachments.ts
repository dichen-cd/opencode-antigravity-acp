import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * 80% of agy's 30 MiB decoded-image limit per prompt.
 * Keeping a headroom margin avoids hitting hard upstream payload rejections.
 */
export const MAX_PROMPT_IMAGE_BYTES = 24 * 1024 * 1024

/** Cap for inline decoded text attachments (text/*, JSON, XML, YAML, etc.). */
export const MAX_INLINE_TEXT_BYTES = 64 * 1024

/** Hard cap for staging a single PDF / audio / video attachment to disk. */
export const MAX_STAGED_MEDIA_BYTES = 50 * 1024 * 1024

const TEXT_MIME_RE =
  /^(?:text\/[\w.+-]+|application\/(?:(?:[\w.+-]+\+)?(?:json|xml)|javascript|ecmascript|typescript|x-javascript|x-yaml|yaml|toml|sql|x-sh|x-httpd-php|csv))$/i

const MULTIMODAL_MEDIA_RE = /^(?:application\/pdf|audio\/[\w.+-]+|video\/[\w.+-]+)$/i

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/flac": ".flac",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
}

export function normalizeMimeType(mediaType: string): string {
  return String(mediaType ?? "").toLowerCase().split(";")[0].trim()
}

export function isTextMimeType(mediaType: string): boolean {
  return TEXT_MIME_RE.test(normalizeMimeType(mediaType))
}

export function isMultimodalMediaMimeType(mediaType: string): boolean {
  return MULTIMODAL_MEDIA_RE.test(normalizeMimeType(mediaType))
}

export function decodedBase64ByteLength(b64: string): number {
  const clean = b64.replace(/\s+/g, "")
  if (clean.length === 0) return 0
  let padding = 0
  if (clean.endsWith("==")) padding = 2
  else if (clean.endsWith("=")) padding = 1
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

function decodeBytesFromAttachment(
  data: Uint8Array | string | URL,
  base64FromData?: (d: Uint8Array | string | URL) => string | undefined,
): Buffer | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof data === "string") {
    const b64 = base64FromData ? base64FromData(data) : undefined
    if (b64) {
      if (decodedBase64ByteLength(b64) > MAX_STAGED_MEDIA_BYTES) return undefined
      try {
        return Buffer.from(b64, "base64")
      } catch {
        return undefined
      }
    }
    // Plain data:text/...;charset=utf-8,<uri-encoded>
    if (data.startsWith("data:") && !data.includes(";base64,")) {
      const comma = data.indexOf(",")
      if (comma >= 0) {
        try {
          return Buffer.from(decodeURIComponent(data.slice(comma + 1)), "utf8")
        } catch {
          return Buffer.from(data.slice(comma + 1), "utf8")
        }
      }
    }
  }
  return undefined
}

/**
 * Decodes a text-like attachment (text/*, JSON, XML, YAML, etc.) to UTF-8 text,
 * capping output at `maxBytes` so huge attached logs cannot blow out the prompt.
 */
export function decodeTextAttachment(
  data: Uint8Array | string | URL,
  base64FromData?: (d: Uint8Array | string | URL) => string | undefined,
  maxBytes = MAX_INLINE_TEXT_BYTES,
): string | undefined {
  const buf = decodeBytesFromAttachment(data, base64FromData)
  if (!buf || buf.length === 0) return undefined
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    if (buf.length <= maxBytes) {
      return decoder.decode(buf)
    }
    // Slice slightly safely and decode with non-fatal on boundary truncation
    const head = new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, maxBytes))
    return `${head}\n... [truncated ${buf.length - maxBytes} bytes]`
  } catch {
    return undefined
  }
}

export function defaultAttachmentRootDir(): string {
  return path.join(os.tmpdir(), "opencode-antigravity-acp-attachments")
}

function safeSessionDirSegment(sessionID: string): string {
  const cleaned = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
  if (cleaned.length > 0 && cleaned === sessionID && sessionID.length <= 64) {
    return cleaned
  }
  const hash = crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 12)
  return `${cleaned || "session"}_${hash}`
}

function extensionForMedia(mediaType: string, filename?: string): string {
  const norm = normalizeMimeType(mediaType)
  if (MIME_TO_EXT[norm]) return MIME_TO_EXT[norm]
  if (filename) {
    const ext = path.extname(filename).toLowerCase()
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  return ".bin"
}

/**
 * Stages a PDF / audio / video attachment into a private session-scoped temp
 * directory inside `os.tmpdir()` (accessible to `agy`'s sandboxed `read_file`),
 * returning the absolute path on success or `undefined` on failure.
 */
export function stageMediaAttachment(opts: {
  readonly sessionID: string
  readonly data: Uint8Array | string | URL
  readonly mediaType: string
  readonly filename?: string
  readonly rootDir?: string
  readonly base64FromData?: (d: Uint8Array | string | URL) => string | undefined
}): string | undefined {
  if (!opts.sessionID) return undefined
  const buf = decodeBytesFromAttachment(opts.data, opts.base64FromData)
  if (!buf || buf.length === 0 || buf.length > MAX_STAGED_MEDIA_BYTES) return undefined

  const root = opts.rootDir ?? defaultAttachmentRootDir()
  const sessionDir = path.join(root, safeSessionDirSegment(opts.sessionID))
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16)
  const ext = extensionForMedia(opts.mediaType, opts.filename)
  const filePath = path.join(sessionDir, `${hash}${ext}`)

  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    if (!fs.existsSync(filePath)) {
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
      fs.writeFileSync(tmp, buf, { mode: 0o600 })
      try {
        fs.renameSync(tmp, filePath)
      } catch {
        try { fs.rmSync(tmp, { force: true }) } catch {}
      }
    }
    return filePath
  } catch {
    return undefined
  }
}

/**
 * Removes all staged media attachments belonging to `sessionID`. Never throws.
 */
export function cleanupSessionAttachments(sessionID: string, rootDir?: string): void {
  if (!sessionID) return
  const root = rootDir ?? defaultAttachmentRootDir()
  const sessionDir = path.join(root, safeSessionDirSegment(sessionID))
  try {
    const stat = fs.lstatSync(sessionDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return
    fs.rmSync(sessionDir, { recursive: true, force: true })
  } catch {}
}
