import { isUtf8 } from "node:buffer"
import fs from "node:fs/promises"
import path from "node:path"
import { decodeUtf8Bytes, joinBom, splitBom } from "./bom.js"

export type Hunk =
  | { readonly type: "add"; readonly path: string; readonly contents: string }
  | { readonly type: "delete"; readonly path: string }
  | {
      readonly type: "update"
      readonly path: string
      readonly movePath?: string
      readonly chunks: ReadonlyArray<UpdateFileChunk>
    }

export interface UpdateFileChunk {
  readonly oldLines: ReadonlyArray<string>
  readonly newLines: ReadonlyArray<string>
  readonly changeContext?: string
  readonly endOfFile?: boolean
}

const stripHeredoc = (input: string) =>
  input.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? input

function isBoundary(line: string) {
  return (
    line === "*** End Patch" ||
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Update File: ")
  )
}

function parseAdd(
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  filePath: string,
): { content: string; next: number } {
  const content: string[] = []
  let index = start
  while (index < end && !isBoundary(lines[index]!.trim())) {
    if (!lines[index]!.startsWith("+")) {
      const line = lines[index]!.trim()
      throw new Error(`Invalid hunk at line ${index + 1}: Invalid Add File line for '${filePath}': expected '+', got '${line}'`)
    }
    content.push(`${lines[index]!.slice(1)}\n`)
    index++
  }
  return { content: content.join(""), next: index }
}

function parseUpdate(
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  filePath: string,
  hunkLine: number,
): { chunks: ReadonlyArray<UpdateFileChunk>; next: number } {
  const chunks: Array<{
    oldLines: string[]
    newLines: string[]
    changeContext?: string
    endOfFile?: boolean
  }> = []
  let index = start
  let afterEndOfFile = false
  while (index < end) {
    const line = lines[index]!
    const updateLine = line.trimEnd()
    if (afterEndOfFile) {
      if (updateLine === "") {
        index++
        continue
      }
      if (updateLine === "@@" || updateLine.startsWith("@@ ")) afterEndOfFile = false
      else if (isBoundary(updateLine)) break
      else {
        throw new Error(`Invalid hunk at line ${index + 1}: Expected @@ context marker, got '${line}'`)
      }
    }
    if (updateLine === "*** End of File") {
      const chunk = chunks.at(-1)
      if (chunk && chunk.oldLines.length === 0 && chunk.newLines.length === 0) {
        throw new Error(`Invalid hunk at line ${index + 1}: Update hunk does not contain any lines`)
      }
      if (chunk) {
        chunk.endOfFile = true
        afterEndOfFile = true
      }
      index++
      continue
    }
    if (isBoundary(updateLine)) break
    if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
      const previous = chunks.at(-1)
      if (previous && previous.oldLines.length === 0 && previous.newLines.length === 0) {
        throw new Error(`Invalid hunk at line ${index + 1}: Unexpected empty @@ header`)
      }
      chunks.push({
        oldLines: [],
        newLines: [],
        changeContext: updateLine === "@@" ? undefined : updateLine.slice("@@ ".length),
      })
      index++
      continue
    }
    if (chunks.length === 0) chunks.push({ oldLines: [], newLines: [] })
    const chunk = chunks.at(-1)!
    if (line === "") {
      chunk.oldLines.push("")
      chunk.newLines.push("")
      index++
      continue
    }
    if (line.startsWith(" ")) {
      chunk.oldLines.push(line.slice(1))
      chunk.newLines.push(line.slice(1))
      index++
      continue
    }
    if (line.startsWith("-")) {
      chunk.oldLines.push(line.slice(1))
      index++
      continue
    }
    if (line.startsWith("+")) {
      chunk.newLines.push(line.slice(1))
      index++
      continue
    }
    throw new Error(`Invalid hunk at line ${index + 1}: Unexpected line '${line}' in update hunk for '${filePath}'`)
  }
  if (chunks.length === 0) {
    throw new Error(`Invalid hunk at line ${hunkLine + 1}: Update file hunk for '${filePath}' is empty`)
  }
  const last = chunks.at(-1)!
  if (last.oldLines.length === 0 && last.newLines.length === 0) {
    throw new Error(`Invalid hunk at line ${index + 1}: Update hunk does not contain any lines`)
  }
  return { chunks, next: index }
}

