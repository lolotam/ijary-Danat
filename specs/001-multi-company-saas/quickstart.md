# Quickstart: Validating the Multi-Company Conversion

How to prove each phase works. This is a run-and-check guide; implementation detail belongs in `tasks.md`. References: [spec.md](./spec.md), [data-model.md](./data-model.md), [contracts/](./contracts/).

Commands marked *(new)* do not exist yet; they are added by the phase that needs them.

## Prerequisites

- Bun, Docker Desktop, and the repository's existing setup (`bun install`).
- A local Postgres for SQL tests, provisioned by the existing script.
- Redis for the worker *(new)*: a `redis` service added to `docker-compose.yml`.
- Local hosts that resolve without editing the hosts file: `acme.localhost`, `beta.localhost`, `admin.localhost` (browsers resolve `*.localhost` to the loopback address).
- Sandbox credentials for MyFatoorah. Tap and UPayments sandboxes when the owner provides them.

## Gates run on every change

```bash
bun run lint
```

```bash
bun run typecheck
```

```bash
bun run test
```

```bash
bun run test:sql
```

`bun run lint` must fail on any import of `client.server.ts` outside the allow-list ([contracts/company-context.md](./contracts/company-context.md) section 3).

## Phase 1a — Isolation

**Build a clean database with all migrations**

```bash
bun run test:db
```

Expected: completes with no `ERROR` line.

**Run the isolation suite** *(new)*

```bash
bun run test:sql src/db/isolation
```

Expected, all passing:

| Test | Proves |
|---|---|
| Structure: every `public` table off the allow-list has `company_id`, forced RLS and a policy naming `current_company_id` | FR-001, FR-003 |
| Structure: every `security definer` function names `current_company_id` or is allow-listed | FR-003, FR-004 |
| Structure: no `from companies … limit 1` in SQL or source | "oldest company" removed |
| Behaviour, per table: as a user of A, select, update and delete of B's rows affect 0 rows; insert with B's `company_id` is rejected | FR-002 |
| Behaviour: inserting a child row of A that references a parent of B fails | FR-005 |
| Behaviour: the same username, invoice code and template code can exist in A and B | FR-006 |
| Behaviour: first invoice of A and of B both get number 1 of their own sequence | FR-007 |
| Behaviour: `company_service` token for A reads none of B; a token with no `company_id` reads nothing | FR-004 |
| Behaviour: storage object under `companies/<B>/…` cannot be read or written by A | FR-009 |
| Behaviour: with A suspended, A's user reads 0 rows from every table | FR-045 |

Pass condition for SC-001: 100% of these pass. No second company is created in any shared environment before that.

> **SC-001 verification (2026-11-26, branch `001-multi-company-saas`)**: PASS, re-run after the T052f–T052m fixes — `bash scripts/test-db.sh --fresh` applied all 299 migrations with zero errors; `bun run test:sql` passed 110/110 files (874/874 tests, including the isolation/RLS files, the review-fix guards in `platformGuards.sqltest.ts`, and the anon storage listing check in `storagePaths.sqltest.ts`); `bun run test` passed 442/442 files (4033 passed, 6 skipped, including `noOldestCompany.structure.test.ts`); `bun run typecheck` passed with 0 errors; `eslint` against `eslint.platform-allowlist.js` (`src/platform/**`, `src/company/hostCompany.server.ts`, `src/worker/relay.ts`, `src/worker/scheduler.ts`) passed with 0 `client.server` violations and 0 lint errors across `src/` and `server/`.

## Phase 1b — Background worker

**Start the pieces**

```bash
docker compose up -d redis
```

```bash
bun run dev
```

```bash
bun run worker
```
*(new)*

**Check 1 — deferred send (SC-003)**: In the panel at `acme.localhost`, send an invoice by email and WhatsApp with the provider stub set to a 10-second delay. Expected: the screen confirms in under 2 seconds; the notification log shows `queued`, then `sent`.

**Check 2 — worker down**: Stop the worker, send another invoice. Expected: the screen still confirms; a `job_requests` row is `pending`. Start the worker. Expected: the row becomes `succeeded` and the message is sent once.

**Check 3 — money outbox (SC-005)** *(new)*

```bash
bun run test:sql src/db/outbox
```

Expected: a payment that commits has exactly one `payment.succeeded` job; a payment in a rolled-back transaction has none; running the handler twice sends one message.

**Check 4 — fairness (SC-006)**: Start a 10,000-row import for `acme`; trigger a notification for `beta`. Expected: `beta`'s message is sent within 1 minute.

**Check 5 — notice (SC-004)**: Generate a year of invoices. Expected: immediate confirmation; later an in-panel notice with created, skipped and failed counts.

### Phase 3 acceptance evidence — PR #51

