# Plan 002 — implementation tasks

Spec: `specs/002-email-reset-company-admin/spec.md`.

## Branches

- `docs/002-spec` — this spec and plan (commit at the root of A and C).
- `feat/002a-email-options` — PR A, base `main`.
- `feat/002b-reset-code` — PR B, cut from A's tip, PR base `feat/002a-email-options`
  (retargeted to `main` after A merges).
- `feat/002c-company-manage` — PR C, base `main`.

Migration numbers: A = `344`; B = `345`, `348`, `349`, `350` (split in
review to keep each file under 600 lines: `345` tables and rate limits, `348`
verify and in-flight reservation, `349` platform tables and functions, `350`
link coordination and revoke); C = `346`, `347`. Numbers sort by their leading
integer, so B's later files still apply after C's; none depends on C's schema.

## Global constraints (quote verbatim in every brief)

1. Every new or changed function has a doc comment **above** it that leads with
   an Arabic description; English may follow for the why. Comments explain why,
   never restate the next line.
2. No new file over 500 lines. Split by responsibility.
3. Never call a company a "tenant". Company / renter / staff / super admin.
4. Server-only secrets (`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET`,
   `INTEGRATIONS_MASTER_KEY`, `RESEND_API_KEY`, `SMTP_PASS`,
   `PLATFORM_RESEND_WEBHOOK_SECRET`) never reach the browser; only `last4` may
   be returned. Never put a secret in a `VITE_` variable, a log, an audit row,
   or an API response.
5. Company server code uses `companyClient(companyId)`; `platformClient` /
   `supabaseAdmin` only from the ESLint allow-listed platform files. Do not add
   a file to that allow-list.
6. Every company-scoped table: `company_id`, forced RLS, policies to
   `authenticated, company_service` with hoisted
   `company_id = (select public.current_company_id())`. Platform-global tables
   go on the allow-lists in `src/db/isolation/tablesScoped.sqltest.ts`; new
   `security definer` functions either reference `current_company_id` or go on
   `DEFINER_ALLOWLIST` in `src/db/isolation/definerFunctions.sqltest.ts`.
7. Never write `from companies … limit 1` anywhere, even in SQL comments.
8. Migrations are new files `db/migrations/<n>_<snake>.sql`; never edit an
   existing migration. After a schema change, hand-copy the new entries into
   `src/integrations/supabase/database.types.ts` (do not overwrite it).
9. Bilingual UI strings go through `src/i18n/` (Arabic first, English too); RTL.
10. Do not deploy, do not touch any server, do not run anything against Danat
    production. Do not commit — the orchestrator commits.
11. Gates: `bun run lint`, `bun run typecheck`, `bun run test`, and when SQL
    changed `bun run test:db` then `bun run test:sql`.

---

## PR A

**A-T1 Route gating.** `src/company/routeGating.ts`: add `/auth` to the
company-only prefixes in `isRouteAllowedForHost` and update its doc comment.
`routeGating.test.ts`: `/auth` and `/auth/forgot-password` (and `/AUTH`,
`/%61uth`, `//auth`) refused on root and admin hosts, served on company host;
`/authx` unaffected; `/`, `/terms` still unguarded. Update
`contracts/company-context.md` host table and gating list. Acceptance: tests
green; no other gating behaviour changes.

**A-T2 Migration 344 (SQL lane).** `344_company_email_sending_option.sql`:
`companies.email_sending_option text not null default 'platform'` with check;
include it in the columns staff may update (check existing companies update
policy / `tg_companies_guard_platform_columns` keeps it writable by staff with
`settings.integrations` through `company_service`). SQL test: default value,
check rejects other values, company A cannot change company B's value.
Types updated.

**A-T3 Sender resolution.** `src/fns/emailSender.server.ts`: `planSender`
reads `email_sending_option`; `platform` → platform sender only when provider
is `resend` with `RESEND_API_KEY`, else `none` with reason
`platform_unavailable`; `resend`/`smtp` → that own row only, requiring
`secrets_version > 0`; remove the `config.secret_env` fallback from
`ownProvider` for company sends. Update `getEmailSenderStatus` to report
`{ option, mode, from, replyTo, configured, last4: { apiKey?, webhookSecret?,
password? }, webhookUrl? }`. Unit tests per option and per failure.

