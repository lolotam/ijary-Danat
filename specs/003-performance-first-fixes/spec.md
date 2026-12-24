# Spec 003 — Property summaries, Renter payments and unit history

**Status** — Decided by the owner on 2026-12-23 for delivery as three Heavy
pull requests in order **A → B → C**. Start A on `perf/003a-invoice-month-summary`.
The decision covers scope and sequence. Each release still requires approval.

Staff use these three views to answer different questions. A property receives a
share of an invoice. A Renter's paid total counts qualifying payments. A unit's
history shows whole records linked to that unit. None of these reads changes
balances, allocations, audit records or notifications.

## A · US1 · P1 — Review a property's twelve months

As Staff I can select a property on the invoices page and reconcile every month
without waiting for a scan of all rent lines for each invoice. This is first
because a single filter can leave the cards unavailable for minutes locally.

**Independent test** — Compare the old and replacement summaries on the same
Company and year, both with a property and with the filter cleared. Compare all
six columns for each month against independently calculated examples as well.

### Acceptance scenarios

1. Given one overdue invoice with rent of 100 and 200 in property X and 200 in
   Y, a total of 500, paid of 250 and balance of 250, selecting X shows one
   invoice, 300 total, 150 paid, 150 outstanding and one overdue. Y shows one,
   200, 100, 100 and one overdue. Clearing the filter counts the invoice once.
2. Given three invoices in one month, each with a header total of 1 KWD and
   one third of rent in X, selecting X shows 1.000 KWD. Rounding each share
   first would give 0.999. Check paid and balance independently too.
3. Given a year with no invoices, either filter returns January through December
   with five zeros per month. A property in another Company produces the same
   empty result. In that other Company's own context only its figures appear.
4. Given Staff without `invoices.read` or with invoices disabled, requesting
   either branch is denied. Restoring access and retrying gives the same figures
   as a fresh authorized request.
5. Given an active Company claim, `company_service` sees only its Company.
   Without the claim it receives `COMPANY_REQUIRED`. A `service_role` caller
   has execute permission but no resolved Company and receives the same error.
   Verify both branches.

### Requirements and edge cases

- **FR-A1** — Preserve the existing inputs, default, access checks and ordered
  result `month, count, total, paid, outstanding, overdue`. Always return 12
  rows on success. Scope invoices by Company and period year. Keep all existing
  invoice states. Only `state = 'overdue'` contributes to overdue.
- **FR-A2** — A qualifying line belongs to the Company, links to a unit of that
  Company and is neither an extra charge nor a concession. Use real flagged
  items and a line without a unit in tests. These lines neither establish
  membership nor enter either rent sum. Their effects on stored invoice
  totals remain intact.
- **FR-A3** — Count an invoice once per touched property even with several
  matching lines or units, including zero-value rent. Its share is that
  property's qualifying rent divided by all qualifying rent on the invoice.
  A zero denominator gives zero money while preserving touches and overdue,
  both for all-zero lines and for +100 and −100 on one invoice.
  An invoice without qualifying rent touches no property.
- **FR-A4** — Multiply the stored total, paid and balance separately by the
  unrounded share. Sum each per month, default empty sums to zero and round
  once to three decimals. Never redistribute rounding differences.
- **FR-A5** — With a NULL property use each whole invoice, including those with
  zero rent or no rent lines. Return before any rent aggregation. With a
  property, aggregate qualifying rent for the year's invoices once.

## B · US2 · P2 — Reconcile a Renter's payments

As Staff I can see how much the Renter has paid across their history and inspect
every payment. Today a Renter with over 100 payments can appear to have paid only
part of the true amount. The second change corrects this financial figure.

**Independent test** — Give one Renter 160 payments, record the expected sum
from the underlying ledger and traverse both pages. Repeat with no visible
contracts and with several contracts, including an unallocated payment.

### Acceptance scenarios

1. Given 100 recent confirmed payments of 1 KWD and 60 older ones of 2 KWD,
   all unreversed, both pages show the same card total of 220.000 KWD. All
   160 distinct payments are reachable. Switching contract does not change it.
