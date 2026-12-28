import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "../src/cli.js"

const agentGuidePath = "node_modules/solid-objects/docs/agents.md"
const skillPath = "node_modules/solid-objects/skills/solid-objects/SKILL.md"
const pointerSection = [
  "## Solid Objects",
  "",
  "The maintained guidance for coding agents is in the installed package:",
  `\`${agentGuidePath}\` is the agent guide, and`,
  `\`${skillPath}\` is the packaged skill.`,
  "",
].join("\n")

const starterConfig = `import { configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

// Authorization denies by default. Before calling an actor, set authorizeMessage,
// authorizeQuery, and the other authorization callbacks (authorizeDestroy,
// authorizeAdministration, authorizeSubscription). Call runtime.register(...) for
// each actor class the CLI should know.
const runtime = configure({ database: sqlite({ path: "solid-objects.sqlite3" }) })

export default runtime
`

const configCreatedLine = "Created solid-objects.config.js with a starter SQLite runtime.\n"
const configUnchangedLine = "solid-objects.config.js already exists; left unchanged.\n"

let directory: string | undefined

afterEach(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

async function temporaryDirectory(): Promise<string> {
  directory = await mkdtemp(join(tmpdir(), "solid-objects-init-"))
  return directory
}

async function runInit(
  argumentsValue: readonly string[] = [],
): Promise<{ exitCode: number; output: string }> {
  if (directory === undefined) throw new Error("create a temporary directory first")
  const output: string[] = []
  const exitCode = await runCli(["init", ...argumentsValue], {
    cwd: directory,
    write: (value) => output.push(value),
    loadRuntime: async () => {
      throw new Error("init must not load solid-objects.config.js")
    },
  })
  return { exitCode, output: output.join("") }
}

describe("init command", () => {
  it("creates AGENTS.md and solid-objects.config.js without loading the config", async () => {
    await temporaryDirectory()

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe(
      "Created AGENTS.md with the Solid Objects pointer section.\n" + configCreatedLine,
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(
      `# AGENTS.md\n\n${pointerSection}`,
    )
    expect(await readFile(join(directory!, "solid-objects.config.js"), "utf8")).toBe(starterConfig)
    expect((await readdir(directory!)).sort()).toEqual(["AGENTS.md", "solid-objects.config.js"])
  })

  it("writes a starter config that imports configure and sqlite and denies by default", async () => {
    await temporaryDirectory()

    await runInit()

    const config = await readFile(join(directory!, "solid-objects.config.js"), "utf8")
    expect(config).toContain('import { configure } from "solid-objects"')
    expect(config).toContain('import { sqlite } from "solid-objects/database/sqlite"')
    expect(config).toContain('configure({ database: sqlite({ path: "solid-objects.sqlite3" }) })')
    expect(config).toContain("export default runtime")
    expect(config).toContain("Authorization denies by default")
    expect(config).toContain("authorizeMessage")
    expect(config).toContain("authorizeQuery")
    expect(config).toContain("authorizeDestroy")
    expect(config).toContain("authorizeAdministration")
    expect(config).toContain("authorizeSubscription")
    expect(config).toContain("runtime.register(...)")
    expect(config).not.toMatch(/^\s*authorize\w+:/m)
  })

  it("appends the pointer section to an existing AGENTS.md without changing its content", async () => {
    await temporaryDirectory()
    const original = "# Team instructions\n\nRun the tests before merging.\n"
    await writeFile(join(directory!, "AGENTS.md"), original)

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe(
      "Appended the Solid Objects pointer section to AGENTS.md.\n" + configCreatedLine,
    )
    const contents = await readFile(join(directory!, "AGENTS.md"), "utf8")
    expect(contents.startsWith(original)).toBe(true)
    expect(contents).toBe(`${original}\n${pointerSection}`)
    expect((await readdir(directory!)).sort()).toEqual(["AGENTS.md", "solid-objects.config.js"])
  })

  it("adds a blank line before the pointer section when existing content has no trailing newline", async () => {
    await temporaryDirectory()
    const original = "# Team instructions\n\nKeep this line."
    await writeFile(join(directory!, "AGENTS.md"), original)

    await runInit()

    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(
      `${original}\n\n${pointerSection}`,
    )
  })

  it("does not add another blank line when existing content already ends with one", async () => {
    await temporaryDirectory()
    const original = "# Team instructions\n\n"
    await writeFile(join(directory!, "AGENTS.md"), original)

    await runInit()

    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(
      `${original}${pointerSection}`,
    )
  })

  it("appends the pointer section to an empty AGENTS.md", async () => {
    await temporaryDirectory()
    await writeFile(join(directory!, "AGENTS.md"), "")

    const { output } = await runInit()

    expect(output).toBe(
      "Appended the Solid Objects pointer section to AGENTS.md.\n" + configCreatedLine,
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(pointerSection)
  })

  it("uses CRLF line endings when the existing AGENTS.md uses CRLF", async () => {
    await temporaryDirectory()
    const original = "# Team instructions\r\n\r\nRun the tests.\r\n"
    await writeFile(join(directory!, "AGENTS.md"), original)

    await runInit()

    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(
      `${original}\r\n${pointerSection.replaceAll("\n", "\r\n")}`,
    )
  })

  it("propagates read errors other than a missing file", async () => {
    await temporaryDirectory()
    await mkdir(join(directory!, "AGENTS.md"))

    await expect(runInit()).rejects.toMatchObject({ code: "EISDIR" })
  })

  it("preserves existing AGENTS.md bytes that are not valid UTF-8", async () => {
    await temporaryDirectory()
    const original = Buffer.concat([
      Buffer.from("# Team instructions\n\n"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from("\n"),
    ])
    await writeFile(join(directory!, "AGENTS.md"), original)

    await runInit()

    const contents = await readFile(join(directory!, "AGENTS.md"))
    expect(contents.subarray(0, original.length).equals(original)).toBe(true)
    expect(contents.subarray(original.length).toString("utf8")).toBe(`\n${pointerSection}`)
  })

  it("leaves AGENTS.md unchanged when the pointer section is already present", async () => {
    await temporaryDirectory()
    const original = `# Team instructions\n\n${pointerSection}`
    await writeFile(join(directory!, "AGENTS.md"), original)

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe(
      "AGENTS.md already contains the Solid Objects pointer section; nothing changed.\n" +
        configCreatedLine,
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(original)
  })

  it("leaves an existing solid-objects.config.js byte-for-byte unchanged without loading it", async () => {
    await temporaryDirectory()
    const original = Buffer.from('throw new Error("init must not import the config")\n')
    await writeFile(join(directory!, "solid-objects.config.js"), original)

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe(
      "Created AGENTS.md with the Solid Objects pointer section.\n" + configUnchangedLine,
    )
    const contents = await readFile(join(directory!, "solid-objects.config.js"))
    expect(contents.equals(original)).toBe(true)
  })

  it("reports nothing changed on a second run", async () => {
    await temporaryDirectory()

    expect((await runInit()).output).toBe(
      "Created AGENTS.md with the Solid Objects pointer section.\n" + configCreatedLine,
    )
    const createdAgents = await readFile(join(directory!, "AGENTS.md"), "utf8")
    const createdConfig = await readFile(join(directory!, "solid-objects.config.js"), "utf8")

    const second = await runInit()

    expect(second.exitCode).toBe(0)
    expect(second.output).toBe(
      "AGENTS.md already contains the Solid Objects pointer section; nothing changed.\n" +
        configUnchangedLine,
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(createdAgents)
    expect(await readFile(join(directory!, "solid-objects.config.js"), "utf8")).toBe(createdConfig)
  })

  it("rejects positional arguments without creating files", async () => {
    await temporaryDirectory()

    await expect(runInit(["extra"])).rejects.toThrow("init does not accept positional arguments")

    await expect(readFile(join(directory!, "AGENTS.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      readFile(join(directory!, "solid-objects.config.js"), "utf8"),
    ).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("lists init in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    expect(output.join("").split("\n")).toContain("  init")
  })
})
