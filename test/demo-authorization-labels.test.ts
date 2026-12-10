import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const callbackName = String.raw`authorize(?:Message|Query|Administration|Destroy|Subscription)`
const identifier = String.raw`[A-Za-z_$][\w$]*`
const returnType = String.raw`(?:\s*:\s*[^{=\n]+)?`
const trueValue = String.raw`(?:true(?![\w$])|Promise\.resolve\(\s*true\s*\))`
const returnsTrue = String.raw`\{\s*return\s+${trueValue}`
const arrowToTrue = String.raw`(?:async\s*)?(?:\([^)]*\)|${identifier})${returnType}\s*=>\s*(?:${trueValue}|${returnsTrue})`
const functionToTrue = String.raw`(?:async\s+)?function\s*(?:${identifier})?\s*\([^)]*\)${returnType}\s*${returnsTrue}`
const inlineAllowAll = new RegExp(
  String.raw`^[^\n]*\b${callbackName}\s*:\s*(?:${arrowToTrue}|${functionToTrue})`,
)
const methodAllowAll = new RegExp(
  String.raw`^[^\n]*\b${callbackName}\s*\([^)]*\)${returnType}\s*${returnsTrue}`,
)
const namedAllowAll = [
  new RegExp(
    String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+(${identifier})(?:\s*:\s*[^=\n]+)?\s*=\s*(?:${arrowToTrue}|${functionToTrue})`,
  ),
  new RegExp(
    String.raw`^\s*(?:export\s+)?(?:async\s+)?function\s+(${identifier})\s*\([^)]*\)${returnType}\s*${returnsTrue}`,
  ),
]
const namedCallback = new RegExp(String.raw`\b${callbackName}\s*:\s*(${identifier})\s*(?:[,}]|$)`)
const shorthandCallback = new RegExp(String.raw`^\s*(${callbackName})\s*,?\s*$`)
const lookaheadLines = 4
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

function textFrom(lines: readonly string[], index: number): string {
  return lines.slice(index, index + lookaheadLines).join("\n")
}

function allowAllNames(lines: readonly string[]): ReadonlySet<string> {
  return new Set(
    lines.flatMap((_line, index) =>
      namedAllowAll.flatMap((pattern) => pattern.exec(textFrom(lines, index))?.[1] ?? []),
    ),
  )
}

function namesAllowAll(line: string, names: ReadonlySet<string>): boolean {
  const name = namedCallback.exec(line)?.[1] ?? shorthandCallback.exec(line)?.[1]
  return name !== undefined && names.has(name)
}

function allowAllLines(lines: readonly string[]): ReadonlySet<number> {
  const names = allowAllNames(lines)
  return new Set(
    lines.flatMap((line, index) => {
      const text = textFrom(lines, index)
      if (inlineAllowAll.test(text) || methodAllowAll.test(text)) return [index]
      return namesAllowAll(line, names) ? [index] : []
    }),
  )
}

function commentAbove(
  lines: readonly string[],
  index: number,
  allowAll: ReadonlySet<number>,
): string {
  let cursor = index - 1
  while (cursor >= 0 && allowAll.has(cursor)) cursor -= 1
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

function paragraphAfter(lines: readonly string[], index: number): string {
  let cursor = index + 1
  while (cursor < lines.length && !fence.test(lines[cursor] ?? "")) cursor += 1
  cursor += 1
  while (cursor < lines.length && (lines[cursor] ?? "").trim() === "") cursor += 1
  const paragraph: string[] = []
  for (; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ""
    if (line.trim() === "" || fence.test(line) || heading.test(line)) break
    paragraph.push(line)
  }
  return paragraph.join(" ")
}

function isLabeled(
  path: string,
  lines: readonly string[],
  index: number,
  allowAll: ReadonlySet<number>,
): boolean {
  if (isDemoLabel(commentAbove(lines, index, allowAll))) return true
  if (!path.endsWith(".md")) return false
  return isDemoLabel(paragraphBefore(lines, index)) || isDemoLabel(paragraphAfter(lines, index))
}

function allowAllSites(): AllowAllSite[] {
  return scannedPaths().flatMap((path) => {
    const lines = readFileSync(join(repositoryRoot, path), "utf8").split("\n")
    const allowAll = allowAllLines(lines)
    return [...allowAll].map((index) => ({
      path,
      line: index + 1,
      labeled: isLabeled(path, lines, index, allowAll),
    }))
  })
}

function detectedLines(source: string): number[] {
  return [...allowAllLines(source.split("\n"))].map((index) => index + 1)
}

describe("allow-all callback detector", () => {
  it("finds an inline arrow that returns true", () => {
    expect(detectedLines("configure({\n  authorizeMessage: () => true,\n})")).toEqual([2])
    expect(detectedLines("configure({\n  authorizeQuery: async (input) => true,\n})")).toEqual([2])
  })

  it("finds an arrow that resolves to true", () => {
    expect(
      detectedLines("configure({\n  authorizeQuery: async () => Promise.resolve(true),\n})"),
    ).toEqual([2])
  })

  it("finds a method or function expression that returns true", () => {
    expect(detectedLines("configure({\n  authorizeMessage() {\n    return true\n  },\n})")).toEqual(
      [2],
    )
    expect(
      detectedLines("configure({\n  async authorizeQuery({ actorType }) { return true },\n})"),
    ).toEqual([2])
    expect(
      detectedLines("configure({\n  authorizeAdministration: function () { return true },\n})"),
    ).toEqual([2])
  })

  it("finds a callback that names a function which returns true", () => {
    const source = [
      "const allowAll = () => true",
      "function allowEverything(): boolean {",
      "  return true",
      "}",
      "configure({",
      "  authorizeMessage: allowAll,",
      "  authorizeQuery: allowEverything,",
      "})",
    ].join("\n")

    expect(detectedLines(source)).toEqual([6, 7])
  })

  it("finds a shorthand property that names a function which returns true", () => {
    const source = "const authorizeQuery = () => true\nconfigure({\n  authorizeQuery,\n})"

    expect(detectedLines(source)).toEqual([3])
  })

  it("ignores a policy that checks the caller", () => {
    const source = [
      "const ownsCart = ({ actorId, authorizationContext }) => actorId === authorizationContext",
      "configure({",
      "  authorizeMessage: ownsCart,",
      '  authorizeQuery: ({ actorType }) => actorType === "Cart" && true,',
      "})",
    ].join("\n")

    expect(detectedLines(source)).toEqual([])
  })
})

function unlabeledLines(path: string, source: string): number[] {
  const lines = source.split("\n")
  const allowAll = allowAllLines(lines)
  return [...allowAll]
    .filter((index) => !isLabeled(path, lines, index, allowAll))
    .map((index) => index + 1)
}

describe("demo label placement in Markdown", () => {
  const snippet = ["```javascript", "configure({ authorizeMessage: () => true })", "```"]

  it("accepts a demo label in the first paragraph after the code block", () => {
    const source = ["## Demo", "", ...snippet, "", "These callbacks are for a local demo only."]

    expect(unlabeledLines("demo.md", source.join("\n"))).toEqual([])
  })

  it("rejects a demo label that comes after a later paragraph", () => {
    const source = [
      "## Demo",
      "",
      ...snippet,
      "",
      "Run the demo.",
      "",
      "These callbacks are for a local demo only.",
    ]

    expect(unlabeledLines("demo.md", source.join("\n"))).toEqual([4])
  })
})

const browserTypePolicies = [
  { documentation: "docs/agents.md", policy: "allowNoteDrafts" },
  { documentation: "docs/guides/offline-first.md", policy: "allowInspections" },
  { documentation: "examples/browser/draft-worker.js", policy: "allowNoteDrafts" },
  {
    documentation: "examples/guides/offline-first/inspection-worker.js",
    policy: "allowInspections",
  },
]

describe("browser policies that check only the actor type", () => {
  for (const { documentation, policy } of browserTypePolicies) {
    it(`${documentation} limits ${policy} to the browser user and asks for an actor binding`, () => {
      const lines = readFileSync(join(repositoryRoot, documentation), "utf8").split("\n")
      const definition = lines.findIndex((line) => line.startsWith(`const ${policy} = `))
      const caveat = documentation.endsWith(".md")
        ? paragraphAfter(lines, definition)
        : commentAbove(lines, definition, new Set())

      expect(definition).toBeGreaterThan(-1)
      expect(caveat).toMatch(/only the actor type/)
      expect(caveat).toMatch(/(?:same|one) browser user/)
      expect(caveat).toMatch(/bind the actor ID to the authenticated principal/i)
    })
  }
})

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

  it("scans the Hono page and its example", () => {
    expect(scannedPaths()).toEqual(
      expect.arrayContaining(["docs/hono.md", join("examples", "hono", "account-app.ts")]),
    )
  })

  it("labels each allow-all callback as a local demo in the sentence next to it", () => {
    const unlabeled = allowAllSites()
      .filter((site) => !site.labeled)
      .map((site) => `${site.path}:${site.line}`)

    expect(unlabeled).toEqual([])
  })
})
