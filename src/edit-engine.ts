import { isUtf8 } from "node:buffer"
import fs from "node:fs/promises"
import path from "node:path"
import { decodeUtf8Bytes, joinBom } from "./bom.js"

const crlf = "\r\n"
const hintLines = 12
const hintLineLength = 200

interface Match {
  readonly start: number
  readonly end: number
}

const normalizeForMatch = (value: string) =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")

const findOccurrences = (content: string, search: string): Match[] => {
  const result: Match[] = []
  let offset = 0
  while ((offset = content.indexOf(search, offset)) !== -1) {
    result.push({ start: offset, end: offset + search.length })
    offset += search.length
  }
  return result
}

const findLineOccurrences = (content: string, search: string): Match[] => {
  const trailingNewline = search.endsWith("\n")
  const expected = search.split("\n")
  if (trailingNewline) expected.pop()
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)]
    .filter((match) => match[0] !== "")
    .map((match) => {
      const newline = match[0].endsWith("\n")
      const text = newline ? match[0].slice(0, -1) : match[0]
      return {
        start: match.index!,
        end: match.index! + match[0].length,
        text,
        contentEnd: match.index! + text.length - (text.endsWith("\r") ? 1 : 0),
        newline,
      }
    })
  const candidates = lines.flatMap((line, index) => {
    const actual = lines.slice(index, index + expected.length)
    if (actual.length !== expected.length) return []
    if (
      !actual.every(
        (item, lineIndex) =>
          normalizeForMatch(item.text.trimEnd()) === normalizeForMatch(expected[lineIndex].trimEnd()),
      )
    ) {
      return []
    }
    const last = actual.at(-1)!
    if (trailingNewline && !last.newline) return []
    return [{ start: line.start, end: trailingNewline ? last.end : last.contentEnd }]
  })
  return candidates.reduce<Match[]>((result, candidate) => {
    if (result.some((match) => match.end > candidate.start && match.start < candidate.end)) return result
    result.push(candidate)
    return result
  }, [])
}

const hasBareLf = (text: string) => {
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (index === 0 || text.charCodeAt(index - 1) !== 13) return true
  }
  return false
}

const lineEnding = (text: string, fallback: string) => {
  if (!text.includes(crlf)) return text.includes("\n") ? "\n" : fallback
  const crlfCount = text.split(crlf).length - 1
  const lfCount = text.split("\n").length - 1 - crlfCount
  if (crlfCount === lfCount) return fallback
  return crlfCount > lfCount ? crlf : "\n"
}

const alignLines = (before: string[], after: string[]) => {
  const width = after.length + 1
  const table = new Uint32Array((before.length + 1) * width)
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const result: (number | undefined)[] = []
  const gap = { before: [] as number[], after: [] as number[] }
  const flush = () => {
    gap.after.forEach((j, k) => (result[j] = gap.before[k]))
    gap.before = []
    gap.after = []
  }
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush()
      result[j++] = i++
      continue
    }
    if (table[(i + 1) * width + j] >= table[i * width + j + 1]) gap.before.push(i++)
    else gap.after.push(j++)
  }
  while (i < before.length) gap.before.push(i++)
  while (j < after.length) gap.after.push(j++)
  flush()
  return result
}

const withRegionEndings = (region: string, replacement: string, fallback: string) => {
  if (!replacement.includes("\n")) return replacement
  if (!region.includes("\n")) return fallback === "\n" ? replacement : replacement.replaceAll("\n", fallback)
  if (fallback === "\n" && !region.includes(crlf)) return replacement
  if (fallback === crlf && !hasBareLf(region)) return replacement.replaceAll("\n", crlf)
  const before = region.split(/\r?\n/)
  const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0])
  const after = replacement.split("\n")
  const key = (line: string) => normalizeForMatch(line.trimEnd())
  const source = alignLines(before.map(key), after.map(key))
  return after
    .map((line, index) => (index === after.length - 1 ? line : line + (endings[source[index]!] ?? fallback)))
    .join("")
}

const countBefore = (positions: number[], offset: number) => {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (positions[middle] < offset) low = middle + 1
    else high = middle
  }
  return low
}

const matchView = (source: string, oldString: string, newString: string) => {
  const hasCr = source.includes("\r")
  const view = hasCr ? source.replaceAll(crlf, "\n") : source
  const search = oldString.replaceAll(crlf, "\n")
  const replacement = newString.replaceAll(crlf, "\n")
  const exact = findOccurrences(view, search)
  const unicode = exact.length > 0 ? [] : findOccurrences(normalizeForMatch(view), normalizeForMatch(search))
  const trailing = exact.length > 0 || unicode.length > 0 ? [] : findLineOccurrences(view, search)
  const found = exact.length > 0 ? exact : unicode.length > 0 ? unicode : trailing
  const tier = exact.length > 0 ? "exact" : unicode.length > 0 ? "unicode-normalized" : trailing.length > 0 ? "trailing-whitespace" : "none"
  if (!hasCr) {
    return {
      matches: found,
      tier,
      replace: () => replacement,
    }
  }
  const removed = [...source.matchAll(/\r\n/g)].map((match, index) => match.index! - index)
  const fileEnding = lineEnding(source, "\n")
  return {
    matches: found.map((match) => ({
      start: match.start + countBefore(removed, match.start),
      end: match.end + countBefore(removed, match.end),
    })),
    tier,
    replace: (match: Match) => {
      const region = source.slice(match.start, match.end)
      return withRegionEndings(region, replacement, lineEnding(region, fileEnding))
    },
  }
}

