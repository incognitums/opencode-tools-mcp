import path from "node:path"
import { editFile, type EditSpec } from "./edit-engine.js"
import { globFiles, grepFiles, webFetch } from "./extra-engines.js"
import { applyPatch } from "./patch-engine.js"
import { readTarget } from "./read-engine.js"

const transpiler = new Bun.Transpiler({ loader: "ts" })

export interface CodeModeOptions {
  code: string
  cwd?: string
  timeoutMs?: number
  maxToolCalls?: number
}

export interface CodeModeResult {
  value: unknown
  logs: string[]
  toolCalls: number
  durationMs: number
}

export async function executeCodeMode(options: CodeModeOptions): Promise<CodeModeResult> {
  const root = path.resolve(options.cwd ?? process.cwd())
  const timeoutMs = Math.min(Math.max(100, options.timeoutMs ?? 30_000), 120_000)
  const maxToolCalls = Math.min(Math.max(1, options.maxToolCalls ?? 100), 500)
  const logs: string[] = []
  let toolCalls = 0
  let timedOut = false
  const startedAt = Date.now()

  const resolveInRoot = (p?: string) => {
    if (!p) return root
    return path.isAbsolute(p) ? p : path.resolve(root, p)
  }

  const guardCall = (name: string) => {
    if (timedOut) throw new Error(`CodeMode execution timed out before calling tools.${name}()`)
    toolCalls++
    if (toolCalls > maxToolCalls) {
      throw new Error(`CodeMode exceeded maxToolCalls limit (${maxToolCalls}) at tools.${name}()`)
    }
  }

  const pushLog = (level: string, args: unknown[]) => {
    if (logs.length >= 200) return
    const line = args
      .map((a) => {
        if (typeof a === "string") return a
        try {
          return JSON.stringify(a)
        } catch {
          return String(a)
        }
      })
      .join(" ")
    logs.push(level === "log" ? line : `[${level}] ${line}`)
  }

  const sandboxConsole = {
    log: (...args: unknown[]) => pushLog("log", args),
    info: (...args: unknown[]) => pushLog("info", args),
    warn: (...args: unknown[]) => pushLog("warn", args),
    error: (...args: unknown[]) => pushLog("error", args),
  }

  const tools = {
    read: async (input: string | { path: string; offset?: number; limit?: number }) => {
      guardCall("read")
      const opts = typeof input === "string" ? { path: input } : input
      return readTarget(resolveInRoot(opts.path), { offset: opts.offset, limit: opts.limit })
    },
    edit: async (input: {
      path: string
      oldString?: string
      newString?: string
      replaceAll?: boolean
      edits?: EditSpec[]
    }) => {
      guardCall("edit")
      const specs: EditSpec[] =
        input.edits && input.edits.length > 0
          ? input.edits
          : input.oldString !== undefined && input.newString !== undefined
            ? [{ oldString: input.oldString, newString: input.newString, replaceAll: input.replaceAll }]
            : []
      if (specs.length === 0) throw new Error("tools.edit requires (oldString + newString) or edits[]")
      return editFile(resolveInRoot(input.path), specs)
    },
    patch: async (input: string | { patchText: string; baseDir?: string }) => {
      guardCall("patch")
      const opts = typeof input === "string" ? { patchText: input } : input
      return applyPatch(opts.patchText, resolveInRoot(opts.baseDir))
    },
    glob: async (input: string | { pattern: string; cwd?: string; hidden?: boolean; limit?: number }) => {
      guardCall("glob")
      const opts = typeof input === "string" ? { pattern: input } : input
      return globFiles({
        pattern: opts.pattern,
        cwd: resolveInRoot(opts.cwd),
        hidden: opts.hidden,
        limit: opts.limit,
      })
    },
    grep: async (input: {
      pattern: string
      path?: string
      include?: string
      literal?: boolean
      caseSensitive?: boolean
      limit?: number
    }) => {
      guardCall("grep")
      return grepFiles({
        pattern: input.pattern,
        path: resolveInRoot(input.path),
        include: input.include,
        literal: input.literal,
        caseSensitive: input.caseSensitive,
        limit: input.limit,
      })
    },
    webfetch: async (input: string | { url: string; format?: "markdown" | "text" | "html"; timeoutSeconds?: number }) => {
      guardCall("webfetch")
      const opts = typeof input === "string" ? { url: input } : input
      return webFetch(opts)
    },
  }

  const wrappedSource = `async function __codemodeMain(tools: any, cwd: string, path: any, console: any) {\n${options.code}\n}\nexport default __codemodeMain;\n`
  const jsBody = transpiler.transformSync(wrappedSource).replace(/export\s+default\s+__codemodeMain\s*;?\s*$/, "return __codemodeMain;")
  const fn = new Function(jsBody)() as (
    tools: unknown,
    cwd: string,
    path: unknown,
    console: unknown,
  ) => Promise<unknown>

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`CodeMode execution timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  try {
    const value = await Promise.race([fn(tools, root, path, sandboxConsole), timeoutPromise])
    return {
      value,
      logs,
      toolCalls,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
