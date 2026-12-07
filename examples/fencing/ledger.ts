import { access } from "node:fs/promises"
import { Actor } from "solid-objects"

export class FencedLedger extends Actor {
  static override readonly actorType = "FencedLedger"

  entries: string[] = []
  writer: number | null = null

  async record({ entry, gate }: { entry: string; gate?: string }): Promise<number> {
    if (gate && this.currentMessage?.attempt === 1) await waitForFile(gate)
    this.entries = [...this.entries, entry]
    this.writer = process.pid
    return this.entries.length
  }
}

async function waitForFile(path: string): Promise<void> {
  for (;;) {
    try {
      await access(path)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}
