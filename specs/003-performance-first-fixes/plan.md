# Implementation plan — Spec 003

2026-12-23 · [Specification](spec.md) · [Ordered tasks](tasks.md)

## Summary and sequence

Deliver three independently verifiable Staff reads. Replace one expensive
property calculation, fix the Renter's paid total and history, then filter
three unit lists before paging. Each PR targets `main` by merge commit.

| PR  | Branch                            | Base at creation       | Heavy because                      | Forward migration               |
| --- | --------------------------------- | ---------------------- | ---------------------------------- | ------------------------------- |
| A   | `perf/003a-invoice-month-summary` | `main`                 | Financial summary and definer SQL  | `360_invoice_month_summary.sql` |
| B   | `fix/003b-renter-payments`        | Updated `main` after A | Staff money figure                 | None                            |
| C   | `perf/003c-unit-history`          | Updated `main` after B | Billing data, RLS, RPC and indexes | `361_unit_history.sql`          |

A is the only active implementation scope. The highest file on `main` at
design time was `357_company_owner_tenant_links_and_buckets.sql`. Open pull
requests #20 and #21 already add `358_company_owner_guard_hardening.sql` and
`359_user_roles_tenant_link_cleanup.sql`. The recheck before the first push
on 2026-12-23 found them, so A uses 360 and C uses 361. Recheck the numeric
order on `main`, on remote branches and in open pull requests before each
SQL assignment. If a prefix is taken, update the affected plan, tasks and
rollback paths before implementation. Preserve published history.

## Global constraints (quote verbatim in every brief)

1. Every new or changed function has a doc comment **above** it that leads with
   an Arabic description; English may follow for the why. Comments explain why,
   never restate the next line.
2. No new file over 500 lines. Split by responsibility.
3. Company / Renter / Staff / Super admin. Keep legacy identifiers such as
   `tenants` for Renters only.
4. Server-only secrets never reach the browser. Keep Company provider secrets
   encrypted. Only `last4` may be returned to screens. Never put a secret in a
   `VITE_` variable, a log, an audit row, a document or an API response.
5. Company server code uses `companyClient(companyId)`; `platformClient` /
   `supabaseAdmin` only from the ESLint allow-listed platform files. Do not add
   a file to that allow-list.
6. Every company-scoped table: `company_id`, forced RLS, policies to
   `authenticated, company_service` with hoisted
   `company_id = (select public.current_company_id())`. Platform-global tables
   go on the allow-lists in `src/db/isolation/tablesScoped.sqltest.ts`; new
   `security definer` functions either reference `current_company_id` or go on
   `DEFINER_ALLOWLIST` in `src/db/isolation/definerFunctions.sqltest.ts`.
   Prefer `security invoker` when caller rights suffice. Hoist auth helpers in
   policies too. Never grant DELETE on `companies`.
7. Never select the oldest Company as a fallback or reproduce that lookup,
   even in comments.
8. Migrations are new files `db/migrations/<n>_<snake>.sql`; never edit an
   existing migration. After a schema change, hand-copy the new entries into
   `src/integrations/supabase/database.types.ts` (do not overwrite it).
9. Bilingual UI strings go through `src/i18n/` (Arabic first, English too); RTL.
10. Do not deploy, do not touch any server, do not run anything against Danat
    production. Do not commit — the orchestrator commits.
11. Run `bun run lint`, `bun run typecheck`, `bun run test` and, for SQL changes,
    `bun run test:sql` on clean disposable Postgres. Use `bun run test:db --fresh`
    for a clean Docker rebuild. Record omissions and verify CI. Apply
    `clean-code-guard` to production changes, `test-guard` to test changes and
    test reviews, and `docs-guard` to documentation and function comments.

## Constitution check and delivery roles

Read [the constitution](../../.specify/memory/constitution.md) and
[delivery policy](../../docs/delivery-pipeline.md) at start and handoff.
Include `.specify/memory/constitution.md`, the applicable rules below and the
constraints above in every assignment. Repeat this check after design and on
the final diff. No exception is assumed.

