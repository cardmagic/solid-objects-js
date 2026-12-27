import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
  it("creates AGENTS.md without loading solid-objects.config.js", async () => {
    await temporaryDirectory()

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe("Created AGENTS.md with the Solid Objects pointer section.\n")
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(
      `# AGENTS.md\n\n${pointerSection}`,
    )
  })

  it("appends the pointer section to an existing AGENTS.md without changing its content", async () => {
    await temporaryDirectory()
    const original = "# Team instructions\n\nRun the tests before merging.\n"
    await writeFile(join(directory!, "AGENTS.md"), original)

    const { exitCode, output } = await runInit()

    expect(exitCode).toBe(0)
    expect(output).toBe("Appended the Solid Objects pointer section to AGENTS.md.\n")
    const contents = await readFile(join(directory!, "AGENTS.md"), "utf8")
    expect(contents.startsWith(original)).toBe(true)
    expect(contents).toBe(`${original}\n${pointerSection}`)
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
      "AGENTS.md already contains the Solid Objects pointer section; nothing changed.\n",
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(original)
  })

  it("reports nothing changed on a second run", async () => {
    await temporaryDirectory()

    expect((await runInit()).output).toBe(
      "Created AGENTS.md with the Solid Objects pointer section.\n",
    )
    const created = await readFile(join(directory!, "AGENTS.md"), "utf8")

    const second = await runInit()

    expect(second.exitCode).toBe(0)
    expect(second.output).toBe(
      "AGENTS.md already contains the Solid Objects pointer section; nothing changed.\n",
    )
    expect(await readFile(join(directory!, "AGENTS.md"), "utf8")).toBe(created)
  })

  it("rejects positional arguments without creating AGENTS.md", async () => {
    await temporaryDirectory()

    await expect(runInit(["extra"])).rejects.toThrow("init does not accept positional arguments")

    await expect(readFile(join(directory!, "AGENTS.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("lists init in --help", async () => {
    const output: string[] = []

    expect(await runCli(["--help"], { write: (value) => output.push(value) })).toBe(0)
    expect(output.join("").split("\n")).toContain("  init")
  })
})
