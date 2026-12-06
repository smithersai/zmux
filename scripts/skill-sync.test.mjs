import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function stripCodeFromMarkdown(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n")
  const prose = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const noInline = line.replace(/`[^`]*`/g, "")
    prose.push({ lineNumber: i + 1, text: noInline })
  }
  return prose
}

function extractMcpToolNames() {
  const src = readFileSync(join(ROOT, "src", "cli", "mcp_tools.zig"), "utf8")
  const names = [...src.matchAll(/\.name\s*=\s*"(zmux_[a-z0-9_]+)"/g)].map((m) => m[1])
  assert.ok(names.length >= 9, `expected >= 9 MCP tools in src/cli/mcp_tools.zig, found ${names.length}`)
  return names
}

test("root SKILL.md and skills/zmux/SKILL.md exist and are byte-for-byte identical", () => {
  const rootSkill = readFileSync(join(ROOT, "SKILL.md"), "utf8")
  const nestedSkill = readFileSync(join(ROOT, "skills", "zmux", "SKILL.md"), "utf8")
  assert.equal(rootSkill, nestedSkill, "SKILL.md and skills/zmux/SKILL.md must stay identical")
  assert.match(rootSkill, /^---\nname: zmux\ndescription: .+\n---\n/, "SKILL.md must have valid YAML frontmatter")
})

test("SKILL.md, docs/agents.md, and README.md document every verified MCP tool", () => {
  const tools = extractMcpToolNames()
  for (const rel of ["SKILL.md", "docs/agents.md", "README.md"]) {
    const content = readFileSync(join(ROOT, rel), "utf8")
    for (const tool of tools) {
      assert.ok(content.includes(`\`${tool}\``), `${rel} is missing MCP tool \`${tool}\``)
    }
  }
})

test("SKILL.md, docs/agents.md, and README.md follow public copy and link rules", () => {
  for (const rel of ["SKILL.md", "docs/agents.md", "README.md"]) {
    const full = join(ROOT, rel)
    const content = readFileSync(full, "utf8")
    assert.ok(!content.toLowerCase().includes("jjhub"), `${rel} must not mention internal codename`)
    assert.ok(!content.includes("—"), `${rel} must not contain em dashes`)

    for (const { lineNumber, text } of stripCodeFromMarkdown(content)) {
      assert.ok(!text.includes(";"), `${rel}:${lineNumber} prose must not contain semicolons: ${text}`)
    }

    for (const match of content.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
      const target = match[1].trim()
      if (!target || /^(https?:|mailto:|#)/.test(target)) continue
      const resolved = resolve(dirname(full), target)
      assert.ok(existsSync(resolved), `${rel} has broken relative link: ${target}`)
    }
  }
})
