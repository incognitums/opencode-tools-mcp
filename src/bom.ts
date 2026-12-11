const BOM_CHAR = "\uFEFF"

export function splitBom(text: string): { bom: boolean; text: string } {
  const stripped = text.replace(/^\uFEFF+/, "")
  return { bom: stripped.length !== text.length, text: stripped }
}

export function joinBom(text: string, bom: boolean): string {
  const stripped = splitBom(text).text
  return bom ? BOM_CHAR + stripped : stripped
}

export function decodeUtf8Bytes(bytes: Uint8Array): { bom: boolean; text: string } {
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
  return splitBom(decoded)
}
