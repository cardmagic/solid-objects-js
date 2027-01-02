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
- **Adapter changes:** run `pnpm run test:postgresql` and `pnpm run test:mysql` against real databases, and `pnpm run test:redis` when wake-ups change. Check the skip counts: a skipped test looks like a passing one.
- **Packaging or CLI changes:** run `pnpm run pack:check` and `pnpm run test:package`.
- **Recovery, fencing, or effect delivery changes:** run `pnpm run test:recovery`, `pnpm run test:fencing`, and `pnpm run test:at-least-once`.
- **Cloudflare changes:** run `pnpm run test:cloudflare` and `pnpm run check:cloudflare`.
- **Bug fixes:** show the reproducing test failing before the fix and passing after.

## Evidence

Paste into the pull request description the exact commands you ran and their observed result lines: test counts, pass/fail, and skip counts.

For UI changes, include screenshot links. If a check could not run, name it and give the reason.

Never write "tests pass" without output.
