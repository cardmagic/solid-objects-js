import { Actor } from "solid-objects"

export class Account extends Actor {
  static override readonly actorType = "Account"

  balanceCents = 0
  credits = 0

  credit({ amountCents }: { amountCents: number }): number {
    this.balanceCents += amountCents
    this.credits += 1
    return this.balanceCents
  }
}
