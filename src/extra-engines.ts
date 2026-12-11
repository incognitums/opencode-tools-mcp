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
