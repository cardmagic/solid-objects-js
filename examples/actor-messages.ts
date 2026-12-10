import { Actor } from "solid-objects"

export class AuditLog extends Actor {
  static override readonly actorType = "AuditLog"

  entries: string[] = []

  record({ entry }: { entry: string }): number {
    this.entries = [...this.entries, entry]
    return this.entries.length
  }
}

export class Account extends Actor {
  static override readonly actorType = "Account"

  disabled = false

  disable({ auditLogId }: { auditLogId: string }): void {
    this.disabled = true
    this.sendTo(AuditLog.ref(auditLogId)).record({ entry: `${this.actorId} disabled` })
  }
}
