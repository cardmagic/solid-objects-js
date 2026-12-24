import { existsSync, readFileSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const skillPath = resolve(repositoryRoot, "skills/solid-objects/SKILL.md")
const pluginPath = resolve(repositoryRoot, ".claude-plugin/plugin.json")
const marketplacePath = resolve(repositoryRoot, ".claude-plugin/marketplace.json")

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

function frontmatter(source: string): string {
  const match = source.match(/^---\n([\s\S]*?)\n---\n/)
  if (!match) throw new Error("SKILL.md has no YAML frontmatter")
  return match[1] ?? ""
}

function frontmatterValue(source: string, key: string): string | undefined {
  const line = frontmatter(source)
    .split("\n")
    .find((entry) => entry.startsWith(`${key}:`))
  return line?.slice(key.length + 1).trim()
}

function headingAnchors(source: string): Set<string> {
  return new Set(
    [...source.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
      (match[1] ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-"),
    ),
  )
}

function relativeLinks(source: string): string[] {
  const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
  return [...prose.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)]
    .map((match) => match[1] ?? "")
    .filter((link) => link && !/^(?:https?:|mailto:|#)/.test(link))
}

describe("repository agent skill", () => {
  it("ships the skill and plugin manifest files", () => {
    expect(existsSync(skillPath)).toBe(true)
    expect(existsSync(pluginPath)).toBe(true)
    expect(existsSync(marketplacePath)).toBe(true)
  })

  it("gives the skill a name and a non-empty description", () => {
    const skill = readFileSync(skillPath, "utf8")

    expect(frontmatterValue(skill, "name")).toBe("solid-objects")
    expect(frontmatterValue(skill, "description")).toBeTruthy()
  })

  it("resolves every relative link in the skill to a file and heading in the repository", () => {
    const skill = readFileSync(skillPath, "utf8")
    const links = relativeLinks(skill)

    expect(links.length).toBeGreaterThan(0)
    for (const link of links) {
      const [filePart = "", anchor] = link.split("#")
      const targetPath = resolve(dirname(skillPath), decodeURIComponent(filePart))
      expect(existsSync(targetPath), link).toBe(true)
      if (anchor && targetPath.endsWith(".md")) {
        expect(headingAnchors(readFileSync(targetPath, "utf8")).has(anchor), link).toBe(true)
      }
    }
  })

  it("links only to files that the npm package ships", () => {
    const skill = readFileSync(skillPath, "utf8")
    const packageDefinition = readJson(resolve(repositoryRoot, "package.json"))
    const packagedEntries = packageDefinition.files as string[]

    for (const link of relativeLinks(skill)) {
      const [filePart = ""] = link.split("#")
      const targetPath = resolve(dirname(skillPath), decodeURIComponent(filePart))
      const targetRelativePath = relative(repositoryRoot, targetPath).split(sep).join("/")
      const packaged = packagedEntries.some(
        (entry) => targetRelativePath === entry || targetRelativePath.startsWith(`${entry}/`),
      )
      expect(packaged, link).toBe(true)
    }
  })

  it("matches the package version in the plugin manifest", () => {
    const packageDefinition = readJson(resolve(repositoryRoot, "package.json"))
    const plugin = readJson(pluginPath)

    expect(plugin.name).toBe("solid-objects")
    expect(plugin.version).toBe(packageDefinition.version)
    expect(typeof plugin.description).toBe("string")
    expect((plugin.description as string).length).toBeGreaterThan(0)
  })

  it("names the solid-objects plugin in the marketplace manifest", () => {
    const marketplace = readJson(marketplacePath)

    expect(marketplace.name).toBe("solid-objects-js")
    expect(marketplace.plugins).toEqual([
      expect.objectContaining({ name: "solid-objects", source: "./" }),
    ])
  })

  it("covers commit actions, background processing, and effect ids", () => {
    const skill = readFileSync(skillPath, "utf8")

    expect(skill).toContain("commitAction")
    expect(skill).toContain("runtime.run")
    expect(skill).toContain("context.id")
  })
})
