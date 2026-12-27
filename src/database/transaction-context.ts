import { createContextStore } from "../platform/context-store.js"

type DatabaseScopeKind = "transaction" | "connection"

interface DatabaseScope {
  database: object
  kind: DatabaseScopeKind
  active: boolean
}

const databaseScopes = createContextStore<readonly DatabaseScope[]>()

function withDatabaseScope<Result>(
  scope: DatabaseScope,
  operation: () => Promise<Result>,
): Promise<Result> {
  const scopes = [...(databaseScopes.getStore() ?? []), scope]
  return databaseScopes.run(scopes, async () => {
    try {
      return await operation()
    } finally {
      scope.active = false
    }
  })
}

function databaseScopeActive(kind: DatabaseScopeKind, database: object): boolean {
  return (
    databaseScopes
      .getStore()
      ?.some((scope) => scope.kind === kind && scope.database === database && scope.active) ?? false
  )
}

export function withDatabaseTransaction<Result>(
  database: object,
  operation: () => Promise<Result>,
): Promise<Result> {
  return withDatabaseScope({ database, kind: "transaction", active: true }, operation)
}

export function databaseTransactionActive(database: object): boolean {
  return databaseScopeActive("transaction", database)
}

export function withDatabaseConnection<Result>(
  database: object,
  operation: () => Promise<Result>,
): Promise<Result> {
  return withDatabaseScope({ database, kind: "connection", active: true }, operation)
}

export function databaseConnectionActive(database: object): boolean {
  return databaseScopeActive("connection", database)
}