2. Given a 12 KWD row still marked confirmed with a reversal link, an
   unreversed confirmed 8 KWD payment, a pending payment and separate refunds,
   insurance and partial entries, the card shows 8.000 KWD. History displays
   the stored statuses. Today's status-only sum includes the linked confirmed
   row. Excluding it is an intentional correction. Also verify a normal
   reversal, where both rows already have reversed status.
3. Given slow, failed and retried reads, an authorized user sees loading, a
   visible error and then the correct amount. A successful empty result shows
   zero. A failed list does not replace a successful total, or vice versa.
4. Given Staff who can read the Renter but lack payment read access, the card
   remains visible with the existing zero fallback. Neither payment query runs
   and cached amounts, rows and counts stay hidden. Denial of Renter access
   keeps the page's existing unauthorized response.
5. Given a failed role or permission lookup, show a retryable error before
   deciding access. Do not show zero, cached figures or a denial while access
   is unknown. Retry the failed lookup before enabling payment reads.
6. Given the second contract is selected, opening All payments keeps that
   tab open and the second contract's logo visible. Switching to another
   Renter starts on their first contract, or the wide view if none are visible.

### Requirements and edge cases

- **FR-B1** — Use the Renter-scoped payments summary's `full.total` for all
  confirmed payments with `reversed_by_payment_id IS NULL`. Ignore `net`,
  refunds, insurance and partial buckets. Never sum a list page or restrict the
  card by contract. Preserve KWD formatting.
- **FR-B2** — Label the card through `src/i18n/` in both languages, Arabic first.
  Proposed wording is «إجمالي الدفعات المؤكدة غير المعكوسة» and “Total confirmed,
  unreversed payments”. Distinguish pending and failed reads from a genuine zero.
  Apply scenario 4's fallback only after a successful permission check.
- **FR-B3** — Page the Renter-wide payments list in groups of 100 with exact
  count, newest entry first and a unique tie-breaker. Keep all statuses and
  unapplied payments. Provide access with and without contracts. Preserve the
  separate contract tabs and their allocated amounts. Number rows across
  pages, beginning page 2 at 101 even after sorting. Cover 0, 100 and 101
  rows, tied timestamps, a short last page and switching Renters from page 2.

## C · US3 · P3 — Find a unit's full history

As Staff I can find a unit's contracts, invoices and payments even when other
units account for the Company's latest 200 records. This third change spans
three lists, two indexes and a new read function.

**Independent test** — Seed over 200 newer unrelated records in each list and
enough older matching rows to cross page boundaries. Traverse all pages and
compare distinct IDs, amounts and counts with the seeded sets under Staff access.

### Acceptance scenarios

1. Given a consolidated invoice with a NULL header unit and multiple lines for
   U and V, each unit lists the whole invoice once. A payment linked directly
   to U and allocated to that invoice appears once on U and once on V at its
   full amount. Additional matching allocations do not increase either count.
2. Given an unallocated advance naming U, an unrelated advance without a unit
   and a reversed payment still linked to U, only the first and third appear.
   A payment linked solely through an invoice appears wherever its visible
   lines match. A list entry is not a per-unit monetary allocation.
3. Given matching current, archived, expired and terminated contracts, Current
   excludes the latter three. They remain reachable in Archived. Moving to a
   different page or archive view leaves the active contract and Renter intact,
   even if the active contract is outside the displayed page.
4. Given equal creation timestamps across a boundary, paging through a stable
   set neither skips nor repeats records. Switching units resets pages.
   A failed read is distinguishable from no matches and can be retried.
5. Given two Companies and Staff with different read permissions, each list,
   its count and the active card show only authorized data. Foreign unit IDs
   never return another Company's rows. A disabled module cannot be bypassed
   through a relationship or the new function.

### Requirements and edge cases

- **FR-C1** — Filter contracts by `contract_units.unit_id` and invoices by
  `invoice_items.unit_id` before counting or paging. Any linked line qualifies
  here, unlike A's rent weights. Keep one parent row per match. Add a distinct
  `lineUnitId` filter for the unit page. The invoice screen's existing `unitId`
  still filters `invoices.unit_id`, including alongside its property filter.
