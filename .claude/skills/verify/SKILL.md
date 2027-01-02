---
name: verify
description: Use before opening or updating a pull request, and whenever a change is claimed done. Runs the repository's real build, test, browser, adapter, packaging, recovery, and Cloudflare checks and requires their observed output in the pull request description.
---

# Verify

Run the repository checks for the change and put their observed output in the pull request description. The Always list matches the gates the CI quality job runs and includes the validation list in [CONTRIBUTING.md](../../../CONTRIBUTING.md#validation). Use the commands as they are; do not invent new tooling, and never write "tests pass" without output.

## Always

From the repository root:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run check
pnpm run test:coverage
pnpm run build
pnpm run test:cloudflare
pnpm run check:cloudflare
pnpm run pack:check
pnpm run test:package
pnpm run test:recovery
pnpm run test:at-least-once
pnpm audit --audit-level=high
```

## By change type

- **Browser, dashboard, or browser-runtime changes:** run `pnpm exec playwright install --with-deps chromium` if needed, then `pnpm run test:browser`. Attach a screenshot for visible UI changes.
- **Adapter changes:** set `SOLID_OBJECTS_DATABASE_URL` to a disposable `postgresql://...` database and run `pnpm run test:postgresql`, then set it to a disposable `mysql://...` database and run `pnpm run test:mysql`. When wake-ups change, set `SOLID_OBJECTS_REDIS_URL` to a disposable `redis://...` server and run `pnpm run test:redis`. Without its matching URL, a suite skips its PostgreSQL, MySQL, or Redis adapter tests without failing, so treat a skipped adapter test as a failure unless that adapter is deliberately out of scope, and report the skip counts.
- **Fencing changes:** run `pnpm run test:fencing`.
- **Bug fixes:** show the reproducing test failing before the fix and passing after.

## Evidence

Include the exact commands you ran and their observed result lines: test counts, pass/fail, and skip counts. Redact credentials in connection strings before pasting commands or output. For UI changes, include screenshot links. If a check could not run, name it and give the reason.