- **I** — Existing host resolution, Company profile match, module gates and
  forced RLS remain authoritative. Keep Staff, Renter and Super admin routes
  separate. A retains explicit scoping. B reuses the scoped summary. C uses
  the caller's rights. Test two Companies and null context for each PR.
- **II** — Read-only changes. Verify amounts, retries and failures against
  independent fixtures. Preserve payment, audit and notification transactions.
- **III** — The manager records tier, scope, acceptance, actual models, effort,
  exceptions, checks and revision. Before implementation obtain one independent
  Heavy challenge of this Astra design and resolve objections. The delivery
  policy names Fable 5.2 Medium as the challenger. Its provider was disabled,
  so the owner chose Neon High. The 2026-12-23 challenge required corrections
  to migration atomicity, tab selection, retry states and sort scope. This
  revision addresses all four. Keep this challenge separate from PR reviews.
- **IV–V** — Arabic owner communication. No Danat operations. Preserve all holds
  and obtain separate release approvals as described below.
- **Implementer** — GLM 5.3 Flash, production code including forward and recovery
  SQL only. Route difficult work or two unsuccessful fixes to GLM 5.4 High.
- **Independent test author** — Gemini Helium Medium in a separate session,
  starting from [spec.md](spec.md) and its acceptance cases. Own every new or
  changed test and subsequent test fix. Never reuse an implementation model.
  Confirm availability and follow the policy's fallback order for any gap.
- **Manager** — Verify changes and guards, commit, open each PR and coordinate
  reviews. Neon High and Codex Bot review the same revision in one shared round.
  Consolidate findings by role. Carry the count through pushes and handoffs.
  Stop when clear, at most three rounds per PR before explicit owner approval
  for each extra round. Link a GitHub issue with impact and acceptance for
  every safely deferred P2/P3. P0/P1, absent required reviews and failed or
  incomplete required checks block merge.

## Technical context and evidence

React 19 and TypeScript 5 with TanStack Query 5, Supabase JS 2, PostgREST and
Postgres. The browser uses the existing authenticated client. Tests use Vitest
and the disposable Postgres setup in `scripts/test-db.sh`. Versions follow
[package.json](../../package.json) and [CI](../../.github/workflows/ci.yml).
No dependency, new table or policy is required.

