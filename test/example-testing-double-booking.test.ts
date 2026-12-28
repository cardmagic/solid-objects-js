import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const examplePath = fileURLToPath(new URL("../examples/testing/double-booking.ts", import.meta.url))
// Load the example through a runtime path so tsconfig.json does not pull it into
// its program, where package imports would resolve to the unbuilt dist declarations.
const exampleModulePath: string = fileURLToPath(
  new URL("../examples/testing/double-booking.js", import.meta.url),
)
const nodeArguments = [...nodeTypeScriptExecArgv(), examplePath]

interface DoubleBookingModule {
  proveDoubleBooking: () => Promise<unknown>
}

const expectedSummary = {
  concurrentDirectCalls: [
    { start: 10, end: 12, who: "ada", booked: true, rejectionCode: null },
    { start: 11, end: 13, who: "grace", booked: false, rejectionCode: "overlap" },
    { start: 12, end: 14, who: "alan", booked: true, rejectionCode: null },
  ],
  otherRoomOverlappingBooking: { start: 11, end: 13, who: "grace", booked: true },
  asyncSends: [
    { start: 13, end: 15, who: "linus", status: "rejected", rejectionCode: "overlap" },
    { start: 14, end: 16, who: "margaret", status: "completed", rejectionCode: null },
    { start: 15, end: 17, who: "barbara", status: "rejected", rejectionCode: "overlap" },
  ],
  drainedAsyncMessages: 3,
  finalBookings: {
    roomA: [
      { start: 10, end: 12, who: "ada" },
      { start: 12, end: 14, who: "alan" },
      { start: 14, end: 16, who: "margaret" },
    ],
    roomB: [{ start: 11, end: 13, who: "grace" }],
  },
  noOverlappingBookings: true,
  temporaryStateRemoved: true,
}

describe("testing double-booking example", () => {
  it(
    "proves concurrent overlapping bookings of one room keep only non-overlapping bookings and reject the rest with Rejected",
    { timeout: 30_000 },
    async () => {
      const example = (await import(exampleModulePath)) as DoubleBookingModule
      const summary = await example.proveDoubleBooking()

      expect(summary).toEqual(expectedSummary)
    },
  )

  it("runs nothing when imported", { timeout: 30_000 }, async () => {
    const { stdout } = await run(
      process.execPath,
      [
        ...nodeTypeScriptExecArgv(),
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(pathToFileURL(examplePath).href)})`,
      ],
      { timeout: 25_000 },
    )

    expect(stdout).toBe("")
  })

  it("prints the summary as JSON when run as script", { timeout: 30_000 }, async () => {
    const { stdout } = await run(process.execPath, nodeArguments, { timeout: 25_000 })

    expect(JSON.parse(stdout)).toEqual(expectedSummary)
  })
})