export function parsePatch(patchText: string): ReadonlyArray<Hunk> {
  const lines = stripHeredoc(patchText.trim())
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  const begin = lines[0]?.trim() === "*** Begin Patch" ? 0 : -1
  const end = lines.at(-1)?.trim() === "*** End Patch" ? lines.length - 1 : -1
  if (begin === -1) throw new Error("The first line of the patch must be '*** Begin Patch'")
  if (end === -1 || begin >= end) throw new Error("The last line of the patch must be '*** End Patch'")

  const hunks: Hunk[] = []
  let index = begin + 1
  while (index < end) {
    const line = lines[index]!
    const header = line.trim()
    if (header === "") {
      index++
      continue
    }
    if (header.startsWith("*** Add File: ")) {
      const filePath = header.slice("*** Add File: ".length).trim()
      const parsed = parseAdd(lines, index + 1, end, filePath)
      hunks.push({ type: "add", path: filePath, contents: parsed.content })
      index = parsed.next
      continue
    }
    if (header.startsWith("*** Delete File: ")) {
      const filePath = header.slice("*** Delete File: ".length).trim()
      hunks.push({ type: "delete", path: filePath })
      index++
      continue
    }
    if (header.startsWith("*** Update File: ")) {
      const filePath = header.slice("*** Update File: ".length).trim()
      let next = index + 1
      let movePath: string | undefined
      const move = lines[next]?.trimEnd()
      if (move === "*** Move to:" || move?.startsWith("*** Move to: ")) {
        movePath = move.slice("*** Move to: ".length).trim()
        if (!movePath) throw new Error(`Move destination for '${filePath}' must not be empty`)
        next++
      }
      const parsed = parseUpdate(lines, next, end, filePath, index)
      hunks.push({ type: "update", path: filePath, movePath, chunks: parsed.chunks })
      index = parsed.next
      continue
    }
    throw new Error(`Invalid hunk at line ${index + 1}: '${header}'`)
  }
  return hunks
}

const exact = (left: string, right: string) => left === right
const rstrip = (left: string, right: string) => left.trimEnd() === right.trimEnd()
const trim = (left: string, right: string) => left.trim() === right.trim()
const normalized = (left: string, right: string) => normalize(left.trim()) === normalize(right.trim())
const normalize = (value: string) =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")

function matches(
  lines: ReadonlyArray<string>,
  pattern: ReadonlyArray<string>,
  offset: number,
  compare: (left: string, right: string) => boolean,
) {
  return pattern.every((line, index) => compare(lines[offset + index]!, line))
}

function seek(lines: ReadonlyArray<string>, pattern: ReadonlyArray<string>, start: number, eof = false) {
  if (pattern.length === 0) return -1
  if (eof) {
    const offset = lines.length - pattern.length
    if (offset < start) return -1
    for (const compare of [exact, rstrip, trim, normalized]) {
      if (matches(lines, pattern, offset, compare)) return offset
    }
    return -1
  }
  for (const compare of [exact, rstrip, trim, normalized]) {
    for (let offset = start; offset <= lines.length - pattern.length; offset++) {
      if (matches(lines, pattern, offset, compare)) return offset
    }
  }
  return -1
}

function computeReplacements(lines: ReadonlyArray<string>, filePath: string, chunks: ReadonlyArray<UpdateFileChunk>) {
  const replacements: Array<readonly [start: number, remove: number, insert: ReadonlyArray<string>]> = []
  let lineIndex = 0
  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const context = seek(lines, [chunk.changeContext], lineIndex)
      if (context === -1) throw new Error(`Failed to find context '${chunk.changeContext}' in ${filePath}`)
      lineIndex = context + 1
    }
    if (chunk.oldLines.length === 0) {
      replacements.push([lines.length, 0, chunk.newLines])
      continue
    }
    let oldLines = chunk.oldLines
    let newLines = chunk.newLines
    let found = seek(lines, oldLines, lineIndex, chunk.endOfFile)
    if (found === -1 && oldLines.at(-1) === "") {
      oldLines = oldLines.slice(0, -1)
      if (newLines.at(-1) === "") newLines = newLines.slice(0, -1)
      found = seek(lines, oldLines, lineIndex, chunk.endOfFile)
    }
    if (found === -1) {
      throw new Error(`Failed to find expected lines in ${filePath}:\n${chunk.oldLines.join("\n")}`)
    }
    replacements.push([found, oldLines.length, newLines])
    lineIndex = found + oldLines.length
  }
  return replacements.sort((left, right) => left[0] - right[0])
}

