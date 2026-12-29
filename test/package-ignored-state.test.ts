import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const packageDefinition = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  files: string[]
}

let workspaces: string[] = []

afterEach(() => {
  for (const workspace of workspaces) fs.rmSync(workspace, { recursive: true, force: true })
  workspaces = []
})

describe("package files", () => {
  it("excludes generated wrangler state from the Cloudflare example", { timeout: 30_000 }, () => {
    const directory = packageFilesFixture(packageDefinition.files)
    const result = spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 20_000,
    })

    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    const packedPaths = packedFilePaths(result.stdout)
    expect(packedPaths).toContain("examples/cloudflare/worker.ts")
    expect(packedPaths.filter((filePath) => filePath.split("/").includes(".wrangler"))).toEqual([])
  })
})

function packageFilesFixture(files: string[]): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "package-files-"))
  workspaces.push(directory)
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "package-files-fixture", version: "0.0.0", files }),
  )
  fs.writeFileSync(path.join(directory, ".gitignore"), ".wrangler/\n")
  writeFixtureFile(directory, "README.md", "# Fixture\n")
  writeFixtureFile(directory, "examples/cloudflare/worker.ts", "export {}\n")
  writeFixtureFile(
    directory,
    "examples/cloudflare/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/metadata.sqlite",
    "ignored local database state\n",
  )
  return directory
}

function writeFixtureFile(directory: string, filePath: string, content: string) {
  const fullPath = path.join(directory, filePath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
}

function packedFilePaths(stdout: string): string[] {
  const [packed] = JSON.parse(stdout) as { files: { path: string }[] }[]
  if (packed === undefined) throw new Error("npm pack returned no results")
  return packed.files.map((file) => file.path)
}
