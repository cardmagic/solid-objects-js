# 0001. Contract-first verification

## Context

Agent-written code is cheap to produce; reviewing it is the bottleneck. When a
change costs almost nothing to generate, the queue of changes waiting for a
careful read grows faster than anyone can read them, and a review that skims
every line misses the mistakes that matter.

Example tests do not close that gap on their own. An example test names the
inputs someone thought of; it can overfit to the path the author took and stay
green when an edge case, an interleaving, or a failure path breaks the rule the
code was meant to keep. A reviewer who reads only the implementation cannot
tell which rules still hold and which were quietly relaxed.

## Decision

High-leverage seams carry explicit contracts:

- **Preconditions:** what must be true before a call, for example which owner,
  token, and generation a fenced write requires.
- **Postconditions:** what the call leaves behind on success, and what it
  leaves behind on a rejected call.
- **Invariants:** what holds across every step, for example at most one valid
  activation lease holder per instance, or a sequence order that never
  decreases.

Each contract is checked by property-based tests over generated inputs and
sequences, and where query volume or time matters, by resource budgets. In
TypeScript, contracts are stated with Zod or Effect Schema and properties are
generated with fast-check.

Reviewers review contracts, not every implementation line. A review asks three
questions:

1. Did any contract, schema, or auth boundary change?
2. Do the contracts match the requirement?
3. Did the verification harness pass?

## Consequences

Contract and property files are protected. Changing one is a deliberate,
reviewed decision, not incidental cleanup inside a larger change.

A contract makes the rule machine-checked and easy to review, but runtime
checks and property tests are not proofs. They exercise the cases the
generators reach with the inputs the schema admits. Describe them as checked
contracts, never as formal verification.

## What counts as weakening a contract

- Deleting or skipping a contract, property, or budget, including disabling a
  property in CI or marking it as expected to fail.
- Loosening a precondition, postcondition, invariant, or schema, for example
  accepting a broader input or a weaker assertion.
- Reducing the number of generated cases or widening a budget so that a failing
  property passes.
- Adding a broad catch clause or escape hatch that bypasses a check.
- Editing this ADR to permit any of the above.
