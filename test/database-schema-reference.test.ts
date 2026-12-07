import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { sqlite } from "../src/database/sqlite.js"
import { configure, type SolidObjectsRuntime } from "../src/runtime.js"

const referencePath = "docs/database-schema.md"
const configuredPrefix = "schema_reference_"

let runtime: SolidObjectsRuntime | undefined

afterEach(async () => {
  await runtime?.close()
  runtime = undefined
})

describe("database schema reference", () => {
  it.each([
    { label: "the default prefix", tableNamePrefix: undefined },
    { label: "a configured prefix", tableNamePrefix: configuredPrefix },
  ])("has one section for each table installSchema creates with $label", async (options) => {
    const installed = await installedSchema(options)

    expect(
      tableProblems({
        prefix: installed.prefix,
        installed: [...installed.tables.keys()],
        documented: [...documentedTables(readReference()).keys()],
      }),
    ).toEqual([])
  })

  it.each([
    { label: "the default prefix", tableNamePrefix: undefined },
    { label: "a configured prefix", tableNamePrefix: configuredPrefix },
  ])("lists the columns installSchema gives each table with $label", async (options) => {
    const installed = await installedSchema(options)
    const documented = documentedTables(readReference())

    const problems = [...installed.tables].flatMap(([table, columns]) =>
      columnProblems({
        table,
        installed: columns,
        documented: documentedColumns(documented.get(table) ?? ""),
      }),
    )

    expect(problems).toEqual([])
  })
})

describe("database schema reference comparison", () => {
  it("reads table and column names that contain digits", () => {
    const sections = documentedTables(
      "# Schema\n\n## Tables\n\n### `queue2`\n\n| `slot3` | A slot. |\n",
    )

    expect([...sections.keys()]).toEqual(["queue2"])
    expect(documentedColumns(sections.get("queue2") ?? "")).toEqual(["slot3"])
  })

  it("names the heading text of a table heading without a table name", () => {
    expect(() => documentedTables("# Schema\n\n## Tables\n\n### `widgets` table\n")).toThrow(
      `${referencePath} has a table heading without a table name: ### \`widgets\` table`,
    )
  })

  it("names a table that has two sections", () => {
    expect(() =>
      documentedTables("# Schema\n\n## Tables\n\n### `widgets`\n\n### `widgets`\n"),
    ).toThrow(`${referencePath} has two sections for widgets`)
  })

  it("names a table that installSchema creates and the page does not list", () => {
    expect(
      tableProblems({
        prefix: configuredPrefix,
        installed: ["instances", "widgets"],
        documented: ["instances"],
      }),
    ).toEqual([
      `installSchema creates ${configuredPrefix}widgets, but ${referencePath} has no section for widgets`,
    ])
  })

  it("names a table that the page lists and installSchema does not create", () => {
    expect(
      tableProblems({
        prefix: configuredPrefix,
        installed: ["instances"],
        documented: ["instances", "widgets"],
      }),
    ).toEqual([
      `${referencePath} has a section for widgets, but installSchema does not create ${configuredPrefix}widgets`,
    ])
  })

  it("names a column that the page and installSchema disagree about", () => {
    expect(
      columnProblems({
        table: "instances",
        installed: ["id", "state"],
        documented: ["id", "paused"],
      }),
    ).toEqual([
      `installSchema gives instances the column state, but ${referencePath} does not list it`,
      `${referencePath} lists the column paused for instances, but installSchema does not create it`,
    ])
  })
})

async function installedSchema(options: { tableNamePrefix: string | undefined }): Promise<{
  prefix: string
  tables: Map<string, string[]>
}> {
  runtime = configure({
    database: sqlite({ path: ":memory:" }),
    ...(options.tableNamePrefix === undefined ? {} : { tableNamePrefix: options.tableNamePrefix }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeDestroy: () => false,
    authorizeAdministration: () => false,
    authorizeSubscription: () => false,
  })
  await runtime.install()
  const prefix = runtime.settings.tableNamePrefix
  const tables = await runtime.settings.database.connection(async (connection) => {
    const rows = await connection.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    )
    const found = new Map<string, string[]>()
    for (const { name } of rows.filter((row) => row.name.startsWith(prefix))) {
      const columns = await connection.all<{ name: string }>(`PRAGMA table_info(${name})`)
      found.set(
        name.slice(prefix.length),
        columns.map((column) => column.name),
      )
    }
    return found
  })
  return { prefix, tables }
}

function readReference(): string {
  return readFileSync(new URL(`../${referencePath}`, import.meta.url), "utf8")
}

function documentedTables(reference: string): Map<string, string> {
  const start = reference.indexOf("\n## Tables\n")
  if (start === -1) throw new Error(`${referencePath} has no "Tables" section`)
  const end = reference.indexOf("\n## ", start + 1)
  const tablesSection = reference.slice(start, end === -1 ? undefined : end)
  const sections = new Map<string, string>()
  for (const part of tablesSection.split(/^### /m).slice(1)) {
    const name = /^`([a-z0-9_]+)`\n/.exec(part)?.[1]
    if (name === undefined) {
      const heading = `### ${part.split("\n", 1)[0]}`
      throw new Error(`${referencePath} has a table heading without a table name: ${heading}`)
    }
    if (sections.has(name)) throw new Error(`${referencePath} has two sections for ${name}`)
    sections.set(name, part)
  }
  return sections
}

function documentedColumns(section: string): string[] {
  return [...section.matchAll(/^\|\s*`([a-z0-9_]+)`\s*\|/gm)].map((match) => match[1] ?? "")
}

function tableProblems(options: {
  prefix: string
  installed: readonly string[]
  documented: readonly string[]
}): string[] {
  const { prefix, installed, documented } = options
  return [
    ...installed
      .filter((table) => !documented.includes(table))
      .map(
        (table) =>
          `installSchema creates ${prefix}${table}, but ${referencePath} has no section for ${table}`,
      ),
    ...documented
      .filter((table) => !installed.includes(table))
      .map(
        (table) =>
          `${referencePath} has a section for ${table}, but installSchema does not create ${prefix}${table}`,
      ),
  ]
}

function columnProblems(options: {
  table: string
  installed: readonly string[]
  documented: readonly string[]
}): string[] {
  const { table, installed, documented } = options
  return [
    ...installed
      .filter((column) => !documented.includes(column))
      .map(
        (column) =>
          `installSchema gives ${table} the column ${column}, but ${referencePath} does not list it`,
      ),
    ...documented
      .filter((column) => !installed.includes(column))
      .map(
        (column) =>
          `${referencePath} lists the column ${column} for ${table}, but installSchema does not create it`,
      ),
  ]
}
