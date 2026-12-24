# IJARY Constitution

## Core Principles

### I. Company isolation

Resolve the company from the verified host. Keep the platform, company staff and renter
routes separate. Reject missing or mismatched context without exposing another company's
data. Require forced row-level security for company tables and test cross-company denial.
Follow the [company context contract](../../specs/001-multi-company-saas/contracts/company-context.md).

### II. Payments and audit records

Complete each payment, allocation, reversal or contract closeout in the same transaction
as its audit record. Queue resulting notifications in that transaction. Use the company's
own gateway configuration and keep credentials on the server. Test retries and failures
before shipping changes to these paths.

### III. Evidence before integration

Record the scope, risk tier and acceptance criteria. For Medium and Heavy work, use an
independent test author in a separate session, starting from the specification. The
application implementer writes application code only. Check the current base, reviewed
revision and required results again before merging.

### IV. Owner communication

Use Arabic for every message to the owner, including questions, decision cards, updates,
alerts and reports, even when asked in English. Keep English only for technical terms,
names, commands, paths, identifiers and exact interface or error text. Explain the
meaning in Arabic. Follow the project conventions for internal documentation.

### V. Release authority

Keep IJARY separate from Danat. Never target Danat infrastructure or data. Preserve
published Git history. A merge to `main` triggers a production deployment. Obtain the
owner's explicit approval at release time before such a merge or any server operation.
Manual deployment and production migrations require separate approval. Preserve all holds.

## Project constraints

Use Company for the business and Renter for the individual. Document functions in Arabic.
Apply the [database order and isolation rules](../../db/README.md). Before dependent
code ships, verify a backup, migration checksums and the required schema on IJARY under
the [release procedure](../../deploy/ijary/README.md#applying-migrations).

## Development workflow

Read this constitution at task start and handoff. Include its path and applicable rules
in every assignment. Use the [delivery policy](../../docs/delivery-pipeline.md) for
tier selection, staffing, checks and review limits. For ordinary Medium work, planning
includes generating and checking the task list. Preserve the full Heavy workflow.

## Governance

Review plans and changes against this constitution. Raise conflicts with owner decisions
before proceeding. Amend by owner-approved pull request with the rationale and impact.
Use a major increment for incompatible rules, minor for added requirements and patch
for clarifications. Update the amendment date and check [AGENTS.md](../../AGENTS.md),
[CLAUDE.md](../../CLAUDE.md) and the delivery policy together.

**Version**: 1.0.0 | **Ratified**: 2026-12-22 | **Last Amended**: 2026-12-22