export const missHint = (source: string, oldString: string, newString: string): string | undefined => {
  const view = source.replaceAll(crlf, "\n")
  const replacement = newString.replaceAll(crlf, "\n")
  if (replacement.trim().length >= 20 && normalizeForMatch(view).includes(normalizeForMatch(replacement))) {
    return "newString is already in the file, so this edit may already be applied."
  }
  const key = (line: string) => normalizeForMatch(line).replace(/\s+/g, " ").trim()
  const distinct = (line: string) => /[\p{L}\p{N}]/u.test(line)
  const lines = view.split("\n")
  const search = oldString.replaceAll(crlf, "\n").split("\n")
  const positions = new Map<string, number[]>()
  lines.forEach((line, index) => {
    const value = key(line)
    if (!distinct(value)) return
    const found = positions.get(value)
    if (found) found.push(index)
    else positions.set(value, [index])
  })
  const votes = new Map<number, number>()
  const wanted = search.filter((line, offset) => {
    const value = key(line)
    if (!distinct(value)) return false
    for (const index of positions.get(value) ?? []) {
      votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1)
    }
    return true
  }).length
  const [start, count] = [...votes].reduce((best, vote) => (vote[1] > best[1] ? vote : best), [0, 0])
  if (count === 0 || count * 2 < wanted) return undefined
  const matched = search.flatMap((line, offset) => {
    const value = key(line)
    const index = start + offset
    return value !== "" && index >= 0 && index < lines.length && key(lines[index]) === value ? [index] : []
  })
  const from = matched[0]!
  const to = Math.min(matched.at(-1)! + 1, from + hintLines)
  return [
    "The closest lines in the file:",
    ...lines
      .slice(from, to)
      .map(
        (line, index) =>
          `${from + index + 1}: ${line.length > hintLineLength ? `${line.slice(0, hintLineLength)}…` : line}`,
      ),
  ].join("\n")
}

export interface EditSpec {
  oldString: string
  newString: string
  replaceAll?: boolean
}

export function applySingleEditInMemory(
  source: string,
  filePath: string,
  spec: EditSpec,
): { updated: string; replacements: number; tier: string } {
  if (spec.oldString === spec.newString) {
    throw new Error("No changes to apply: oldString and newString are identical.")
  }
  if (spec.oldString === "") {
    throw new Error("oldString must not be empty. Use write/patch to create or overwrite a file.")
  }
  const endingsOnly = spec.oldString.replaceAll("\r", "") === spec.newString.replaceAll("\r", "")
  const { matches, replace, tier } = endingsOnly
    ? { matches: findOccurrences(source, spec.oldString), replace: () => spec.newString, tier: "exact-endings" }
    : matchView(source, spec.oldString, spec.newString)
  const replacements = matches.length
  if (replacements === 0) {
    const hint = missHint(source, spec.oldString, spec.newString)
    throw new Error(
      `Could not find oldString in ${filePath}. It must match closely, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`,
    )
  }
  if (replacements > 1 && spec.replaceAll !== true) {
    throw new Error(
      `Found ${replacements} matches for oldString in ${filePath}, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true.`,
    )
  }
  const selected = spec.replaceAll === true ? matches : matches.slice(0, 1)
  const updated = [
    ...selected.flatMap((match, index) => [
      source.slice(selected[index - 1]?.end ?? 0, match.start),
      replace(match),
    ]),
    source.slice(selected.at(-1)?.end ?? 0),
  ].join("")
  if (updated === source) {
    throw new Error(
      endingsOnly
        ? `No changes to apply: ${filePath} already has those line endings.`
        : `No changes to apply: the edit leaves ${filePath} unchanged.`,
    )
  }
  return { updated, replacements, tier }
}

export async function editFile(
  filePath: string,
  edits: EditSpec[],
): Promise<{ path: string; totalReplacements: number; details: Array<{ index: number; replacements: number; tier: string }> }> {
  const resolved = path.resolve(filePath)
  const stat = await fs.stat(resolved).catch(() => null)
  if (!stat) throw new Error(`File not found: ${filePath}`)
  if (stat.isDirectory()) throw new Error(`Path is a directory, not a file: ${filePath}`)

  const rawBytes = await fs.readFile(resolved)
  if (!isUtf8(rawBytes)) {
    throw new Error(`Unable to edit ${filePath}: file is not valid UTF-8.`)
  }
  const { bom, text: initialSource } = decodeUtf8Bytes(rawBytes)
  let current = initialSource
  const details: Array<{ index: number; replacements: number; tier: string }> = []
  let totalReplacements = 0

  for (let i = 0; i < edits.length; i++) {
    try {
      const res = applySingleEditInMemory(current, filePath, edits[i]!)
      current = res.updated
      totalReplacements += res.replacements
      details.push({ index: i + 1, replacements: res.replacements, tier: res.tier })
    } catch (error) {
      if (edits.length > 1) {
        const msg = error instanceof Error ? error.message : String(error)
        throw new Error(`[edit #${i + 1}/${edits.length}] ${msg}`)
      }
      throw error
    }
  }

  const finalBytes = Buffer.from(joinBom(current, bom), "utf8")
  const tempPath = `${resolved}.tmp.${process.pid}.${Date.now()}`
  await fs.writeFile(tempPath, finalBytes)
  await fs.rename(tempPath, resolved)

  return { path: resolved, totalReplacements, details }
}