- **FR-C2** — Return the union of directly linked payments and those linked via
  `payment_allocations` and invoice items, once per payment, with full amounts
  and all statuses. Respect caller-visible rows on each path. Hiding invoice
  items cannot erase an independently visible direct match.
- **FR-C3** — Default to Current and offer Archived using the existing contract
  lifecycle rules. Resolve the first current active contract in the existing
  deterministic order independently of list state. Only a successful empty
  lookup means no active contract.
- **FR-C4** — Use independent 50-row pages with exact filtered counts and a
  fixed deterministic server order before each range. Header sorting applies
  only to the loaded page, including Renter name and invoice period. It must
  leave page membership, page number, counts and the active contract unchanged.
  Allow navigation to every authorized record. No Company-wide cutoff or
  materialized client list of matching IDs. Preserve the unit and per-list
  permission gates. A failed page must never fall back to unfiltered data.

## Shared requirements and assumptions

- **FR-X1** — Keep verified host context, Company isolation, forced RLS and
  existing module boundaries. No client-supplied Company override. Test foreign
  identifiers, missing context and cached data after a permission change.
- **FR-X2** — Retrying a read changes no financial or audit data. Keep page
  state and responses scoped to the current record. Test late responses and
  a successful retry after failure.
- **FR-X3** — In B and C offer retry for failed permission, card and list reads.
  A failed page 2 must never display “2 / 1”. Retry that page or return to a
  valid page. If a successful count shrinks, fetch the last valid page before
  displaying its rows. Clear prior counts on scope or access changes.
- The audience is Staff on Company hosts. Renter portal and Super admin views
  are unchanged. Pagination comparisons assume unchanged data during traversal.
  Concurrent writes can move offset boundaries. Refresh before reconciling.

## Clarifications — round 2, 2026-12-23

| Question                                   | Resolution                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Which fix ships first?                     | Both reviewers prioritized these three. The owner decided A, B, C separately in that order.                         |
| Can an index rescue the summary?           | Repeated scans of materialized rent dominate. Use v2 for the property branch and an explicit return for NULL.       |
| What if rent sums to zero?                 | Default the result of division to zero. Determine membership separately from the amount.                            |
| Which Renter amount is authoritative?      | The existing full confirmed, unreversed total. Page the history independently.                                      |
| Which unit relationships matter?           | Embed invoice items and contract units. Union payment paths under invoker rights. Keep paging on the server.        |
| Which indexes have evidence?               | Partial indexes on invoice items and payments. Contracts already measured in single-digit milliseconds.             |
| Does the gateway impose a proven deadline? | The reported 60-second default was never verified against a running gateway. It is a risk, not a release threshold. |

## Success criteria and evidence limits

The manager's `round2-evidence.md` §§1–5 (2026-12-23) records synthetic local
Postgres runs without network, Kong or PostgREST. The following are reference
outcomes for comparison on equivalent fixtures. Record actual reruns separately.
They establish neither production latency nor an automated timing threshold.

- **SC-A** — Match all 72 values for 2021. Reproduce removal of both repeated
  scans. For 2,614 invoices the original took 54.5–60.0 s and v2 took 61 ms.
  For 36,392 in 2026 the old run was cancelled around 714 s and v2 took 271 ms.
  The NULL path measured 13–70 ms warm, 176 ms cold. Verify no rent work there.
  The timed prototype lacked the corrected zero-denominator handling. Its data
  lacked split properties, zero sums, extra charges, concessions and unitless lines.
- **SC-B** — The sample's 160 rows yielded 56,575.055 KWD on page one versus
  114,460.506 KWD across confirmed rows. Verify the unreversed subset separately
  before using the latter as the card oracle. Reach all 160 rows.
- **SC-C** — Recover the sample's 60 invoices, 50 payments and 3 contracts
  across eligible views, previously zero visible in each. Local Staff medians
  for invoice page/count fell from 108–120 ms to 2.4–4.2 ms, direct payments
  from 109–123 ms to 0.7–1.3 ms and allocated payments from 110–128 ms to
  3.6 ms. Contracts took 5.5–7.8 ms without a new index. Measure the final
  combined RPC separately. The two payment branches were timed individually.
