import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const allowAllCallback =
  /\bauthorize(?:Message|Query|Administration|Destroy|Subscription)\s*:\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:true\b|\{\s*return\s+true\b)/
const fence = /^\s*```/
const heading = /^#{1,6}\s/
const comment = /^\s*(?:\/\/|\/\*|\*)/
const sourceExtensions = [".ts", ".mts", ".js", ".mjs", ".cjs"]

interface AllowAllSite {
  readonly path: string
  readonly line: number
  readonly labeled: boolean
}

function filesBelow(directory: string, keep: (name: string) => boolean): string[] {
  return readdirSync(join(repositoryRoot, directory), { recursive: true, encoding: "utf8" })
    .filter(keep)
    .map((name) => join(directory, name))
    .sort()
}

function scannedPaths(): string[] {
  return [
    "README.md",
    ...filesBelow("docs", (name) => name.endsWith(".md")),
    ...filesBelow("examples", (name) =>
      sourceExtensions.some((extension) => name.endsWith(extension)),
    ),
  ]
}

function isDemoLabel(text: string): boolean {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s/)
    .some(
      (sentence) =>
        /\blocal (?:demo|demonstration|example)\b/i.test(sentence) && /\bonly\b/i.test(sentence),
    )
}

function commentAbove(lines: readonly string[], index: number): string {
  let cursor = index - 1
  while (cursor >= 0 && allowAllCallback.test(lines[cursor] ?? "")) cursor -= 1
  const commentLines: string[] = []
  while (cursor >= 0 && comment.test(lines[cursor] ?? "")) {
    commentLines.unshift(lines[cursor] ?? "")
    cursor -= 1
  }
  return commentLines.join(" ")
}

function paragraphBefore(lines: readonly string[], index: number): string {
  let cursor = index - 1
  while (cursor >= 0 && !fence.test(lines[cursor] ?? "")) cursor -= 1
  cursor -= 1
  while (cursor >= 0 && (lines[cursor] ?? "").trim() === "") cursor -= 1
  const paragraph: string[] = []
  while (cursor >= 0 && (lines[cursor] ?? "").trim() !== "" && !fence.test(lines[cursor] ?? "")) {
    paragraph.unshift(lines[cursor] ?? "")
    cursor -= 1
  }
  return paragraph.join(" ")
}

function proseAfter(lines: readonly string[], index: number): string {
  let cursor = index + 1
  while (cursor < lines.length && !fence.test(lines[cursor] ?? "")) cursor += 1
  cursor += 1
  const prose: string[] = []
  let insideCode = false
  for (; cursor < lines.length && !heading.test(lines[cursor] ?? ""); cursor += 1) {
    const line = lines[cursor] ?? ""
    if (fence.test(line)) {
      insideCode = !insideCode
      continue
    }
    if (!insideCode) prose.push(line)
  }
  return prose.join(" ")
}

function isLabeled(path: string, lines: readonly string[], index: number): boolean {
  if (isDemoLabel(commentAbove(lines, index))) return true
  if (!path.endsWith(".md")) return false
  return isDemoLabel(paragraphBefore(lines, index)) || isDemoLabel(proseAfter(lines, index))
}

function allowAllSites(): AllowAllSite[] {
  return scannedPaths().flatMap((path) => {
    const lines = readFileSync(join(repositoryRoot, path), "utf8").split("\n")
    return lines.flatMap((line, index) =>
      allowAllCallback.test(line)
        ? [{ path, line: index + 1, labeled: isLabeled(path, lines, index) }]
        : [],
    )
  })
}

describe("allow-all authorization callbacks in README.md, docs, and examples", () => {
  it("finds the allow-all callbacks that the examples use", () => {
    const paths = new Set(allowAllSites().map((site) => site.path))

    expect([...paths]).toEqual(
      expect.arrayContaining([
        "README.md",
        "docs/agents.md",
        "docs/virtual-actors.md",
        "examples/ticket-sale.ts",
        "examples/sqlite-quickstart.ts",
        "examples/failure-recovery/demo.ts",
        "examples/failure-recovery/worker.ts",
        "examples/at-least-once/demo.ts",
        "examples/at-least-once/effect-worker.ts",
      ]),
    )
  })

  it("labels each allow-all callback as a local demo in the sentence next to it", () => {
    const unlabeled = allowAllSites()
      .filter((site) => !site.labeled)
      .map((site) => `${site.path}:${site.line}`)

    expect(unlabeled).toEqual([])
  })
})