**A-T4 Save + test server fns.** New `src/fns/companyEmailSettings.ts`
(browser-safe createServerFn wrappers) + `companyEmailSettings.server.ts`
(logic): `saveCompanyEmailSettings` (zod input: option, and per option
`fromEmail`, `apiKey?`, `webhookSecret?`, `host`, `port`, `user`, `password?`)
and `sendCompanyTestEmail({ to })`. Permission `settings.integrations`,
`requireRequestCompany`, `companyClient`, `encryptSecret` + `company_secrets`
insert pattern from `src/gateways/connectionStore.server.ts`, audit rows,
DB-backed rate limit for the test (5/hour per company — count recent
`email_settings.test` audit rows). Unit tests.

**A-T5 Company UI.** Replace `EmailSenderStatusCard` in
`src/routes/admin.settings.notifications.tsx` with a new
`src/components/admin/CompanyEmailSettingsCard.tsx`: radio of the 3 options,
fields per option, last 4 shown as placeholders, webhook URL with copy button
for own Resend, disabled `platform` option when unavailable, test-email form.
Remove the resend/smtp email rows from the generic `ProviderConfigCard`
editing so there is one place to configure email. i18n keys. Component test.

**A-T6 Platform email page.** `src/platform/platformEmail.ts` (logic:
`requirePlatformAdmin`, read env, last4, send test via `sendWithResend` /
`sendWithSmtp`, rate limit 5/hour/admin counted from `platform_audit_log`,
`writePlatformAudit('platform.email.test')`), wrappers in
`src/platform/platformEmailFns.ts` following `gatewaysFns.ts`,
route `src/routes/platform.email.tsx`, sidebar item in `PlatformSidebar.tsx`,
i18n. Tests: no secret in the returned object (only last4), audit written on
success and failure, non-admin refused.

**A-T7 Bounce routing tests.** Extend `src/fns/resendWebhook.test.ts` (split it
into a new file — it is over 600 lines) for: platform route attributes a
platform-option send to its company; company route with company secret;
company B's event never touches company A's row; permanent bounce →
`needs_review`, never `failed`.

---

## PR B

**B-T1 Migration 345 (SQL lane).** `345_password_reset_codes.sql` (split in
review into 345, 348, 349 and 350; see the migration numbers above):

- `public.password_reset_codes` (company-scoped): `id uuid pk`, `company_id
not null` FK companies, `user_id uuid null`, `audience text check in
('staff','renter')`, `identifier_hash text not null`, `channel text null
check in ('email','whatsapp')`, `destination_hint text null`, `code_hash
text null`, `attempts int not null default 0`, `sends int not null default
0`, `expires_at timestamptz null`, `last_sent_at timestamptz null`,
  `consumed_at`, `locked_at`, `client_ip text`, `created_at`. Forced RLS,
  `company_service` only (no `authenticated`/`anon` access); composite FK
  `(company_id, user_id)` → `profiles` when not null; indexes on
  `(company_id, user_id, created_at)` and `(company_id, client_ip,
created_at)`.
- `public.platform_password_reset_codes`: same minus `company_id`/`audience`,
  `user_id` FK `auth.users` on delete cascade, `service_role` only; added to
  the platform allow-lists.
- `public.consume_password_reset_code(p_id uuid, p_code_hash text, p_client_ip text default null)`
  and `public.consume_platform_password_reset_code(p_id uuid, p_code_hash text, p_client_ip text default null)`:
  atomic verify per spec B5 (`p_client_ip` defaults to `null`, so the
  two-argument call stays valid), returning `(status text, user_id uuid,
attempt_id uuid)` with status in `ok|invalid|locked|expired|consumed|held`
  (`held` on contention / active D7 hold; `attempt_id` is returned on `ok` and
  needed to request the write permit, `null` otherwise). Company version is
  `security invoker` (runs as `company_service`, RLS scopes it); platform
  version executes for `service_role` only.
