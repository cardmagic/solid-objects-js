import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const scriptPath = path.resolve("scripts/check-package.mjs")

let workspaces: string[] = []

afterEach(() => {
  for (const workspace of workspaces) fs.rmSync(workspace, { recursive: true, force: true })
  workspaces = []
})

describe("package contract check", () => {
  it("passes a package with no contracts directory and no zod module imports", () => {
    const result = runCheck(packageFixture({}))

    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
  })

  it("ignores incidental mentions of zod in strings, comments, and relative module names", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": [
          'import { zodLabel } from "./zod-label.js"',
          'import { label } from "zodx"',
          '// import { z } from "zod" appears only in a comment',
          '/* import { z } from "zod" appears only in a block comment */',
          'export const note = "zod is a development dependency"',
          "export const example = \"import { z } from 'zod'\"",
          'export const template = `import("zod")`',
          'export const pattern = /from "zod"/',
          "const loader = { import: () => Promise.resolve({}) }",
          'export const loaded = loader.import("zod")',
          'export const optional = loader?.import("zod")',
          "const api = { require: () => ({}) }",
          'export const required = api.require("zod")',
          "// The zod activation fence contract is not shipped.",
          "export { zodLabel, label }",
        ].join("\n"),
        "dist/index.d.ts":
          "export declare const note: string\n// zod contracts stay in the repository\n",
      }),
    )

    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
  })

  it("fails when dist/contracts is emitted", () => {
    const result = runCheck(
      packageFixture({
        "dist/contracts/activation-fence.js": "export const contract = true\n",
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/contracts")
  })

  it("fails when emitted JavaScript imports zod", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'import { z } from "zod"\nexport const schema = z.string()\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when an emitted declaration file imports a zod subpath", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.d.ts":
          'import type { z } from "zod/v4"\nexport declare const value: z.ZodType\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.d.ts imports zod")
  })

  it("fails when emitted JavaScript dynamically imports zod", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'export async function load() {\n  return import("zod/v4")\n}\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when emitted JavaScript re-exports from zod", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'export * from "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when emitted JavaScript requires zod", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.cjs": 'const { z } = require("zod")\nmodule.exports = { z }\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.cjs imports zod")
  })

  it("fails when emitted JavaScript imports zod for side effects", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'import "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when a template literal interpolation imports zod", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'export const value = `${await import("zod")}`\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when emitted JavaScript dynamically imports zod through a template literal", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": "export const value = import(`zod`)\n",
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("still detects an import after a regex literal containing a quote", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'const pattern = /"/\nimport { z } from "zod"\nexport { pattern, z }\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("detects an import after same-line division", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'const ratio = 1 / 2 + (await import("zod")).x\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("detects a static import following a statement with division", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'const ratio = 1 / 2; import "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("detects a static import following an object literal division", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'const value = {} / 2; import "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("detects an import after a regex literal in control flow", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'if (cond) /"/.test(value)\nimport "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("detects an import after a default-exported regex literal", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.js": 'export default /"/\nimport "zod"\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.js imports zod")
  })

  it("fails when a declaration file references a zod type without a value import", () => {
    const result = runCheck(
      packageFixture({
        "dist/index.d.ts": 'export declare const value: import("zod").ZodType\n',
      }),
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("dist/index.d.ts imports zod")
  })
})

function packageFixture(files: Record<string, string>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "package-contracts-"))
  workspaces.push(directory)
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "package-contracts-fixture",
      bin: { "solid-objects": "dist/executable.js" },
    }),
  )
  const executable = path.join(directory, "dist/executable.js")
  fs.mkdirSync(path.dirname(executable), { recursive: true })
  fs.writeFileSync(executable, "#!/usr/bin/env node\n")
  fs.chmodSync(executable, 0o755)
  for (const [filePath, content] of Object.entries(files)) {
    const fullPath = path.join(directory, filePath)
    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.writeFileSync(fullPath, content)
  }
  return directory
}

function runCheck(directory: string) {
  return spawnSync(process.execPath, [scriptPath], { cwd: directory, encoding: "utf8" })
}
