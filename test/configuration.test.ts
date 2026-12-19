import { afterEach, describe, expect, it } from "vitest"
import { buildSettings, type SolidObjectsConfiguration } from "../src/configuration.js"
import { sqlite, type SQLiteDatabase } from "../src/database/sqlite.js"

const databases: SQLiteDatabase[] = []

function settingsFor(configuration: Partial<SolidObjectsConfiguration>) {
  const database = sqlite({ path: ":memory:" })
  databases.push(database)
  return buildSettings({ database, ...configuration })
}

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.close()
})

describe("retryDelayMilliseconds configuration", () => {
  it("refuses a value that is not a function", () => {
    expect(() => settingsFor({ retryDelayMilliseconds: 1000 as never })).toThrow(
      new TypeError("retryDelayMilliseconds must be a function"),
    )
  })

  it("defaults to exponential backoff and keeps a custom function", () => {
    const defaults = settingsFor({})
    expect(defaults.retryDelayMilliseconds(1)).toBe(1_000)
    expect(defaults.retryDelayMilliseconds(2)).toBe(2_000)
    expect(defaults.retryDelayMilliseconds(10)).toBe(60_000)

    const custom = settingsFor({ retryDelayMilliseconds: () => 250 })
    expect(custom.retryDelayMilliseconds(1)).toBe(250)
  })
})
