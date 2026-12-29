import { describe, expect, it } from "vitest"
import type { Database } from "../src/database/types.js"
import { sqlite } from "../src/database/sqlite.js"
import { CountingDatabase } from "./support/counting-database.js"
import { controlledDatabaseClock } from "./support/fenced-commit.js"
import { PausingClaimDatabase } from "./support/pausing-claim-database.js"

describe("database test doubles", () => {
  it("forward connectionActive from the wrapped database", async () => {
    const base = sqlite({ path: ":memory:" })
    try {
      const doubles: Database[] = [
        new CountingDatabase(base),
        new PausingClaimDatabase({ database: base, table: "effects" }),
        controlledDatabaseClock(base).database,
      ]
      for (const database of doubles) {
        expect(database.connectionActive?.()).toBe(false)
        const active = await database.connection(async () => database.connectionActive?.())
        expect(active).toBe(true)
        expect(database.connectionActive?.()).toBe(false)
      }
    } finally {
      await base.close()
    }
  })
})
