# Unified delivery pipeline v1.1

The project manager classifies and starts each new task automatically. Record the tier, reason, scope, acceptance checks and exceptions in the brief and PR. Reclassify when risk changes. Ask the owner in Arabic about unresolved business choices, exceptions or reserved actions. Keep work already reviewed and carry forward the review count.

This policy supersedes prior tier cards, role assignments, review budgets and routine merge approvals. Project-specific checks, constitutions, release constraints and explicit holds still apply. The policy guides agents. It does not configure branch protection, provision models or activate deployments.

## Choose the highest applicable tier

| Tier | Examples and exclusions | Required work |
| --- | --- | --- |
| Light | Documentation, translation and isolated visual changes up to roughly 150 lines. Excludes application logic, API, dependencies, CI changes, databases, money and access controls. | The manager may implement directly. Write a short scope, check claims and links or affected views, then run applicable CI. No general review-bot wait. |
| Medium | Ordinary features, forms, search, bounded refactors, routine bug fixes and CI setup outside sensitive paths. | Use a proportionate specification and plan, independent tests, local checks and joint review. |
| Heavy | Money, stock accounting, authentication, permissions, company isolation, security, schema changes, long jobs, destructive data changes and production infrastructure. | Full specification, rollout and recovery plan, one independent plan debate before implementation, independent tests and full review. Include failure, integration, isolation and rollback checks as applicable. |

Risk overrides size. A one-line payment change is Heavy. Assign difficult implementation directly to GLM 5.4 High even if the task is Medium.

## People and models

Use the first available approved option for each role. Check provider access, exact model and supported effort before delegation. Record actual selections and gaps. Do not claim a tool ran if unavailable. If the list is exhausted, ask for a decision and continue independent work.

| Responsibility | Order and boundaries |
| --- | --- |
| Orchestration | Gemini Neon Orchestrator → Astra 6.3 High → GLM 5.4 High → MiniMax M4 High. The manager coordinates scope, acceptance criteria, ownership, CI and delivery. |
| Specification and plan | Use the `speckit-specify` and `speckit-plan` skills. Astra 6.3 High first, Neon High second, GLM 5.4 High third. For Heavy, the next option from another model family challenges the plan once. Resolve objections before implementation. |
| Application implementation | Use the `speckit-implement` skill. DeepSeek 4.1 Flash via MiniMax → DeepSeek 4.1 Flash via OpenCode → GLM 5.3 Flash → MiniMax 3.1 Flash → Gemini Helium → Sol 6.2, at High except Sol 6.2 at Medium. The implementer also fixes every reviewer and Codex Bot finding, in this same order. Route difficult work or two unsuccessful ordinary fixes to GLM 5.4 High. |
| All Medium and Heavy tests | Gemini Helium Medium → GLM 5.3 Flash → MiniMax 3.1 Flash → DeepSeek 4.1 via the implementation providers in order. Use the same fallback effort as implementation. Exclude every model that implemented this task, even under a different provider. Keep a separate session. |
| Review | Sol 6.2 High → Neon High → GLM 5.4 High → Astra 6.3 Medium. The first available option from another model family than the implementer reviews the diff independently. Codex Bot reviews the PR. The manager verifies evidence and coordinates corrections. |

Take the options in each row in order. Move to the next when a quota runs out, a provider fails, or a model family must stay independent from the one that wrote the work. Apply the order to each new assignment, review round and finding fix. Never interrupt a running subtask to apply it.

## Project constitution

Read the [project constitution](../.specify/memory/constitution.md) at the start of every
task or handoff. Apply the approved version. Use `speckit-constitution` for adoption
or an approved amendment. Include the link in every delegation brief and check the
applicable principles when planning and reviewing.

## Medium in three stages

For ordinary Medium work with Spec Kit available, the manager coordinates three stages.
1. **Specify.** Use `speckit-specify`. Run `speckit-clarify` when ambiguity affects
   behavior, scope or acceptance. Resolve those questions before planning.
2. **Plan.** Run `speckit-plan`, then automatically run `speckit-tasks` in the same
   assignment. Verify `plan.md` and `tasks.md` cover the current `spec.md` and its
   acceptance criteria. Use `speckit-analyze` when dependencies overlap, artifacts
   disagree or a project rule requires it. Repair gaps before implementation.
3. **Implement.** Use `speckit-implement` with the verified task list. Regenerate stale
   or missing tasks first. Keep test ownership independent throughout.

These stages describe the manager's work. A constitution file alone does not install
Spec Kit or run its commands. When tooling is missing, record the gap and use the
existing proportionate Medium process. Do not report an unrun command as successful.

## Heavy and independent tests

For Heavy use specify → clarify → plan → tasks → analyze → implement. Keep the independent
plan debate and all project checks. If tooling is missing, record which step is blocked.
The independent test author starts from the specification and acceptance criteria, owns
all test changes including regressions and fixes, and verifies expected failure and
success where reproducible. The implementer owns production code only. Preserve this
separation on escalation.

## Review and merge

1. Run the relevant code, documentation and test guards and project checks. Open a scoped PR and record the actual commands, failures and omissions.
2. For Medium and Heavy, collect the reviewer's and the Codex Bot's findings on the same revision. Combine them in **one round**. Verify evidence, deduplicate and send fixes together to the respective authors. Repeat only when needed. Never count CI reruns as reviews or reset the counter on a push, rebase or handoff.
3. Allow at most **three shared rounds**. Ask the owner by decision card before each additional round. Stop early when clear and project minimums are met. P0/P1 and failed mandatory checks block merge at any round. File a linked GitHub issue for each safely deferred P2/P3 with impact and acceptance criteria. Escalate unresolved blockers. A missing required review is not a pass.
4. Verify the latest PR head, current base, mergeability and required results immediately before merging. Record the tested merge revision when CI uses one. Rerun affected checks on changes. Missing, pending, failed, cancelled or unexpectedly skipped checks are not green. Respect documented path filters.
5. The manager may merge **all tiers** once all applicable gates pass, including for money, migrations and permissions. IJARY also requires explicit owner approval at release time because merging to `main` deploys immediately. An explicit hold, branch restriction or unmet release prerequisite blocks the affected action.
6. Manual deployments and applying production migrations require separate explicit owner approval. If a merge would apply a production migration, obtain that approval first. Preserve backup, staging and recovery procedures. Never change deployment settings or lift a hold by inference.
7. Report the PR, tested commit, CI and reviews, deferred issues, remaining work and next recommendation in Arabic. Distinguish merged code from a verified deployment.

## Repository requirements

- Apply the [IJARY constitution](../.specify/memory/constitution.md) and the
  [project checks](../CLAUDE.md#commands-bun). Use the [Bun scripts](../package.json)
  for lint, type checking and unit tests. Run the database checks for SQL changes on a
  clean disposable database. Keep the guard checks and Arabic function comments.
- Preserve published history with a merge commit. Follow the [IJARY release
  procedure](../deploy/ijary/README.md) and [database instructions](../db/README.md).
  Obtain explicit approval at the time of a release, even on a green documentation PR.
  Never target Danat. Keep manual deployment and production migration approvals separate.
- After a merge, report the active plan under «ما تم», «الباقي» and «التوصية».
  End reports with «المطلوب منك», «الخطوة الجاية اللي أنصح بيها» and «ملاحظة».
  Use «مفيش» for empty sections.

## Changes

- **v1.1, 2026-12-23.** The owner reordered the specification, implementation and review
  options, tied the Spec Kit skills to those three roles, and made the implementer the role
  that fixes review findings. Tiers, review rounds, tests and release rules are unchanged.
- **v1.0, 2026-12-22.** First version.