- SQL tests: RLS isolation (company B cannot read/consume company A's row),
  5th wrong attempt locks, expiry, single use, platform table not readable by
  `authenticated`.

**B-T2 Core library.** `src/auth/passwordResetCode.server.ts`: code generation,
HKDF key + HMAC, masking (`maskEmail`, `maskPhone` in browser-safe
`src/auth/maskDestination.ts`), uniform channel hints (`identifierHints` for all
company-enabled channels per D4), rate-limit queries, destination discovery
(spec B3), direct senders (email via `resolveEmailSender` + provider adapter;
WhatsApp via the active provider honoring `consume_whatsapp_quota`, building the
message in memory and not inserting a notification row). Templates in
`src/lib/passwordResetCodeTemplates.ts`. Unit tests for every rule in B3–B5.

**B-T3 Company server fns.** `src/fns/passwordResetCode.ts` (wrappers) +
`.server.ts`: `startPasswordResetCode({ identifier, audience })`,
`sendPasswordResetCode({ requestId, channel })`,
`confirmPasswordResetCode({ requestId, code, newPassword })`. Confirm uses
`updateAuthUserById`, `signOutAuthUser`, `clearMustChangePassword`, then audit.
Client IP via `clientAddress(getRequest())`. Tests incl. same-shape responses
for unknown accounts and cross-company request id → not found.

**B-T4 Platform server fns.** `src/platform/platformPasswordReset.ts` (+ fns
wrapper): same three steps, admin host only (`resolution.kind ===
'platform_admin'`, like `redeemPlatformMfaRecoveryCode`), email only, platform
sender, `supabaseAdmin.auth.admin.updateUserById` as in
`platformPassword.server.ts`, revoke sessions, never touch MFA factors,
platform audit. Tests incl. MFA factors untouched.

**B-T5 UI.** Shared `src/components/auth/ForgotPasswordFlow.tsx` (3 steps,
RTL, masked channel radio, code input, password + confirm); routes
`src/routes/auth_.forgot-password.tsx`, `src/routes/portal_.auth_.forgot-password.tsx`
(check the flat-route naming against `src/routes/README.md`), and
`src/routes/platform.forgot-password.tsx` (must be reachable without a session
like `platform.login.tsx`). Links "نسيت كلمة المرور؟" on `auth.tsx`,
`portal_.auth.tsx`, `platform.login.tsx`. i18n. Component tests.

---

## PR C

**C-T1 Migration 346 (SQL lane).** `346_company_archive_delete.sql`:
`archived_at`, `archived_by`, check; extend
`tg_companies_guard_platform_columns` to guard them; drop the FK
`platform_audit_log.company_id → companies`; create
`platform_delete_empty_company` per spec C3 (dynamic delete over company-scoped
tables, ordered/retried to satisfy FKs, deleting `auth.users` for the
company's profiles, reserving the slug); grants. Add it to `DEFINER_ALLOWLIST`.
SQL tests: empty suspended company deletes and leaves no row with its
`company_id` in any `public` table; active → `COMPANY_NOT_SUSPENDED`; one
contract / invoice / payment → `COMPANY_NOT_EMPTY`; wrong name →
`CONFIRM_NAME_MISMATCH`; another company untouched; platform audit rows for
the deleted company survive; only `service_role` can execute; it is the only
`public` function deleting from `companies`; slug reserved after delete;
existing no-DELETE-grant assertion still passes.

**C-T2 Server fns.** `src/platform/companies.ts`: remove `slug` from
`updateCompanySchema` (reject with `SLUG_IMMUTABLE`); list gets
`archived: boolean` filter (default false). New
`src/platform/companyLifecycle.ts`: `platformArchiveCompany({ companyId,
reason })`, `platformRestoreCompany({ companyId })`,
`platformDeleteEmptyCompany({ companyId, confirmName })` (begin-deletion RPC,
then public-bucket cleanup that aborts on failure, then the delete RPC, then
private-bucket cleanup best-effort; see spec C3) and
`platformCancelCompanyDeletion({ companyId })`. Wrappers in `platformFns.ts` (or a new
`companyLifecycleFns.ts` if `platformFns.ts` would pass 500 lines). Tests.

**C-T3 UI.** Detail page: slug read-only; "أرشفة" / "استعادة" controls; danger
zone "حذف الشركة نهائياً" enabled only when suspended and empty (server
returns `{ canDelete, blockers: { contracts, invoices, payments } }` from the
detail read), dialog requiring the exact name. List: archived filter. i18n.
Component tests.

**C-T4 Rule text.** Update `CLAUDE.md` structure rule 4 and
`contracts/company-context.md` per spec C4.

---

## Debate verdicts

One round, `codex` `gpt-6.2-astra` effort medium, relay `--read-only`
(sandbox enforced; tree verified unchanged against the baseline after the run).
Amendments D1–D16 in the spec are binding and override earlier sections.

| #   | Finding                                                    | Sev | Verdict | Reason                                                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------------------------------- | --- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Integration editors can intercept reset codes via own SMTP | P1  | partial | Owner decided codes go through the company option; mitigated by requiring `users.update` too (D1) instead of a platform-only sender.                                                                                                                                                                          |
| 2   | Evolution echo stores the code in the inbox                | P1  | accept  | D2: redact outbound template-marked echoes in webhook + history sync.                                                                                                                                                                                                                                         |
| 3   | Renter contact record is not proof of ownership            | P1  | accept  | D3: `profiles.email` / `profiles.phone` only.                                                                                                                                                                                                                                                                 |
| 4   | Decoy flow exposes existence (channel count, errors)       | P1  | accept  | D4: uniform ack + hints from typed identifier; amended 2026-11-29 (PR #9, CodeRabbit) to list all company-enabled channels for everyone ("نعرض كل الطرق للكل") and treat unavailable chosen channels identically to decoys.                                                                                   |
| 5   | Rate limits not atomic, decoys unlimited                   | P1  | accept  | D5: advisory-locked reserve function over an append-only event log. Test-email limits keep audit counting (low-value race, admin-only).                                                                                                                                                                       |
| 6   | Other recovery credentials survive a reset                 | P1  | accept  | D6.                                                                                                                                                                                                                                                                                                           |
| 7   | Code consumed though reset failed                          | P1  | partial | D7: compensate on GoTrue failure; post-change cleanup failures logged, not retried (password already changed; sessions revoke best-effort).                                                                                                                                                                   |
| 8   | Subscription immutability trigger blocks delete            | P1  | accept  | D8: scoped GUC bypass for non-API roles, inventory of all BEFORE DELETE guards.                                                                                                                                                                                                                               |
| 9   | Sweep includes retained audit rows                         | P1  | accept  | D9: explicit purge list + classification structure test.                                                                                                                                                                                                                                                      |
| 10  | Identities lost / audit after commit                       | P1  | partial | D10: capture user ids first, audit inside the transaction. Durable storage-cleanup queue rejected: public files are removed before the delete (abort and keep the begin-deletion mark on failure); private files sit under an unreachable prefix and the slug is reserved, so they stay best-effort + logged. |
| 11  | 344 default reroutes existing own senders                  | P2  | accept  | D11 backfill.                                                                                                                                                                                                                                                                                                 |
| 12  | Partial rotation loses unchanged secret                    | P2  | accept  | D12 atomic save with copy-forward.                                                                                                                                                                                                                                                                            |
| 13  | Mailbox bypasses sender policy                             | P2  | accept  | D13.                                                                                                                                                                                                                                                                                                          |
| 14  | Switching drops delayed bounces                            | P2  | accept  | D14.                                                                                                                                                                                                                                                                                                          |
| 15  | Platform layout redirects anonymous forgot page            | P2  | accept  | D15.                                                                                                                                                                                                                                                                                                          |
| 16  | Guards missing from acceptance                             | P2  | accept  | D16.                                                                                                                                                                                                                                                                                                          |
