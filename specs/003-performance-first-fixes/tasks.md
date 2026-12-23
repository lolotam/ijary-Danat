# Tasks — Spec 003

Follow [spec.md](spec.md) and [plan.md](plan.md). All three PRs are Heavy.
A starts now. B follows A on updated `main`. C follows B on updated `main`.
Every task has a single owner. Proposed new paths below belong to future
implementation and test assignments. This document records no completed gates.

## Before each PR

- [ ] T001 [Manager] Read [the constitution](../../.specify/memory/constitution.md)
      and [delivery policy](../../docs/delivery-pipeline.md). Require each author
      and reviewer to read both at start and handoff. Include the constitution path,
      rules I–V, the plan's verbatim global constraints, role limits, story, tier,
      acceptance and exclusions in every brief.
- [ ] T002 [Manager] Confirm model access, effort, assigned roles and holds.
      Obtain one independent Heavy challenge of the applicable plan before
      implementation and resolve objections. The policy's challenger, Fable 5.2
      Medium, was unavailable, so the owner chose Neon High on 2026-12-23. Record
      gaps. Reuse the challenge where it covered unchanged scope. Keep the plan
      debate separate from joint PR reviews.
- [ ] T003 [Manager] Check `git branch --show-current`, `git status --short`,
      `git rev-parse HEAD` and the current PR base. For A and C check
      `ls db/migrations | sort -V | tail -1`, remote branches and open pull
      requests, then update paths if necessary. For A this check moved the
      migration from 358 to 360 on 2026-12-23, because #20 and #21 hold 358
      and 359. Assign Gemini Helium Medium the specification and acceptance
      cases in a separate session before GLM 5.3 Flash implements. Record
      expected failures or baseline equivalence. Only the test author edits
      tests, including fixes.

## PR A · US1 · P1 · FR-A1–A5, FR-X1–X2

- [ ] T101 [Manager] On `perf/003a-invoice-month-summary` from `main`, capture
      the first function and grants in `db/migrations/302_functions_summaries_portfolio.sql`.
      Record the SC-A baseline and planned comparison dataset. Keep
      `src/db/invoiceMonthSummary.sqltest.ts` unchanged.
- [ ] T102 [Test author] In new `src/db/invoiceMonthSummaryEdges.sqltest.ts`
      use real Postgres fixtures with `src/db/testDb.ts`. Assert all six columns
      for multiple same-property lines on several units of one property, invoices
      split over properties in every invoice state, real concession and
      extra-charge flags, unitless lines, rent summing to zero,
      no qualifying rent, multiple fractions per month, an empty year and NULL
      property parity. Cover all-zero rent and +100 and −100 qualifying lines
      for the same property on one invoice. Count the touch once with zero
      money. Distinguish that from no touch. Split by responsibility when a file
      grows: `src/db/invoiceMonthSummaryRounding.sqltest.ts` holds the rounding,
      empty-year and no-property parity cases, and
      `src/db/invoiceMonthSummaryTestHelpers.ts` holds the shared fixtures.
      In `src/db/invoiceMonthSummaryShape.sqltest.ts` inspect `pg_proc.prosrc` for the exact
      `public.get_invoice_month_summary(integer, uuid)` signature. Ignore comments
      and whitespace differences. Check the NULL branch returns before rent work
      and reject per-invoice correlated subqueries over rent while allowing the
      grouped totals query. Keep the rules independent of CTE names, share them
      between `src/db/invoiceMonthSummaryShape.ts`, its mutation checks in
      `src/db/invoiceMonthSummaryShape.test.ts` and the SQL test, and avoid CI
      timing assertions.
- [ ] T103 [Test author] In new `src/db/invoiceMonthSummaryAccess.sqltest.ts`
      test both branches as Staff from two Companies. Use the other property's
      UUID and assert twelve zero rows, then switch context and verify its own
      data. Assert missing Company, missing permission, disabled module, anonymous
      denial, preserved grants and successful authorized retry without writes.
      Exercise both branches via `actAsCompanyService` in `src/db/isolation/twoCompanies.ts`
      with a valid Company and with no claim. Check scoped results and
      `COMPANY_REQUIRED` respectively. Use `actAs` in `src/db/testDb.ts` for
      `service_role`. Expect execute privilege but `COMPANY_REQUIRED` on both
      calls because migration 342 resolves no Company for that role.
      Check signature including the `DEFAULT NULL` of the property argument,
      volatility, search path and definer mode.
