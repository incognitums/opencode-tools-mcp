import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-tools-mcp-test-"))

try {
  const sampleFile = path.join(tmpDir, "sample.ts")
  await fs.writeFile(
    sampleFile,
    'const title = “Hello World”   \r\nfunction greet(name: string) {\r\n  return `${title}, ${name}!`\r\n}\r\n',
    "utf8",
  )

  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "src/server.ts"],
    cwd: "D:\\mcp\\opencode-tools-mcp",
  })

  const client = new Client({ name: "smoke-client", version: "1.0.0" })
  await client.connect(transport)

  const tools = await client.listTools()
  console.log("Registered tools:", tools.tools.map((t) => t.name))
  assert.equal(tools.tools.length, 7)

  // 1. Test oc_read
  const readRes = await client.callTool({ name: "oc_read", arguments: { path: sampleFile } })
  console.log("oc_read:\n" + (readRes.content as any)[0].text)

  // 2. Test oc_edit (unicode-normalized + CRLF preservation + multi-edit)
  const editRes = await client.callTool({
    name: "oc_edit",
    arguments: {
      path: sampleFile,
      edits: [
        { oldString: 'const title = "Hello World"', newString: 'const title = "Sawasdee"' },
        { oldString: "return `${title}, ${name}!`", newString: "return `${title} khrab, ${name}!`" },
      ],
    },
  })
  console.log("oc_edit:", (editRes.content as any)[0].text)
  const afterEdit = await fs.readFile(sampleFile, "utf8")
  assert.ok(afterEdit.includes("\r\n"), "CRLF should be preserved")
  assert.ok(afterEdit.includes('const title = "Sawasdee"'))
  assert.ok(afterEdit.includes("${title} khrab"))

  // 3. Test oc_edit missHint
  const missRes = await client.callTool({
    name: "oc_edit",
    arguments: {
      path: sampleFile,
      oldString: "function greet(name: string) {\n  return wrongLine()\n}",
      newString: "noop",
    },
  })
  assert.equal(missRes.isError, true)
  console.log("oc_edit missHint:\n" + (missRes.content as any)[0].text)

  // 4. Test oc_patch (Add + Update in one atomic patch)
  const patchText = [
    "*** Begin Patch",
    "*** Add File: added.txt",
    "+line one",
    "+line two",
    "*** Update File: sample.ts",
    "@@ function greet(name: string) {",
    "-  return `${title} khrab, ${name}!`",
    "+  return `${title} krub, ${name}!`",
    "*** End Patch",
  ].join("\n")

  const patchRes = await client.callTool({
    name: "oc_patch",
    arguments: { patchText, baseDir: tmpDir },
  })
  console.log("oc_patch:\n" + (patchRes.content as any)[0].text)
  const addedContent = await fs.readFile(path.join(tmpDir, "added.txt"), "utf8")
  assert.equal(addedContent, "line one\nline two\n")

  // 5. Test oc_glob
  const globRes = await client.callTool({
    name: "oc_glob",
    arguments: { pattern: "**/*", cwd: tmpDir },
  })
  console.log("oc_glob:\n" + (globRes.content as any)[0].text)

  // 6. Test oc_grep
  const grepRes = await client.callTool({
    name: "oc_grep",
    arguments: { pattern: "Sawasdee", path: tmpDir },
  })
  console.log("oc_grep:\n" + (grepRes.content as any)[0].text)
  assert.ok((grepRes.content as any)[0].text.includes("sample.ts:"))

  // 7. Test oc_execute (Code Mode sandbox)
  const execRes = await client.callTool({
    name: "oc_execute",
    arguments: {
      cwd: tmpDir,
      code: `
        const found = await tools.grep({ pattern: "krub" });
        await tools.edit({
          path: "sample.ts",
          oldString: "krub",
          newString: "khrab-v2"
        });
        const updated = await tools.read("sample.ts");
        console.log("Updated lines:", updated.totalLines);
        return { matches: found.count, updatedPreview: updated.content };
      `,
    },
  })
  assert.notEqual(execRes.isError, true)
  console.log("oc_execute:\n" + (execRes.content as any)[0].text)
  assert.ok((execRes.content as any)[0].text.includes("khrab-v2"))

  await client.close()
  console.log("\nALL SMOKE TESTS PASSED!")
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true })
}
