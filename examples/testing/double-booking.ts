import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Actor, Rejected, configure, type MessageStatus, type Outcome } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

export interface Booking {
  start: number
  end: number
  who: string
}

function overlaps(first: Booking, second: Booking): boolean {
  return first.start < second.end && second.start < first.end
}

export class Room extends Actor {
  static override readonly actorType = "Room"

  bookings: Booking[] = []

  book(booking: Booking): Booking {
    if (this.bookings.some((existing) => overlaps(existing, booking))) {
      this.reject("overlap", {
        message: `Room is already booked from ${booking.start} to ${booking.end}`,
        details: { start: booking.start, end: booking.end, who: booking.who },
      })
    }

    const stored = { ...booking }
    this.bookings = [...this.bookings, stored]
    return stored
  }
}

export interface DirectCallAttempt extends Booking {
  booked: boolean
  rejectionCode: string | null
}

export interface AsyncSendAttempt extends Booking {
  status: MessageStatus
  rejectionCode: string | null
}

export interface DoubleBookingSummary {
  concurrentDirectCalls: DirectCallAttempt[]
  otherRoomOverlappingBooking: {
    start: number
    end: number
    who: string
    booked: boolean
  }
  asyncSends: AsyncSendAttempt[]
  drainedAsyncMessages: number
  finalBookings: {
    roomA: Booking[]
    roomB: Booking[]
  }
  noOverlappingBookings: boolean
  temporaryStateRemoved: boolean
}

const expectedSummary: DoubleBookingSummary = {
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

function bookingView(booking: {
  readonly start: number
  readonly end: number
  readonly who: string
}): Booking {
  return { start: booking.start, end: booking.end, who: booking.who }
}

function bookingsView(snapshot: { readonly bookings: readonly Booking[] }): Booking[] {
  return snapshot.bookings.map(bookingView)
}

function assertNoOverlaps(bookings: readonly Booking[]): void {
  for (let firstIndex = 0; firstIndex < bookings.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < bookings.length; secondIndex += 1) {
      const first = bookings[firstIndex]
      const second = bookings[secondIndex]
      assert.ok(first)
      assert.ok(second)
      assert.equal(overlaps(first, second), false)
    }
  }
}

function directCallAttempt(
  booking: Booking,
  result: PromiseSettledResult<Booking>,
): DirectCallAttempt {
  if (result.status === "fulfilled") {
    assert.deepEqual(result.value, booking)
    return { ...booking, booked: true, rejectionCode: null }
  }

  assert.ok(result.reason instanceof Rejected)
  return { ...booking, booked: false, rejectionCode: result.reason.code }
}

function asyncSendAttempt(booking: Booking, outcome: Outcome<unknown>): AsyncSendAttempt {
  assert.equal(outcome.error, undefined)
  if (outcome.status === "rejected") {
    assert.ok(outcome.rejection)
    return {
      ...booking,
      status: outcome.status,
      rejectionCode: outcome.rejection.code,
    }
  }

  assert.equal(outcome.status, "completed")
  assert.equal(outcome.rejection, undefined)
  return { ...booking, status: outcome.status, rejectionCode: null }
}

export async function proveDoubleBooking(): Promise<DoubleBookingSummary> {
  const directory = await mkdtemp(join(tmpdir(), "solid-objects-double-booking-"))
  const runtime = configure({
    database: sqlite({ path: join(directory, "state.sqlite3") }),
    // Local demo only: these callbacks allow every call, so replace them before
    // the app accepts actor IDs from a caller.
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    authorizeAdministration: () => true,
  })

  let summary: Omit<DoubleBookingSummary, "temporaryStateRemoved"> | undefined
  try {
    await runtime.install()
    const roomA = Room.ref("a")
    const roomB = Room.ref("b")

    // 1. Start three concurrent direct calls against one room. The room handles
    // them in order: ada's 10-12 booking succeeds, grace's overlapping 11-13
    // booking rejects with Rejected("overlap"), and alan's adjacent 12-14
    // booking succeeds because touching endpoints do not overlap.
    const concurrentRequests: Booking[] = [
      { start: 10, end: 12, who: "ada" },
      { start: 11, end: 13, who: "grace" },
      { start: 12, end: 14, who: "alan" },
    ]
    const settledDirectCalls = await Promise.allSettled(
      concurrentRequests.map((booking) => roomA.book(booking)),
    )
    const concurrentDirectCalls = concurrentRequests.map((booking, index) => {
      const result = settledDirectCalls[index]
      assert.ok(result)
      return directCallAttempt(booking, result)
    })
    assert.deepEqual(concurrentDirectCalls, expectedSummary.concurrentDirectCalls)

    // 2. A different room is its own actor, so it accepts an overlapping time
    // range that room A already rejected.
    const otherRoomBooking: Booking = { start: 11, end: 13, who: "grace" }
    const otherRoomResult = await roomB.book(otherRoomBooking)
    assert.deepEqual(otherRoomResult, otherRoomBooking)
    const otherRoomOverlappingBooking = { ...otherRoomBooking, booked: true }
    assert.deepEqual(otherRoomOverlappingBooking, expectedSummary.otherRoomOverlappingBooking)

    // 3. The same overlap check holds for async sends. Messages drain in the
    // order they were sent: linus overlaps alan's existing booking and rejects,
    // margaret's adjacent 14-16 booking completes, then barbara overlaps
    // margaret's new booking and rejects.
    const linus: Booking = { start: 13, end: 15, who: "linus" }
    const margaret: Booking = { start: 14, end: 16, who: "margaret" }
    const barbara: Booking = { start: 15, end: 17, who: "barbara" }
    const linusMessage = await roomA.send.book(linus)
    const margaretMessage = await roomA.send.book(margaret)
    const barbaraMessage = await roomA.send.book(barbara)
    const drainedAsyncMessages = await runtime.testing.drain()
    assert.equal(drainedAsyncMessages, 3)
    const asyncSends = [
      asyncSendAttempt(linus, await linusMessage.outcome()),
      asyncSendAttempt(margaret, await margaretMessage.outcome()),
      asyncSendAttempt(barbara, await barbaraMessage.outcome()),
    ]
    assert.deepEqual(asyncSends, expectedSummary.asyncSends)

    // 4. Read the final bookings with snapshot() and confirm no two stored
    // bookings overlap in either room.
    const roomABookings = bookingsView(await roomA.snapshot())
    const roomBBookings = bookingsView(await roomB.snapshot())
    assert.deepEqual(roomABookings, expectedSummary.finalBookings.roomA)
    assert.deepEqual(roomBBookings, expectedSummary.finalBookings.roomB)
    assertNoOverlaps(roomABookings)
    assertNoOverlaps(roomBBookings)
    const finalBookings = { roomA: roomABookings, roomB: roomBBookings }

    summary = {
      concurrentDirectCalls,
      otherRoomOverlappingBooking,
      asyncSends,
      drainedAsyncMessages,
      finalBookings,
      noOverlappingBookings: true,
    }
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true })
  }

  assert.ok(summary)
  assert.equal(existsSync(directory), false)
  const fullSummary = { ...summary, temporaryStateRemoved: true }
  assert.deepEqual(fullSummary, expectedSummary)
  return fullSummary
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const summary = await proveDoubleBooking()
  console.log(JSON.stringify(summary, null, 2))
}
