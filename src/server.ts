import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { editFile, type EditSpec } from "./edit-engine.js"
import { globFiles, webFetch } from "./extra-engines.js"
import { applyPatch } from "./patch-engine.js"
import { readTarget } from "./read-engine.js"

const server = new McpServer({
  name: "opencode-tools-mcp",
  version: "1.0.0",
})

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] }
}

function err(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return { isError: true, content: [{ type: "text" as const, text: message }] }
}

server.registerTool(
  "oc_edit",
  {
    description:
      "OpenCode smart file editor with 3-tier fuzzy matching (exact -> unicode quotes/dashes/spaces -> trailing-whitespace), LCS line-ending preservation (CRLF/LF), line-voting miss hints, and optional multi-edit support in one atomic write.",
    inputSchema: {
      path: z.string().describe("Target file path to edit"),
      oldString: z.string().optional().describe("Text to find and replace (for single edit)"),
      newString: z.string().optional().describe("Replacement text (for single edit)"),
      replaceAll: z.boolean().optional().describe("Replace every occurrence of oldString (default: false)"),
      edits: z
        .array(
          z.object({
            oldString: z.string().describe("Text to find and replace"),
            newString: z.string().describe("Replacement text"),
            replaceAll: z.boolean().optional().describe("Replace every occurrence (default: false)"),
          }),
        )
        .optional()
        .describe("Optional array of sequential edits to apply atomically in one pass"),
    },
  },
  async ({ path: filePath, oldString, newString, replaceAll, edits }) => {
    try {
      const specs: EditSpec[] = []
      if (edits && edits.length > 0) {
        specs.push(...edits)
      } else if (oldString !== undefined && newString !== undefined) {
        specs.push({ oldString, newString, replaceAll })
      } else {
        throw new Error("Provide either (oldString + newString) or a non-empty edits array.")
      }
      const result = await editFile(filePath, specs)
      const summary = result.details
        .map((d) => `#${d.index}: ${d.replacements} replacement(s) [${d.tier}]`)
        .join(", ")
      return ok(`Edited ${result.path} (${result.totalReplacements} total replacement(s): ${summary})`)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "oc_patch",
  {
    description:
      "Apply multi-file atomic patches using OpenCode's `*** Begin Patch` ... `*** End Patch` format (`*** Add File: <path>`, `*** Update File: <path>`, `*** Move to: <path>`, `*** Delete File: <path>` with `@@` context hunks and fuzzy line seeking).",
    inputSchema: {
      patchText: z.string().describe("Full patch text wrapped in *** Begin Patch and *** End Patch"),
      baseDir: z.string().optional().describe("Base directory for relative paths in the patch (defaults to cwd)"),
    },
  },
  async ({ patchText, baseDir }) => {
    try {
      const result = await applyPatch(patchText, baseDir)
      return ok(`Patch applied successfully:\n${result.applied.map((line) => `- ${line}`).join("\n")}`)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "oc_read",
  {
    description:
      "Read a text file (with 1-based line numbers `<line>: <content>`) or list directory entries with pagination. Supports negative offset (e.g. -50 for last 50 lines) and detects binary files.",
    inputSchema: {
      path: z.string().describe("File or directory path to read"),
      offset: z.number().int().optional().describe("1-based start line/entry, or negative offset from EOF"),
      limit: z.number().int().positive().optional().describe("Max lines or entries to return (default/max: 2000)"),
    },
  },
  async ({ path: targetPath, offset, limit }) => {
    try {
      const res = await readTarget(targetPath, { offset, limit })
      const header =
        res.type === "file"
          ? `[File: ${res.path} | lines ${res.offset}..${res.next ? res.next - 1 : res.totalLines} of ${res.totalLines}${res.next ? ` | next_offset=${res.next}` : ""}]`
          : `[Directory: ${res.path} | offset=${res.offset}${res.next ? ` | next_offset=${res.next}` : ""}]`
      return ok(`${header}\n${res.content}`)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "oc_glob",
  {
    description:
      "Find files matching a glob pattern (e.g. '**/*.ts'), sorted by most recently modified first.",
    inputSchema: {
      pattern: z.string().describe("Glob pattern to match"),
      cwd: z.string().optional().describe("Root directory to search (defaults to cwd)"),
      hidden: z.boolean().optional().describe("Include hidden dotfiles (default: false)"),
      limit: z.number().int().positive().optional().describe("Max results to return (default: 100)"),
    },
  },
  async ({ pattern, cwd, hidden, limit }) => {
    try {
      const res = await globFiles({ pattern, cwd, hidden, limit })
      if (res.files.length === 0) return ok("No files found.")
      const lines = res.files.map((f) => f.path)
      if (res.truncated) lines.push(`\n(Truncated at ${res.count} results)`)
      return ok(lines.join("\n"))
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "oc_webfetch",
  {
    description:
      "Fetch an HTTP/HTTPS URL and convert HTML to clean Markdown using OpenCode's native HTML-to-Markdown parser.",
    inputSchema: {
      url: z.string().url().describe("HTTP or HTTPS URL to fetch"),
      format: z.enum(["markdown", "text", "html"]).optional().describe("Output format (default: markdown)"),
      timeoutSeconds: z.number().positive().max(120).optional().describe("Request timeout in seconds (default: 30)"),
    },
  },
  async ({ url, format, timeoutSeconds }) => {
    try {
      const res = await webFetch({ url, format, timeoutSeconds })
      return ok(`[URL: ${res.url} | Content-Type: ${res.contentType}]\n\n${res.output}`)
    } catch (error) {
      return err(error)
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
