import fs from "node:fs/promises"
import path from "node:path"

export const MAX_READ_LINES = 2000
export const MAX_READ_BYTES = 50 * 1024

export interface ReadResult {
  type: "file" | "directory"
  path: string
  offset: number
  next?: number
  totalLines?: number
  content: string
}

export async function readTarget(
  targetPath: string,
  options: { offset?: number; limit?: number } = {},
): Promise<ReadResult> {
  const resolved = path.resolve(targetPath)
  const stat = await fs.stat(resolved).catch(() => null)
  if (!stat) throw new Error(`File or directory not found: ${targetPath}`)

  if (stat.isDirectory()) {
    const entries = await fs.readdir(resolved, { withFileTypes: true })
    const sorted = entries
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((a, b) => a.localeCompare(b))
    const offset = Math.max(1, options.offset ?? 1)
    const limit = Math.min(Math.max(1, options.limit ?? MAX_READ_LINES), MAX_READ_LINES)
    const slice = sorted.slice(offset - 1, offset - 1 + limit)
    const next = offset - 1 + slice.length < sorted.length ? offset + slice.length : undefined
    return {
      type: "directory",
      path: resolved,
      offset,
      next,
      content: slice.join("\n"),
    }
  }

  const raw = await fs.readFile(resolved)
  // Check first 8KB for NUL bytes to detect binary files
  const probe = raw.subarray(0, Math.min(raw.length, 8192))
  if (probe.includes(0)) {
    throw new Error(`Cannot read binary file as text: ${targetPath} (${stat.size} bytes)`)
  }

  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw).replace(/^\uFEFF/, "")
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()

  const totalLines = lines.length
  const startLine = options.offset && options.offset < 0
    ? Math.max(1, totalLines + options.offset + 1)
    : Math.max(1, options.offset ?? 1)
  const maxLines = Math.min(Math.max(1, options.limit ?? MAX_READ_LINES), MAX_READ_LINES)

  const outLines: string[] = []
  let bytes = 0
  let currentLine = startLine

  while (currentLine <= totalLines && outLines.length < maxLines) {
    const lineText = lines[currentLine - 1]!
    const formatted = `${currentLine}: ${lineText}`
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1
    if (outLines.length > 0 && bytes + lineBytes > MAX_READ_BYTES) {
      break
    }
    outLines.push(formatted)
    bytes += lineBytes
    currentLine++
  }

  const next = currentLine <= totalLines ? currentLine : undefined
  return {
    type: "file",
    path: resolved,
    offset: startLine,
    next,
    totalLines,
    content: outLines.join("\n"),
  }
}
