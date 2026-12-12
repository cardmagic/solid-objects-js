import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const guide = readFileSync(new URL("../docs/agents.md", import.meta.url), "utf8")
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const errorsAndRecovery = readFileSync(
  new URL("../docs/errors-and-recovery.md", import.meta.url),
  "utf8",
)
const packageDefinition = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { exports: Record<string, { types: string; import: string }> }
const ticketHoldWalkthrough = "(../README.md#an-expiring-ticket-hold)"
const quickstartCommand = "solid-objects quickstart"

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`The page has no "${heading}" section`)
  const end = markdown.indexOf("\n## ", start + 1)
  return markdown.slice(start, end === -1 ? undefined : end)
}

function tableCells(markdown: string, firstCell: string): string[] {
  const row = markdown.split("\n").find((line) => line.startsWith(`| ${firstCell} `))
  if (row === undefined) throw new Error(`No table row starts with ${firstCell}`)
  return row
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim())
}

function bashBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "")
}

const install = section(guide, "4. Install")
const readmeInstallation = section(readme, "Installation")

describe("agent guide install step", () => {
  it("gives the same empty-directory commands and version pin as the README installation", () => {
    const readmeCommands = bashBlocks(readmeInstallation)

    expect(readmeCommands).toHaveLength(1)
    expect(readmeCommands[0]).toMatch(
      /^mkdir ticket-demo && cd ticket-demo\nnpm init -y\nnpm pkg set type=module\nnpm install solid-objects@\d+\.\d+\.\d+\n$/,
    )
    expect(bashBlocks(install)[0]).toBe(readmeCommands[0])
  })

  it("points to the README ticket hold walkthrough and its first-run output", () => {
    const text = install.replace(/\s+/g, " ")

    expect(install).toContain(ticketHoldWalkthrough)
    expect(text).toContain("`node ticket-sale.mjs hold`")
    expect(text).toContain(
      "Exactly one of `ada` and `grace` gets `{ held: true, available: 0 }`; the other gets `{ held: false, available: 0 }`.",
    )
  })

  it("does not make the counter quickstart the install step", () => {
    for (const commands of bashBlocks(install)) expect(commands).not.toContain(quickstartCommand)

    const walkthroughStart = install.indexOf(ticketHoldWalkthrough)
    expect(walkthroughStart).toBeGreaterThan(-1)
    expect(install.slice(0, walkthroughStart)).not.toContain(quickstartCommand)
    expect(install.split(quickstartCommand).length - 1).toBeLessThanOrEqual(1)
  })

  it("keeps the driver note for PostgreSQL and MySQL", () => {
    expect(install.replace(/\s+/g, " ")).toContain(
      "Add `pg` or `mysql2` when you use PostgreSQL or MySQL.",
    )
  })
})

describe("agent guide", () => {
  it("names the import path of each server database adapter", () => {
    const adapters = Object.keys(packageDefinition.exports).filter(
      (path) => path.startsWith("./database/") && !path.endsWith("-wasm"),
    )
    expect(adapters).toEqual(
      expect.arrayContaining(["./database/sqlite", "./database/postgresql", "./database/mysql"]),
    )
    for (const adapter of adapters) {
      expect(guide, adapter).toContain(`"solid-objects${adapter.slice(1)}"`)
    }
  })

  it("shows how to cancel a reminder", () => {
    expect(guide).toContain('this.unschedule("expire", { key: buyer })')
  })

  it("explains IdempotencyConflict in step 10 with the meaning and recovery from errors and recovery", () => {
    const [, meaning, recovery] = tableCells(errorsAndRecovery, "`IdempotencyConflict`")
    const [, causeAndFix] = tableCells(
      section(guide, "10. Troubleshooting"),
      "`IdempotencyConflict`",
    )

    expect(meaning).toBe(
      "One actor reused a key for different arguments, operation, or delivery mode.",
    )
    expect(recovery).toBe("Reuse a key only for the identical request.")
    expect(causeAndFix).toBe(`${meaning} ${recovery?.replace(/\.$/, "")}`)
  })

  it("links errors and recovery below the step 10 table", () => {
    const troubleshooting = section(guide, "10. Troubleshooting")
    const lastTableRow = troubleshooting.lastIndexOf("\n|")

    expect(lastTableRow).toBeGreaterThan(-1)
    const tableEnd = troubleshooting.indexOf("\n", lastTableRow + 1)
    expect(troubleshooting.slice(tableEnd)).toContain(
      "[Errors and recovery](errors-and-recovery.md)",
    )
  })

  it("links the database layout table from the SQLite single-owner section", () => {
    expect(section(guide, "SQLite single-owner mode")).toContain(
      "(operations.md#choose-a-database-layout)",
    )
  })
})