- [ ] T104 [Implementer] Add `db/migrations/360_invoice_month_summary.sql`.
      Replace only the named function, preserving the opening checks and interface.
      Implement the early NULL return, year-scoped rent aggregation and joined
      totals in [plan A](plan.md#a--preserve-the-month-summary-contract). Keep
      the corrected share expression and final monthly rounding. No browser,
      hand-maintained type, prior migration or allow-list change.
- [ ] T105 [Implementer] Supply `specs/003-performance-first-fixes/360_invoice_month_summary.down.sql`
      restoring just the prior function from 302. Include an Arabic function
      comment and recovery prerequisites. Keep it outside the forward sequence.
- [ ] T106 [Test author] On disposable Postgres run
      `bun run test:sql src/db/invoiceMonthSummary.sqltest.ts src/db/invoiceMonthSummaryEdges.sqltest.ts src/db/invoiceMonthSummaryRounding.sqltest.ts src/db/invoiceMonthSummaryAccess.sqltest.ts src/db/invoiceMonthSummaryShape.sqltest.ts`.
      Record behavioral equivalence before and after. Demonstrate the catalog
      regression check fails on 302 and passes on 360. Outer `EXPLAIN` alone
      cannot check the inner scans. Rehearse failed atomic replacement, confirm
      the original remains, then verify forward, down, definition/ACL parity and
      a clean forward run. Use small rollback fixtures.
- [ ] T107 [Manager] Compare the 12 × 6 results, capture inner
      `EXPLAIN (ANALYZE, BUFFERS)` for both branches and time actual calls under
      equivalent local conditions. Check no per-invoice rent scans or NULL-path
      materialization. Verify the invoices filter and clear action through
      `src/routes/admin.invoices.tsx` and `src/hooks/useInvoices.ts`. Record any
      unmeasured conditions. Complete T401–T407 for A before B.

## PR B · US2 · P2 · FR-B1–B3, FR-X1–X3

- [ ] T201 [Manager] Start `fix/003b-renter-payments` from updated `main` after A.
      Repeat T001–T003. Confirm the installed contract expected from migration 302
      and the two rendering paths in `src/components/admin/tenant-detail/TenantContractTabs.tsx`.
- [ ] T202 [Test author] In new `src/routes/adminRenterPayments.test.tsx`
      exercise the Renter page with deliberately different `full.total`, net,
      partial, insurance, refunds and page sums. Assert both labels, KWD display,
      a linked confirmed row, normal reversal, pending rows, authorized zero,
      loading, failures and retries. Cover access denial with cached data, no
      payment calls, missing Renter access, foreign IDs and late responses.
      Fail role and permission lookups separately, including a failed refresh.
      Assert retry before denial, no false zero or cached money, and restored
      access after success. Exercise the summary's retry independently.
      Use `src/db/moduleSummaries.sqltest.ts` as existing SQL coverage.
- [ ] T203 [Test author] In new `src/components/admin/tenant-detail/RenterPaymentsPanel.test.tsx`
      traverse 0, 100, 101 and 160 rows with ties, unallocated and reversed records.
      Check count, numbering through 101, Renter switch, failed second page,
      no “2 / 1”, retry, count shrink and unchanged card value. Cover no-contract
      and multi-contract views. Select contract two, then All payments, page and
      rerender. Verify the tab stays open, logo stays on contract two, contract
      allocations remain intact and switching Renters selects their first contract.
- [ ] T204 [Implementer] In `src/routes/admin.tenants.$id.index.tsx` use
      `src/hooks/usePaymentsSummary.ts` with the Renter ID and payment permission.
      Replace the local sum with successful `data.full.total`. Separate loading,
      failed and permission-denied states. Preserve outstanding invoice logic.
      Expose retry for failed role or permission queries in `src/hooks/usePermissions.ts`.
      Handle permission errors before route denial. Gate payment reads and allow
      the denial fallback only after error-free permission resolution. Give the
      summary a separate retry action. Add optional `TableState.onRetry` to
      `src/components/admin/Phase2Ui.tsx` and `common.retry` to
      `src/i18n/locales/ar/admin.ts` and `src/i18n/locales/en/admin.ts`.
      Update `tenants.paidTotal` and add `tenants.allPayments` in `src/i18n/locales/ar/users.ts` and
      `src/i18n/locales/en/users.ts`.
- [ ] T205 [Implementer] Extract the shared payments table into
      `src/components/admin/tenant-detail/RenterPaymentsPanel.tsx`. Use the existing
      `src/hooks/usePayments.ts` page/count API and `Pager` in
      `src/components/admin/Phase2Ui.tsx`. Wire it into `TenantWideTabs.tsx`
      and `TenantContractTabs.tsx` in the same detail directory. Label both tabs
      with `tenants.allPayments`. Own active-tab state in `TenantContractTabs`,
      resetting to the first visible contract on Renter change. Forward only
      contract IDs to `onSelectedContractIdChange` so payments retain the last
      contract's logo. Keep `ContractTabPanel.tsx` scoped to its contract.
      Remove unused props. Reset paging on Renter change, offset row numbers by
      previous pages and wire retry and valid counts per [shared paging rules](plan.md#b-and-c--failure-handling-and-paging).
      Avoid unauthorized fetches. No SQL.
- [ ] T206 [Test author] Run
      `bun run test src/routes/adminRenterPayments.test.tsx src/components/admin/tenant-detail/RenterPaymentsPanel.test.tsx`.
      Record the pre-fix shortfall and successful result. Verify isolation and
      reversal semantics with the existing summary on disposable data.
- [ ] T207 [Manager] Verify SC-B using the unreversed subset, both languages
      and retry behavior. Rehearse returning to A's UI on the same schema and
      document the old total limitation. Complete T401–T407 for B before C.

## PR C · US3 · P3 · FR-C1–C4, FR-X1–X3

- [ ] T301 [Manager] Start `perf/003c-unit-history` from updated `main` after B.
      Repeat T001–T003. Confirm migration 361 is free, both proposed index names
      are unused and the prior Company constraints and RLS policies remain intact.
- [ ] T302 [Test author] In new `src/db/unitPayments.sqltest.ts` exercise
      direct, unallocated, unrelated, allocated-only, reversed, multi-line,
      multi-invoice and overlapping links. Assert distinct IDs, full amounts,
      NULL and foreign units, two Companies, missing context, module restrictions,
      caller-visible joins and anonymous denial. Check grants, invoker mode,
      stability, search path and both partial index definitions.
- [ ] T303 [Test author] In new `src/hooks/unitHistory.test.ts` verify
      embedded filters, removal of filter-only fields, complete relations, exact
      counts, order and ranges, cache separation, no fallback on errors, direct
      `unitId` compatibility and property intersection. Include a consolidated
      invoice with a NULL header unit and repeated lines. Preserve
      `src/hooks/useInvoices.test.ts`. Transfer consolidated matches, deduplication,
      empty or missing unit and error coverage to T302 and this hook suite.
      Remove `src/hooks/usePayments.test.ts` with the obsolete helper in T307
      once replacement coverage is in place. Its sole suite tests that helper.
- [ ] T304 [Test author] In new `src/routes/adminUnitHistory.test.tsx` cover
      over 200 newer unrelated rows and over 200 matches per list with tied times.
      Traverse all pages and compare distinct IDs. Verify Current and Archived,
      expired and terminated rows, active contract outside the visible page,
      Renter name, no active contract, independent paging, unit switch, different
      read permissions, stale results, permission errors, failed pages, count
      shrink and retry. Verify Renter-name and period sorts reorder only the
      current page without refetching, skipping or duplicating rows.
- [ ] T305 [Implementer] Add `db/migrations/361_unit_history.sql` with the two
      named partial indexes, `public.unit_payments(p_unit_id uuid)`, the two-path
      UNION and explicit grants per [plan C](plan.md#c--filter-before-ordering-counting-and-paging).
      Enclose both ordinary index builds, function and privileges in one explicit
      `BEGIN`/`COMMIT` inside 361. Document rollback on pre-commit failure,
      catalog verification and whole-file retry after resolving the cause.
      Keep `src/db/isolation/definerFunctions.sqltest.ts` and all policies unchanged.
      Add `specs/003-performance-first-fixes/361_unit_history.down.sql` for only
      the new objects, with its own transaction, prerequisites and no cascade.
- [ ] T306 [Implementer] Hand-add the function argument and payment array
      return entry to `src/integrations/supabase/database.types.ts`. Compare to
      `bun run gen:types` output on a capable host. Discard the reference file.
      Add the scoped RPC hook in `src/hooks/useUnitPayments.ts` with exact count,
      fixed `created_at DESC, id DESC` order before range, financial refresh and
      cache identity under payments.
- [ ] T307 [Implementer] Add the line filter to `src/hooks/useInvoices.ts`.
      Extend `src/hooks/contractHelpers.ts` and `src/hooks/contractListing.ts`
      for contract unit membership. Preserve existing callers, archive semantics,
      full relation loaders and filter-aware query identities. Keep fixed server
      ordering before range on the unit page, newest first then invoice code
      descending or contract ID ascending. Add no header sort parameters.
      Coordinate with T308 to remove `useUnitInvoiceIds` from `src/hooks/useInvoices.ts`
      and both `fetchUnitPaymentIds` and `useUnitPaymentIds` from
      `src/hooks/usePayments.ts`, including unused imports. Test removal belongs to T303.
- [ ] T308 [Implementer] In `src/routes/admin.units.$id.tsx` replace global
      lists with independent 50-row queries. Drop the route's ID hook imports
      and calls as part of T307's three-helper removal. Split `UnitContractsTab.tsx`,
      `UnitInvoicesTab.tsx` and `UnitPaymentsTab.tsx` into
      `src/components/admin/unit-detail/`, each below 500 lines. Use page-local
      `useTableSort` after server paging. Reuse `archive.view.current` and
      `archive.view.archived`. Resolve the active card separately. Apply permission
      gates, card retry, `TableState` retry and the shared valid-count rules for
      `Pager`. Confirm no references to the retired helpers remain in `src/`.
- [ ] T309 [Test author] Run
      `bun run test src/hooks/unitHistory.test.ts src/routes/adminUnitHistory.test.tsx`
      and `bun run test:sql src/db/unitPayments.sqltest.ts src/db/isolation/definerFunctions.sqltest.ts`.
      On disposable PostgREST verify filtered parent counts, RPC count, order,
      ties and range boundaries. On a disposable database force a mid-file error
      before commit and verify no partial indexes, RPC or grants survive. Verify
      a complete retry. Rehearse deploying the UI revert before removing the
      function, then verify prior objects and row counts and a clean forward run.
- [ ] T310 [Manager] Compare SC-C with Staff RLS on equivalent fixtures.
      Record the combined RPC and exact count separately from its branches.
      Check both table row counts and disk space before the approved low-write
      window. Verify both index plans, write impact, rollback order and old-client
      compatibility. Complete T401–T407 for C.

## Mandatory completion sequence for each PR

- [ ] T401 [Implementer] Apply `clean-code-guard` and `docs-guard` on changed
      production code, SQL and comments. After code changes run `graphify update .`
      where available and report any gap. Keep unrelated graph output out of the PR.
- [ ] T402 [Test author] Apply `test-guard` to all test changes and reviews,
      `docs-guard` to function documentation, and rerun the targeted cases.
      Supply independent failure, retry, isolation, integration and rollback evidence.
- [ ] T403 [Manager] Verify applicable guards, document links, scope and
      `git diff --check`. Run `bun run lint`, `bun run typecheck`, `bun run test`.
      For A and C require `bun run test:db --fresh` and `bun run test:sql` on
      clean disposable Postgres. Record Docker gaps here and require the clean
      CI run. Focused tests never replace these gates.
- [ ] T404 [Manager] Commit only the scoped changes and open the PR with
      actual results and omissions. Verify `.github/workflows/ci.yml` including
      SQL provisioning and `bun run build`. Collect Neon High and Codex Bot on
      the same head. Combine findings and route corrections by ownership. Repeat
      affected gates. Preserve the shared three-round limit and all holds.
- [ ] T405 [Manager] Resolve all blockers and link GitHub issues for accepted
      deferrals. Recheck [release prerequisites and recovery](plan.md#rollout-recovery-and-risks).
      Require explicit owner approval before server access and separately for
      production migration. For A/C verify backup, schema, reviewed SHA-256
      checksums, pending file, approved application and PostgREST reload before
      release. For B verify the existing summary contract. Stop on any mismatch.
- [ ] T406 [Manager] Immediately before merge verify latest head, current
      base, mergeability, reviewed revision, tested merge revision, checks and
      holds. Obtain explicit owner release approval. Merge by merge commit only.
      Manual deployment requires separate approval.
- [ ] T407 [Manager] With authorized verification, check the deployed revision,
      Staff flow, isolation and relevant totals. Report in Arabic per
      `docs/delivery-pipeline.md` with PR, tested commit, checks, review count,
      issues, release status, remaining work and recommendation. Distinguish a
      merge from verified deployment. Re-read constitution and policy at handoff.