export function deriveUpdatedContent(
  filePath: string,
  chunks: ReadonlyArray<UpdateFileChunk>,
  original: string,
): { content: string; bom: boolean } {
  const source = splitBom(original)
  const hadCrLf = source.text.includes("\r\n")
  const normalizedText = hadCrLf ? source.text.replaceAll("\r\n", "\n") : source.text
  const lines = normalizedText.split("\n")
  if (lines.at(-1) === "") lines.pop()
  const replacements = computeReplacements(lines, filePath, chunks)
  for (const [start, remove, insert] of replacements.reverse()) {
    lines.splice(start, remove, ...insert)
  }
  lines.push("")
  const joined = lines.join(hadCrLf ? "\r\n" : "\n")
  const next = splitBom(joined)
  return { content: next.text, bom: source.bom || next.bom }
}

export async function applyPatch(
  patchText: string,
  baseDir?: string,
): Promise<{ applied: string[] }> {
  const root = baseDir ? path.resolve(baseDir) : process.cwd()
  const hunks = parsePatch(patchText)
  if (hunks.length === 0) throw new Error("patch rejected: empty patch")

  // Phase 1: Prepare & verify all hunks in memory before touching disk
  type Op =
    | { kind: "write"; target: string; bytes: Buffer; summary: string }
    | { kind: "delete"; target: string; summary: string }
    | { kind: "move"; from: string; to: string; bytes: Buffer; summary: string }

  const ops: Op[] = []
  for (const hunk of hunks) {
    const target = path.resolve(root, hunk.path)
    if (hunk.type === "add") {
      await fs.mkdir(path.dirname(target), { recursive: true })
      ops.push({
        kind: "write",
        target,
        bytes: Buffer.from(hunk.contents, "utf8"),
        summary: `Added ${hunk.path}`,
      })
    } else if (hunk.type === "delete") {
      const stat = await fs.stat(target).catch(() => null)
      if (!stat || stat.isDirectory()) throw new Error(`Cannot delete missing or directory path: ${hunk.path}`)
      ops.push({ kind: "delete", target, summary: `Deleted ${hunk.path}` })
    } else if (hunk.type === "update") {
      const rawBytes = await fs.readFile(target).catch(() => {
        throw new Error(`File not found for update: ${hunk.path}`)
      })
      if (!isUtf8(rawBytes)) throw new Error(`File is not valid UTF-8: ${hunk.path}`)
      const { bom, text } = decodeUtf8Bytes(rawBytes)
      const derived = deriveUpdatedContent(hunk.path, hunk.chunks, joinBom(text, bom))
      const outBytes = Buffer.from(joinBom(derived.content, derived.bom), "utf8")
      if (hunk.movePath) {
        const dest = path.resolve(root, hunk.movePath)
        await fs.mkdir(path.dirname(dest), { recursive: true })
        ops.push({
          kind: "move",
          from: target,
          to: dest,
          bytes: outBytes,
          summary: `Updated & moved ${hunk.path} -> ${hunk.movePath}`,
        })
      } else {
        ops.push({
          kind: "write",
          target,
          bytes: outBytes,
          summary: `Updated ${hunk.path}`,
        })
      }
    }
  }

  // Phase 2: Commit atomically
  const applied: string[] = []
  for (const op of ops) {
    if (op.kind === "write") {
      const tmp = `${op.target}.tmp.${process.pid}.${Date.now()}`
      await fs.writeFile(tmp, op.bytes)
      await fs.rename(tmp, op.target)
    } else if (op.kind === "delete") {
      await fs.unlink(op.target)
    } else if (op.kind === "move") {
      const tmp = `${op.to}.tmp.${process.pid}.${Date.now()}`
      await fs.writeFile(tmp, op.bytes)
      await fs.rename(tmp, op.to)
      if (op.from !== op.to) await fs.unlink(op.from)
    }
    applied.push(op.summary)
  }

  return { applied }
}
