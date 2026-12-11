# `opencode-tools-mcp`

Standalone **Model Context Protocol (MCP)** server exposing the core file-editing, patching, reading, globbing, and web-fetching engines extracted from OpenCode v2.5.1 (`packages/core/src/tool/`)—with **zero LLM/agent-loop overhead**.

Designed to run alongside **WinHelm MCP** via `winhelm-console-gateway` (`exposeInMainGateway: true`).

---

## Included Tools (`oc_*`)

| Tool | Source Engine | Key Capabilities |
| :--- | :--- | :--- |
| **`oc_edit`** | `src/edit-engine.ts` | • **3-tier fuzzy match:** Exact → Unicode normalization (smart quotes `‘’“”`, dashes `–—`, non-breaking spaces) → Line-level trailing-whitespace match.<br>• **Line-ending & BOM preservation:** Uses LCS (`withRegionEndings`) to preserve `CRLF`/`LF` per line and retains UTF-8 BOM.<br>• **Multi-edit:** Apply sequential `edits[]` atomically in one write.<br>• **Line-voting `missHint`:** Suggests the closest matching lines with line numbers when `oldString` misses. |
| **`oc_patch`** | `src/patch-engine.ts` | • Applies multi-file atomic patches in `*** Begin Patch` ... `*** End Patch` format (`*** Add File:`, `*** Update File:`, `*** Move to:`, `*** Delete File:`).<br>• Validates all hunks in memory before committing atomically to disk. |
| **`oc_read`** | `src/read-engine.ts` | • Reads text files with 1-based `<line>: <content>` prefixes and pagination (`offset`, `limit`, `next_offset`).<br>• Supports negative `offset` (e.g., `-50` for trailing lines) and detects binary files automatically. |
| **`oc_glob`** | `src/extra-engines.ts` | • Scans files using `Bun.Glob` (ignoring `.git`, `node_modules`, `dist`, etc.) and sorts results by **most recently modified (`mtime`) first**. |
| **`oc_grep`** | `src/extra-engines.ts` | • Searches file contents via regex or literal matching, sorted by **most recently modified (`mtime`) first** with 1-based line numbers. |
| **`oc_webfetch`** | `src/extra-engines.ts` + `src/html-markdown.ts` | • Fetches HTTP/HTTPS URLs and converts HTML to clean Markdown using OpenCode's native streaming `htmlparser2` converter. |
| **`oc_execute`** | `src/codemode-engine.ts` | • **OpenCode Code Mode sandbox:** Runs async JS/TS scripts with `tools` (`read`, `edit`, `patch`, `glob`, `grep`, `webfetch`), `cwd`, `path`, and `console` injected so multi-file workflows finish in **1 tool call**. |

---

## Quick Start & Testing

```powershell
cd D:\mcp\opencode-tools-mcp
bun install
bun run test
```

### Standalone MCP Config (`stdio`)
```json
{
  "mcpServers": {
    "opencode-tools": {
      "command": "bun",
      "args": ["run", "D:\\mcp\\opencode-tools-mcp\\src\\server.ts"]
    }
  }
}
```

### WinHelm Console Gateway Integration
Configured in `D:\mcp\winhelm-console-gateway\config.json` under `localBridges` on port `19991` with `"exposeInMainGateway": true` so all 7 `oc_*` tools merge into the main Gateway `/mcp` endpoint (`18788`).
