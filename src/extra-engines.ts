import fs from "node:fs/promises"
import path from "node:path"
import { convertHTMLToMarkdown } from "./html-markdown.js"

const DEFAULT_IGNORES = new Set([".git", "node_modules", ".next", "dist", "build", "__pycache__", ".venv"])

export async function globFiles(options: {
  pattern: string
  cwd?: string
  hidden?: boolean
  limit?: number
}): Promise<{ root: string; count: number; truncated: boolean; files: Array<{ path: string; mtimeMs: number }> }> {
  const root = path.resolve(options.cwd ?? process.cwd())
  const limit = Math.min(Math.max(1, options.limit ?? 100), 1000)
  const glob = new Bun.Glob(options.pattern)
  const matches: Array<{ path: string; mtimeMs: number }> = []

  for await (const rel of glob.scan({ cwd: root, dot: options.hidden === true, onlyFiles: true })) {
    const parts = rel.split(/[\\/]/)
    if (parts.some((p) => DEFAULT_IGNORES.has(p))) continue
    const full = path.join(root, rel)
    const st = await fs.stat(full).catch(() => null)
    if (!st) continue
    matches.push({ path: full, mtimeMs: st.mtimeMs })
  }

  matches.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const truncated = matches.length > limit
  return {
    root,
    count: Math.min(matches.length, limit),
    truncated,
    files: matches.slice(0, limit),
  }
}

export interface GrepMatch {
  path: string
  line: number
  text: string
  mtimeMs: number
}

export async function grepFiles(options: {
  pattern: string
  path?: string
  include?: string
  literal?: boolean
  caseSensitive?: boolean
  limit?: number
}): Promise<{ root: string; count: number; truncated: boolean; matches: GrepMatch[] }> {
  if (!options.pattern) throw new Error("Pattern must not be empty")
  const target = path.resolve(options.path ?? process.cwd())
  const stat = await fs.stat(target).catch(() => null)
  if (!stat) throw new Error(`Search path not found: ${options.path ?? "."}`)

  const limit = Math.min(Math.max(1, options.limit ?? 100), 500)
  const caseSensitive = options.caseSensitive !== false
  const literal = options.literal === true
  const flags = caseSensitive ? "g" : "gi"
  const regex = literal
    ? new RegExp(options.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
    : new RegExp(options.pattern, flags)

  const candidateFiles: Array<{ full: string; mtimeMs: number }> = []
  if (stat.isFile()) {
    candidateFiles.push({ full: target, mtimeMs: stat.mtimeMs })
  } else {
    const globPattern = options.include ? `**/${options.include.replace(/^\*\*\/?/, "")}` : "**/*"
    const glob = new Bun.Glob(globPattern)
    for await (const rel of glob.scan({ cwd: target, dot: false, onlyFiles: true })) {
      const parts = rel.split(/[\\/]/)
      if (parts.some((p) => DEFAULT_IGNORES.has(p))) continue
      const full = path.join(target, rel)
      const st = await fs.stat(full).catch(() => null)
      if (!st || !st.isFile()) continue
      candidateFiles.push({ full, mtimeMs: st.mtimeMs })
    }
  }

  // OpenCode's signature behavior: search & present most recently modified files first
  candidateFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const matches: GrepMatch[] = []
  let truncated = false

  for (const file of candidateFiles) {
    if (matches.length >= limit) {
      truncated = true
      break
    }
    const raw = await fs.readFile(file.full).catch(() => null)
    if (!raw) continue
    const probe = raw.subarray(0, Math.min(raw.length, 8192))
    if (probe.includes(0)) continue

    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw)
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!
      regex.lastIndex = 0
      if (regex.test(lineText)) {
        if (matches.length >= limit) {
          truncated = true
          break
        }
        const preview = lineText.length > 300 ? `${lineText.slice(0, 300)}…` : lineText
        matches.push({
          path: file.full,
          line: i + 1,
          text: preview,
          mtimeMs: file.mtimeMs,
        })
      }
    }
  }

  return {
    root: target,
    count: matches.length,
    truncated,
    matches,
  }
}

export async function webFetch(options: {
  url: string
  format?: "markdown" | "text" | "html"
  timeoutSeconds?: number
}): Promise<{ url: string; contentType: string; output: string }> {
  const parsed = new URL(options.url)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("URL must use http:// or https://")
  }
  const format = options.format ?? "markdown"
  const timeoutMs = Math.min(Math.max(1, options.timeoutSeconds ?? 30), 120) * 1000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(parsed.href, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OpenCode-Tools-MCP/1.0",
        Accept: "text/markdown;q=1.0, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1",
      },
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }
    const contentType = res.headers.get("content-type") ?? "text/plain"
    const rawText = await res.text()
    let output = rawText
    if (contentType.includes("text/html") && format === "markdown") {
      output = convertHTMLToMarkdown(rawText)
    } else if (contentType.includes("text/html") && format === "text") {
      output = convertHTMLToMarkdown(rawText).replace(/[#*_`[\]()>-]/g, "")
    }
    return { url: res.url || parsed.href, contentType, output }
  } finally {
    clearTimeout(timer)
  }
}
