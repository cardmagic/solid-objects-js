import { vi } from "vitest"

export function useControlledClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "performance", "Date"],
  })
}