The manager's local `round2-evidence.md` §§1–5 and scripts `summarycmp.js`,
`summarycmp2.js`, `unitcheck.js` and `unitfix.js` are external scratch artifacts.
[SC-A through SC-C](spec.md#success-criteria-and-evidence-limits) preserve the
observations and limits. Record dataset sizes, caller role, plans and timings
on a comparable disposable fixture. Compare results before timings. Do not
depend on those scripts in CI or infer network latency from local SQL.

### A — Preserve the month summary contract

`src/routes/admin.invoices.tsx` calls `useMonthlyInvoiceSummary` with year and
property. `monthlyInvoiceSummaryQuery` in `src/hooks/useInvoices.ts` converts
all six fields. No caller or `src/integrations/supabase/database.types.ts`
change. Migration 360 uses `CREATE OR REPLACE` on just the first function in
`db/migrations/302_functions_summaries_portfolio.sql`.

- Keep `public.get_invoice_month_summary(p_year integer, p_property_id uuid default null)`
  returning `TABLE(month integer, count bigint, total numeric, paid numeric,
outstanding numeric, overdue bigint)`, `LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp`. Preserve ownership and ACLs. Leave the
  entire opening guard unchanged before both branches. Missing Company raises
  `COMPANY_REQUIRED`, unauthorized access raises `Permission denied` (42501).
  Authenticated callers require `invoices.read` via `has_permission` including
  module gating in migration 320. Preserve the existing service role checks.
- NULL property uses an early `RETURN QUERY` with the existing whole-invoice
  calculation, then `RETURN`. Keep months 1–12 and all Company/year invoices.
  No rent CTE or item/unit work in that branch.
- For a property follow evidence §2.2 v2. Select `year_invoices` scoped by
  `v_company_id` and `p_year`. Join only their invoice items and units, each
  constrained to `v_company_id`. Exclude both flagged kinds. Materialize rent
  once grouped by invoice and property, then sum those groups per invoice.
  Left join totals `t` and the requested property group `p` by invoice. Use
  `p.invoice_id IS NOT NULL` for touches and exactly
  `coalesce(p.amount / nullif(t.amount, 0), 0)` for share. Qualify references
  to avoid PL/pgSQL output-name ambiguity. Reuse the month series, outer join,
  count filters, rounding and ordering in 302. No per-invoice rent rescans.
- Verify all columns for both branches. Inspect `EXPLAIN (ANALYZE, BUFFERS)`
  on the inner statements with equivalent parameters. An outer function scan
  alone cannot demonstrate the removal of both correlated scans. Exercise the
  actual RPC as authorized Staff as well. Keep slow comparisons outside CI.
  In CI inspect the installed function body for the early return and the old
  correlated rent scan pattern. Only this structural regression check should
  fail on 302. Include cancelling rent and both service roles. Migration 342
  resolves Company claims for `company_service` only among those roles.

### B — Separate the card from payment pagination

In `src/routes/admin.tenants.$id.index.tsx`, keep `TENANTS_READ` gating the
page. Use `usePaymentsSummary({ tenantId: id }, canReadPayments)` from
`src/hooks/usePaymentsSummary.ts`. Read `data.full.total` on success and pass
it to `formatKwd`. Migration 302's `get_payments_summary` already filters on
Company, Renter, confirmed status and absent reversal link. Its net subtracts
refunds. Migration 308's `reverse_payment` normally changes the original to
`reversed`. The distinct confirmed-with-link case is represented in
`src/db/moduleSummaries.sqltest.ts`. Keep outstanding invoices and
`fetchAll: true` untouched. No migration.

- Check permission errors and loading before the existing page denial.
  Only when permissions have finished loading without error, `TENANTS_READ`
  is granted and `PERMISSIONS.PAYMENTS_READ` is denied does the card retain
  its zero fallback. Ignore cached amounts and disable both payment reads
  unless both permissions are granted. Give the summary its own loading,
  error and retry states, including failed refreshes. Update `tenants.paidTotal`
  in `src/i18n/locales/ar/users.ts` and `src/i18n/locales/en/users.ts`.
- `src/hooks/usePayments.ts` supports `page`, `pageSize`, exact count and
  `created_at DESC, id DESC`. It has no `fetchAll`. Reuse the existing
  `Pager` from `src/components/admin/Phase2Ui.tsx` with 100 rows and the
  existing page-local sort. Number displayed rows using
  `(page - 1) * pageSize + index + 1`. Reset page on Renter change.
- `TenantContractTabs.tsx` renders `TenantWideTabs.tsx` only when there are no
  visible contracts. Place the paged query and table in one shared Renter
  payments panel under `src/components/admin/tenant-detail/`. Use it in the
  existing wide payments tab and expose the same panel through a payments-only
  tab when contracts exist. Add `tenants.allPayments` in both users locale
  files above for «كل المدفوعات» and “All payments” in both paths.
  `payments.title` currently means “Manual payments”.
- `TenantContractTabs` owns the active tab, either a visible contract ID or
  a dedicated payments value. The parent clamps `selectedTabContractId` to
  contract IDs, so binding the active tab directly to it loses the payments
  selection. Pass only visible contract IDs to `onSelectedContractIdChange`.
  Keep the last contract for the logo while paging payments. On Renter change
  reset to the first visible contract in oldest-first order once loaded.
  Fall back to the first if a selected contract disappears. Keep the wide
  view when none are visible. Preserve `ContractTabPanel.tsx` allocations and
  remove obsolete payment props.

### B and C — Failure handling and paging

- In `src/hooks/usePermissions.ts` expose a retry action that refetches the
  failed roles query first if needed, otherwise the failed permissions query.
  Inspect `error` before interpreting `can()` in either route. A failed query
  can report both `isLoading` and `can()` false. Withhold protected content
  until access resolves. Check errors even with cached data.
- Add optional `onRetry` to `TableState` in `src/components/admin/Phase2Ui.tsx`.
  On error show the existing message plus a button when supplied. Add
  `common.retry` («إعادة المحاولة» / “Retry”) in `src/i18n/locales/ar/admin.ts`
  and `src/i18n/locales/en/admin.ts`. Use the same action label on cards and
  permission errors. Retry only the failed query, preserving its scope and
  requested page. Leave unrelated callers unchanged.
- Only pass `Pager` a valid page and a successful count for the same authorized
  list and filters. On page failure retain the last such count if still valid
  for the requested page. Otherwise hide the pager and offer retry plus a
  return to page 1 for later pages. Never substitute zero for an unknown
  count. On a smaller successful count, reset to
  `max(1, ceil(count / pageSize))` if out of range and load that page before
  rendering. Discard prior counts on record, filter or permission changes.

### C — Filter before ordering, counting and paging

- In `src/hooks/useInvoices.ts` add optional `lineUnitId` to `InvoiceListParams`,
  destructuring and query identity. Reuse `invoice_items!inner(unit_id)` and
  `.in("invoice_items.unit_id", [lineUnitId])`. Intersect with matching units
  if a property is supplied, returning empty for no overlap. Strip filter-only
  embeds before normal relation loading. Preserve the direct `unitId` predicate
  used by `src/routes/admin.invoices.tsx`, the only current caller passing it.
- Extend `ContractListParams` in `src/hooks/contractHelpers.ts` and the range
  query in `src/hooks/contractListing.ts` with optional `unitId`. Select
  `contract_units!inner(unit_id)` and filter on `contract_units.unit_id`.
  Strip the embed before attaching complete relations. Propagate the filter
  through relevant list/export keys and calls. Keep existing archive logic.
- In `db/migrations/361_unit_history.sql` define
  `public.unit_payments(p_unit_id uuid) RETURNS SETOF public.payments`,
  `LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp`.
  UNION direct payment IDs and IDs from `payment_allocations` joined to
  `invoice_items` on invoice and Company for the unit. Include Company in
  both ID sets and join back to payments on Company and ID. No caller-supplied
  Company, privilege elevation, status filter or split amount. NULL matches
  nothing. RLS is the sole Company gate. Revoke execute from `PUBLIC, anon`,
  grant to `authenticated, company_service, service_role` following 302 and 320. Use only the signed-in browser client on this page. No entry in
  `DEFINER_ALLOWLIST`. Hand-add the UUID argument as a string and payment
  row array result under Functions in `src/integrations/supabase/database.types.ts`.
- Add two partial indexes with `CREATE INDEX IF NOT EXISTS`, without
  `CONCURRENTLY`, following existing-table examples in migrations 319 and 332.
  Use `invoice_items_company_unit_invoice_idx` on
  `invoice_items (company_id, unit_id, invoice_id)` and
  `payments_company_unit_idx` on `payments (company_id, unit_id)`, both
  `WHERE unit_id IS NOT NULL`. Verify names, definitions and validity because
  an existing name can silently skip creation. No contract or invoice header index.
- Put explicit `BEGIN` and `COMMIT` inside 361 around both ordinary index
  builds, the SQL function and its revoke/grant statements. All support a
  transaction. The file contains no concurrent build or enum change.
  `scripts/test-db.sh` streams each file to psql without an outer transaction,
  as does the release helper. Migration 356 already wraps an index and
  function changes this way. Use the same boundary for C's recovery file.
- In `src/routes/admin.units.$id.tsx` replace the three 200-row fetches,
  ID lookups and browser membership filters with separate 50-row pages.
  Use exact counts of matching parents, including on the RPC, and server ranges
  with fixed order before range. Use `created_at DESC` then `code DESC` for invoices,
  `id ASC` for contracts and `id DESC` for payments. Keep page controls separate.
  Reset on unit change and reset the contracts page on archive change.
  Include unit, page, size and filters in query identity. Preserve financial
  refresh behavior.
- Keep `useTableSort` from `src/components/admin/SortableTable.tsx` within each
  loaded page. Retain the Renter name and combined year/month comparators in
  `src/lib/adminTableSortValues.ts`. Header clicks neither refetch nor reset
  the page. No new server sort parameters. Split the 380-line route's tabs
  into `UnitContractsTab.tsx`, `UnitInvoicesTab.tsx` and `UnitPaymentsTab.tsx`
  under `src/components/admin/unit-detail/`. Reuse `archive.view.current` and
  `archive.view.archived` from the existing notificationChannel locales.
  Retire `useUnitInvoiceIds`, `useUnitPaymentIds` and `fetchUnitPaymentIds`
  with their last caller. Transfer behavior coverage to RPC and hook tests.
- Fetch the active contract separately using the same unit filter, Current,
  `state: "active"`, first page of one in default order. Feed both active card
  and logo from that selection where they use the Renter. Keep archive changes
  independent. Distinguish denied, failed and empty results.
- Preserve `UNITS_READ`, `CONTRACTS_READ`, `INVOICES_READ` and `PAYMENTS_READ`
  in the UI. For direct SQL tests use the actual policies in 262, 264 and 340. Some billing policies check Staff membership, not every UI permission.
  Compare invoker results with caller-visible source rows. Never assume
  a missing UI permission alone implies an empty SQL result. Verify disabled
  payments and invoices separately, including direct-only matches.

## Verification and tooling gaps

- Spec Kit **specify**, **clarify**, **plan**, **tasks** and **analyze** are
  blocked as automated steps here. PowerShell, the Spec Kit CLI and slash
  commands are unavailable. The checked-in templates were followed by hand.
  Clarifications are in the spec. Manual analysis maps US1/FR-A to A,
  US2/FR-B to B and US3/FR-C to C in [tasks.md](tasks.md). FR-X1 and
  FR-X2 apply to every PR. FR-X3 covers B and C.
  A and C share migration numbering. C preserves the invoice screen's filter
  and B's payment query. No automatic analysis or implementation is claimed.
- Every PR runs `bun run lint`, `bun run typecheck` and `bun run test`.
  For A and C run `bun run test:db --fresh` then `bun run test:sql` on a
  Docker-capable disposable runner. This machine lacks Docker, so local
  `bun run test:db` and standard SQL provisioning are blocked. CI runs
  `bun run test:sql` on every PR. `src/db/globalSetup.ts` invokes the same
  `scripts/test-db.sh` provisioner. The manager's local substitute runs the same
  `src/db/**/*.sqltest.ts` files against a scratch PostgreSQL 17 that holds the
  service scaffold and every migration, through a Vitest configuration kept
  outside the repository and the `TEST_DB_URL` override read by
  `src/db/testDb.ts`. It does not exercise the provisioner and never replaces the
  clean CI run. CI also runs `bun run build`. The provisioner applies only
  `db/migrations/` after its scaffold. Verify the separate `supabase/migrations/`
  step during the disposable release rehearsal.
- Neither the Graphify executable nor the repository graph was present at
  design time. Source references were checked directly. Recheck availability
  before updating the graph after implementation.
- The test author records before/after failures where reproducible. A's
  equivalence tests should pass on both bodies. The performance regression
  needs plan evidence. Test SQL on real Postgres, including failures, retries,
  RLS and grants. Exercise hooks and rendered controls with delayed and failed
  responses. Verify embedded joins, RPC ordering, ranges and exact counts
  against disposable PostgREST separately. SQL CI alone does not test HTTP.
- Manager verifies reviewed head, current base, mergeability, tested merge
  revision when applicable, required checks and all holds immediately before
  merge. Recheck affected results after changes. Report gaps explicitly.

## Rollout, recovery and risks

Follow [Applying migrations](../../deploy/ijary/README.md#applying-migrations)
and [database order](../../db/README.md). No staging environment is assumed.
Dokploy rebuilds on `main` and never applies schema. Each server operation
requires explicit owner approval at the time. Production migration, merge and
manual deployment approvals are separate. This plan grants none.

1. Rehearse forward, failure and recovery on a clean disposable database.
   Apply `db/migrations/` in numeric order (`sort -V`), then `supabase/migrations/`
   in name order. Verify prerequisites below. Use `bun run gen:types` on a
   capable host as a reference only, discard the generated file after comparison.
2. For approved IJARY SQL work verify the actual applied set, schema, ACLs and
   recovery baseline. Take and verify a fresh `pg_dump`. Read headers and
   compare SHA-256 checksums of reviewed files to the exact server bytes,
   including recovery SQL before use. Stop on drift or missing prerequisites.
   Apply only the reviewed pending file via `psql -v ON_ERROR_STOP=1`.
   [The release helper](../../deploy/ijary/stack/apply-migrations.sh) stops
   on error without wrapping files in a transaction. Statements normally
   commit individually. Some migrations add and then use an enum value.
   Never replay the migration set. After success the helper sends
   `notify pgrst, 'reload schema';`. Send it explicitly for direct psql use.
   If commit status is uncertain or reload fails, verify the catalog before
   retrying anything. A failed reload alone requires only a schema reload.
3. Verify schema, grants, Company boundaries and old-client compatibility
   before any dependent bundle ships. After fresh release approval merge by
   merge commit and verify the deployed revision and Staff flows separately.
   Report deployment verification separately from merge. Preserve all holds.
4. Rehearse each recovery below and recheck permissions, data and compatibility.
   Use the same approval, backup, checksum and reload discipline for recovery.
   For code rollback use a reviewed revert PR. Never rewrite published commits.
   Escalate unexpected data damage for an approved backup restore.

| PR  | Prerequisites and smoke check                                                                                                                                                                                                                                                                                                   | Recovery and residual risk                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | Verify 302 body, signature, owner, grants, Company helpers, module-aware permission check, invoice fields, item flags and unit links. The single `CREATE OR REPLACE FUNCTION` in 360 is atomic. Success changes live reads immediately. Check both branches and denial before merge.                                            | A statement error leaves 302 intact. Verify it before retry. To undo a successful replacement, use reviewed `specs/003-performance-first-fixes/360_invoice_month_summary.down.sql` containing only the prior function. Reload and compare definition, grants and monthly results. Expect the old latency to return.                                                                                                                                                                                                 |
| B   | Verify the Renter argument and `full.total` behavior of the installed summary. Smoke-test both locales, permissions, 101+ rows, reversed payments and retries.                                                                                                                                                                  | Revert only B's application changes. Verify existing tabs and permissions. Warn Staff that the page cap and inaccurate total return. No SQL rollback.                                                                                                                                                                                                                                                                                                                                                               |
| C   | Verify links, forced RLS, privileges, table row counts, free disk and absent object names. Schedule an approved low-write window. Ordinary index builds block writes on each table from lock acquisition until 361's explicit commit. Duration is unknown. Check index validity, RPC access and filtered counts before release. | On a mid-file error psql exits and disconnect rolls back 361's open transaction. Verify the pre-361 catalog, correct the cause and retry the entire reviewed file under approval. After a successful commit, first deploy and verify the UI revert and drain RPC clients. Only then apply reviewed `specs/003-performance-first-fixes/361_unit_history.down.sql` to drop C's function and indexes without cascade. Reload and verify prior objects, rows and old UI. Removal can block writes. The old cap returns. |

## Out of scope

On 2026-12-23 the owner approved server-side pagination of large lists in
50-row pages as separate later work. This spec covers only the detail views
and invoice summary described above.

No gateway settings, authorization cache, worker cadence, Realtime, new
telemetry, other list caps, billing writes, new allocation rules, global index
campaign or production benchmark. Revisit those through separate decisions.
