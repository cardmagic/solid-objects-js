---
name: verify
description: Use before opening or updating a pull request, and whenever a change is claimed done. Runs the repository's real build, test, browser, adapter, packaging, recovery, and Cloudflare checks and requires their observed output in the pull request description.
---

# Verify

Run the real repository checks for the change and put their observed output in the pull request description. Use the commands below as they are; do not invent new tooling, and never write "tests pass" without output.

## Always

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run check
pnpm run build
pnpm test
```

## By change type

- **Browser, dashboard, or browser-runtime changes:** run `pnpm exec playwright install --with-deps chromium` if needed, then `pnpm run test:browser`. Attach a screenshot for visible UI changes.
- **Adapter changes:** set `SOLID_OBJECTS_DATABASE_URL` to a disposable `postgresql://...` database and run `pnpm run test:postgresql`, then set it to a disposable `mysql://...` database and run `pnpm run test:mysql`. When wake-ups change, set `SOLID_OBJECTS_REDIS_URL` to a disposable `redis://...` server and run `pnpm run test:redis`. Without its matching URL, a suite skips its PostgreSQL, MySQL, or Redis adapter tests without failing, so treat a skipped adapter test as a failure unless that adapter is deliberately out of scope, and report the skip counts.
- **Packaging or CLI changes:** run `pnpm run pack:check` and `pnpm run test:package`.
- **Recovery, fencing, or effect delivery changes:** run `pnpm run test:recovery`, `pnpm run test:fencing`, and `pnpm run test:at-least-once`.
- **Cloudflare changes:** run `pnpm run test:cloudflare` and `pnpm run check:cloudflare`.
- **Bug fixes:** show the reproducing test failing before the fix and passing after.

## Evidence

Include the exact commands you ran and their observed result lines: test counts, pass/fail, and skip counts. Redact credentials in connection strings before pasting commands or output. For UI changes, include screenshot links. If a check could not run, name it and give the reason.
