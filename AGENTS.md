> [!IMPORTANT]
> This repository (`lolotam/ijary-Danat`) is not connected to Lovable. Still,
> never rewrite published git history: no force pushing, and no rebasing,
> amending or squashing of commits already pushed to a shared branch.

## Unified delivery pipeline v1.1

At task start and handoff, every manager, implementer, test author and reviewer reads the
[IJARY constitution](.specify/memory/constitution.md) and the [delivery policy](docs/delivery-pipeline.md).
Include the constitution path and applicable rules in every assignment. Reply to the owner
in Arabic throughout, including progress, questions, decision cards and reports. Keep
English only for technical terms and exact names or identifiers.

The manager selects and starts Light, Medium or Heavy automatically. Medium and Heavy
require independent tests and at most three joint rounds of the policy's reviewer and the
Codex Bot.
Get approval before any extra round. Failed checks and P0/P1 block merge. Record deferred
findings in GitHub. Preserve IJARY release approval, company isolation and all holds.

## Writing code in this repo

**Keep every new file under 500–600 lines.** Past that, split by responsibility —
not by technical layer — so each file has one clear job and things that change
together stay together. It keeps the codebase maintainable and scalable, and it
keeps files small enough for an agent to hold in context and edit reliably. If a
file you are already working in has outgrown the ceiling, splitting it is in
scope; do not refactor unrelated large files you merely read.

**Document every function in Arabic, in a comment above it.** Arabic is the
product's primary language and the UI is RTL — the people maintaining this code
read Arabic first. English may follow for terms with no settled Arabic
equivalent, and for the *why*: the reasoning, trade-off or incident behind a
non-obvious choice.

```ts
/**
 * يحسب إجمالي الإيجار الشهري للعقد من إيجارات الوحدات المرتبطة به.
 *
 * Mirrors the database trigger that maintains `contracts.monthly_amount`;
 * the join table is the source of truth, this is the client-side view of it.
 */
```

Comments still explain *why*, never restate *what* the next line does.

## Guard skills — required on every feature

Project gates (`bun run lint`, `typecheck`, `test`, `test:sql`) prove the code
runs. They do not prove it is any good. On **every** feature implementation,
before presenting, committing or merging:

- run **`clean-code-guard`** after any production code is written, edited,
  refactored or fixed;
- run **`test-guard`** after any test is written or edited, and when reviewing
  test files;
- run **`docs-guard`** after any docstring, README, changelog or API-doc change.

This applies to work done by delegated agents too — treat their output as
untrusted until it has been through the matching guard. A green suite is silent
about a test that asserts nothing, a mocked internal helper, or a catch block
that swallows the error; the guards are what catch those.

## Deployment and migrations

Use only the [IJARY release procedure](deploy/ijary/README.md). Never target Danat.
Dokploy rebuilds IJARY on pushes to `main`. Get explicit owner approval at release
time before merging to `main` or touching any server. Preserve published history
with a merge commit. Manual deployment and production migrations need separate approval.

Schema changes are manual. Follow the [database order](db/README.md), test on a clean
database, back up first and check migration files against the reviewed bytes before
applying them. Verify prerequisites before releasing dependent code.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:

- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