**T077 passed on `4970e16` (2026-12-31 UTC)** after migration 365 in the disposable database. [Isolated acceptance](https://github.com/lolotam/ijary-Danat/actions/runs/52915292670/job/163825376827) passed on PR head `4970e16`; [SQL tests](https://github.com/lolotam/ijary-Danat/actions/runs/52915292670/job/163825378863) passed on GitHub’s temporary merge commit in the same workflow run.

- SC-003: 20 confirmations, p95 124.4 ms. Both channels were observed queued for the first sample. The local providers delayed responses by 10 seconds; 20 emails and 20 WhatsApp notifications reached sent. Recovery: one pending job succeeded after restart with one delivery (confirmation 129 ms).
- SC-004: 500 contracts, 6,000 invoices, none skipped or failed, confirmation in 319 ms.
- SC-005: the SQL suite verified 900 committed payments, 1,800 allocations and 900 unique events from 1,000 payment IDs, with 900 simulated provider acceptances after replay and retries.
- SC-006: one directly staged batch of 10,000 contracts (500 renters × 20) committed in one transaction. The import RPC took 37.23 seconds under the approved 45-second timeout for that request only. Unit synchronization ran once for the batch, covering 100 distinct units. The second company's notification was enqueued during the write transaction and delivered in 10.695 seconds with its timeout unchanged. This does not establish default-timeout performance, single-renter capacity, CSV upload capacity or production throughput.

**Earlier runs before migration 365**

[Isolated run on `ebdbd12`](https://github.com/lolotam/ijary-Danat/actions/runs/52416639591/job/162141794813), 2026-12-29 UTC, using disposable companies and local provider stubs:

- SC-003: 20 confirmations, p95 127.2 ms. Both channels were observed queued for the first sample; 20 emails and 20 WhatsApp notifications were sent with a 10-second provider delay. Worker recovery confirmed in 126 ms with one delivery after restart.
- SC-004: 500 contracts, 6,000 invoices, zero skipped or failed, confirmation in 318 ms.
- SC-005 is a separate [SQL suite check](https://github.com/lolotam/ijary-Danat/actions/runs/52416639591/job/162141795133). Of 1,000 payment IDs, 100 were rolled back permanently and 100 succeeded on retry. An independent connection read 900 payments, 1,800 allocations and 900 unique events after commit. Replaying those rows through the handlers with a simulated provider yielded 900 accepted messages, including retries after 100 initial refusals.
- SC-006 **failed with the default timeout**: PostgreSQL cancelled the import statement before commit. The approved fairness check uses a 45-second statement budget only for the first synthetic company's import RPC in isolated CI. It still requires one committed batch of 10,000 contracts, enqueueing the second company's notification during the write transaction, and delivery in under 60 seconds. The batch is staged directly; this does not prove a 10,000-row CSV upload, success with default settings or production capacity.
- [SC-006 on `9b72583`](https://github.com/lolotam/ijary-Danat/actions/runs/52424590372/job/162168788709) also timed out before commit with all 10,000 contracts assigned to one renter under the 45-second test configuration. The approved follow-up distributes the same batch across 500 synthetic renters (20 contracts each), with the same timeout, overlap and delivery requirements. It does not establish capacity for the single-renter case.
- T090/T104: two companies, one verified TOTP enrollment, forced password change and unknown-host rejection. SC-002: company creation 551 ms and first admin access 4,022 ms. SC-015: ten platform audit entries and one mirrored company audit entry.

## Phase 2 — Addresses, sign-in, super admin

1. Open `admin.localhost`, sign in as a super admin without a second factor. Expected: forced to enrol before anything else is shown.
2. Create company `acme` with a first admin. Expected: a temporary password shown once; total time under 5 minutes (SC-002).
3. Open `acme.localhost`. Expected: sign-in page with the company's name and logo. Sign in; expected: forced password change, then an empty working panel.
4. Create company `beta` with a user that has the same username as one in `acme`. Expected: accepted.
5. Use the `acme` account at `beta.localhost`. Expected: the same message as a wrong password.
6. Open `nothing.localhost`. Expected: "not found" page.
7. Switch the electricity section off for `acme`. Expected within 1 minute: gone from navigation; its direct link and its data requests are refused; still present for `beta` (SC-007).
8. Set `acme`'s unit limit to its current count; try to add a unit and to import units. Expected: both refused with the limit named. Raise the limit; expected: both succeed (SC-009).
9. Record a subscription for `acme` renewing in 14 days and run the `subscription.remind` job. Expected: a warning in the super admin panel and a banner for `acme`'s admin (SC-010).
10. Suspend `acme`. Expected within 1 minute: staff and renters see the suspended page (SC-008). Reactivate; expected: access returns, data intact.
11. Confirm each of steps 2, 7, 8, 9 and 10 has an entry in the platform audit log with no secret values (SC-015).

> **Phase 2 local check (2026-11-28, branch `001-multi-company-saas`, local stack only)**: steps 7 to 11 PASS (SC-007, SC-008, SC-009, SC-010, SC-015). Step 7 first failed: the switched-off section left navigation and its route, but its data requests still answered. Fixed by `db/migrations/339_module_gate_policies.sql` and `db/migrations/340_module_gate_core_sections.sql`, then re-run. This is not the staging run of T202.

## Phase 3 — Payment gateways

Run once per gateway, in the gateway's sandbox.

1. As `acme`'s admin, save sandbox credentials. Expected: secrets show only their last characters afterwards.
2. Try to activate before testing. Expected: refused (`TEST_REQUIRED`). Test the connection, then activate.
3. As a renter of `acme`, pay an invoice. Record the outcome through each path in turn — webhook only, return page only, reconciliation only — by disabling the other two. Expected: the payment is recorded once each time.
4. Repeat for a failed, a cancelled, an expired and a duplicated payment. Expected: each recorded correctly, never twice (SC-012).
5. Send a webhook with a wrong signature. Expected: stored with `signature_valid = false`; nothing else changes.
6. Start a payment, switch `acme`'s active gateway, then complete the payment. Expected: it settles on the gateway it started on.
7. Open `beta`'s portal with no gateway. Expected: no online payment option.
8. Suspend `acme` after a renter opened a payment page, then pay. Expected: recorded. Try to create a new payment link. Expected: refused.

Pass condition for SC-011: an admin unfamiliar with the screen completes steps 1 to 3 in under 10 minutes.

## Phase 4 — WhatsApp and email

1. Connect a number to `acme` by QR. Expected: connected in under 3 minutes (SC-013).
2. Connect a different number to `beta`. Send from each; reply to each. Expected: each reply appears only in the owning company's inbox.
3. Try to connect `acme`'s number to `beta`. Expected: refused.
4. Disconnect `acme`'s phone. Expected: `acme`'s admin is alerted; `beta` is unaffected.
5. Complete the official sign-up (coexistence) for a test business. Expected: connected with no secret typed; a notification needing an approved template with none linked is refused with a clear reason.
6. Set `acme`'s monthly WhatsApp limit to its current count and trigger a notification on both channels. Expected: WhatsApp `skipped` with `limit_reached`; email sent.
7. With no email sender configured for `beta`, trigger a notification. Expected: received from the platform sender, showing `beta`'s name and reply address (SC-014).

## Phase 5 — Support access and overview

1. Start a support session without a reason. Expected: refused.
2. Start one with a reason. Expected: `acme`'s panel opens with a red banner on every page.
3. Change a record. Expected: both audit logs name the super admin.
4. Try to change a user's password and to view a gateway secret. Expected: both refused.
5. End the session, or wait 60 minutes. Expected: the next request is refused.
6. Open the overview with `acme` healthy and `beta` having a dropped WhatsApp connection and a failed job. Expected: totals shown; `beta` flagged with both items.

> **Phase 5 local check (2026-11-28, branch `001-multi-company-saas`, local stack only)**: steps 1 to 6 PASS. Step 2 first failed: the support link showed "no token" because the page's effect ran twice and the second run found the fragment already cleared; fixed in `src/routes/support-session.tsx`. Step 3 first failed: the change reached the company's audit log only; fixed by `db/migrations/341_support_session_platform_audit.sql`. Step 4 refused both with `SUPPORT_SESSION_FORBIDDEN`; no screen or server function returns a gateway secret. Step 5 was checked by ending the session: the next read returned no rows, the next write was refused with `COMPANY_REQUIRED`, and the browser returned to sign-in. The 60-minute expiry was not waited out; the code allowed 15 minutes until T206 restored 60. This is not the staging run of T202.

## Last phase — Custom domain and landing pages

1. Attach a test domain to `acme`. Expected after the ownership check: `acme` opens on it with a valid certificate; `acme.ijary.app` still works.
2. Switch the landing page section on for `acme`. Expected: visitors see `acme`'s landing content only; `beta`'s address still goes to sign-in.

## Danat safety check (SC-016)

Before any deployment step, confirm the target is the IJARY stack on the Contabo server and not Danat's. No command in this feature runs against `ssh-danatfuture-mcp` or the `danatfuture-*` containers.

> **SC-016 check (T203, 2026-11-27, branch `001-multi-company-saas`)**: PASS so far. Every line this branch adds outside `specs/` and `CLAUDE.md` (`git diff $(git merge-base main 001-multi-company-saas) 001-multi-company-saas`) contains no `danatfuture` or `ssh-danatfuture` reference. The only references in the repository are the legacy Danat runbooks and handovers under `docs/` and the Danat row in `README.md`, all written before this feature and untouched by it. The deploy files this branch adds or changes (`Dockerfile` worker stage, `deploy/ijary/*`) target the IJARY stack only. No migration, script or deployment from this feature has been run against Danat's server or database. Nothing has been deployed yet, so this check runs again before the first staging deployment (T202).
