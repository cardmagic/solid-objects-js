import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const guides = readdirSync(new URL("../docs/guides/", import.meta.url), "utf8").filter((name) =>
  name.endsWith(".md"),
)
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const agentGuide = readFileSync(new URL("../docs/agents.md", import.meta.url), "utf8")

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`The page has no "${heading}" section`)
  const end = markdown.indexOf("\n## ", start + 1)
  return markdown.slice(start, end === -1 ? undefined : end)
}

describe("guide lists", () => {
  it("finds the guides in docs/guides", () => {
    expect(guides).not.toHaveLength(0)
  })

  it("links every guide from the README Guides list", () => {
    const list = section(readme, "Guides")
    const missing = guides.filter((guide) => !list.includes(`(docs/guides/${guide})`))

    expect(missing, "README.md Guides list does not link these guides").toEqual([])
  })

  it("links every guide from step 1 of the agent guide", () => {
    const list = section(agentGuide, "1. Guides")
    const missing = guides.filter((guide) => !list.includes(`(guides/${guide})`))

    expect(missing, "docs/agents.md step 1 does not link these guides").toEqual([])
  })
})
