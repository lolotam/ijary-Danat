# Spec 002 — Host gating, email sending options, code-based password reset, company management

Status: decided by the owner (2026-11-28). Delivered as three pull requests, in
this order: **A** (host gating + email options), **B** (forgot password with a
6-digit code, stacked on A), **C** (super admin edit / archive / delete company,
independent of A and B).

Terminology follows `CLAUDE.md`: company, renter, staff, super admin. Never call
a company a "tenant".

---

## PR A — host gating and email sending options

### A1. `/auth` is company-hosts only

Today `isRouteAllowedForHost` (`src/company/routeGating.ts`) leaves `/auth`
unguarded on every host. After this change:

| Host kind                            | `/auth`, `/auth/*` |
| ------------------------------------ | ------------------ |
| `company`                            | served             |
| `platform_root` (`ijary.app`)        | 404                |
| `platform_admin` (`admin.ijary.app`) | 404                |
| `unknown`                            | 404 (unchanged)    |

`/` and `/terms` stay unguarded. Matching uses the existing
`normalizePathname` + segment-boundary `isUnderPathPrefix`, so `/AUTH`,
`/%61uth` and `//auth` are refused on the same hosts, and `/authx` is not
affected. `routeGating.test.ts` and
`specs/001-multi-company-saas/contracts/company-context.md` (host table and
route-gating rules) are updated to match. `/reset-password` keeps its current
gating (not touched in PR A).

### A2. Platform email page (super admin, read-only)

IJARY's own sender stays configured from server env, already validated in
`src/lib/env.server.ts`: `PLATFORM_EMAIL_PROVIDER` (resend|smtp),
`PLATFORM_EMAIL_FROM`, `RESEND_API_KEY`, `PLATFORM_RESEND_WEBHOOK_SECRET`,
`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`.

New route `/platform/email` (sidebar item "البريد" / "Email"), admin host only
(already enforced by the `/platform` prefix gate), requires
`requirePlatformAdmin()` (aal2). It shows:

- provider: `resend`, `smtp`, or "not configured";
- from address;
- for Resend: last 4 of `RESEND_API_KEY`; for SMTP: host, port, user, last 4 of
  `SMTP_PASS`;
- webhook configured: yes/no (`PLATFORM_RESEND_WEBHOOK_SECRET` set), plus the
  webhook URL path to register in Resend
  (`/api/public/webhooks/resend-platform`);
- a **Send test email** form: one recipient address, sent through the platform
  sender only, synchronously; result shown (sent / error message without
  secrets). Every attempt writes `writePlatformAudit` action
  `platform.email.test` with `after: { to, provider, ok, error? }`. Rate limited
  to 5 per hour per admin.

No secret value, and nothing beyond last 4, is ever returned to the browser.

### A3. Company email option (exactly one of three)

New column `companies.email_sending_option text not null default 'platform'`,
check `in ('platform','resend','smtp')`.

The company's email card (in `/admin/settings/notifications`, replacing the
read-only `EmailSenderStatusCard` behaviour with an editable card; gated by
permission `settings.integrations`) lets staff with that permission pick:

| Option                       | Meaning                                                                                                                 | Credentials                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `platform` — "بريد إيجاري"   | Sent through the platform **Resend** sender, from `"<Company name>" <PLATFORM_EMAIL_FROM>`, reply-to `companies.email`. | none                                                                                      |
| `resend` — "حساب Resend خاص" | Company's own Resend account.                                                                                           | API key, webhook secret, from address — encrypted in `company_secrets`, only last 4 shown |
| `smtp` — "SMTP خاص"          | Company's own SMTP server.                                                                                              | host, port, user, password (encrypted), from address                                      |

Rules:

1. IJARY's SMTP is **never** offered to a company. Option `platform` resolves
   only when `PLATFORM_EMAIL_PROVIDER = resend` and `RESEND_API_KEY` is set;
   otherwise the option is shown disabled ("غير متاح حالياً") and a company that
   has it selected resolves to sender mode `none` (no email sent, the
   notification is skipped with a clear reason, as today).
2. A company's own provider must hold its own encrypted secret
   (`provider_configs.secrets_version > 0`). The env-reference fallback
   (`config.secret_env` → `RESEND_API_KEY` / `SMTP_PASS`) is removed for
   company sends. A company row with `secrets_version = 0` is "not configured".
3. Saving is a server function (`saveCompanyEmailSettings`), not a browser
   update. It runs on `companyClient(requireRequestCompany().id)`, checks
   `settings.integrations`, writes `companies.email_sending_option`, upserts the
   chosen `provider_configs` row (enabled) and disables the other email
   provider row, writes secrets via `encryptSecret` into `company_secrets`
   (`owner_kind = 'email'`, `owner_id = provider_configs.id`, names `api_key`,
   `webhook_secret`, `password`) bumping `secrets_version`, and writes a company
   audit row `email_settings.update` with no secret values. Leaving a secret
   field blank keeps the stored one. Switching to `platform` keeps stored
   secrets but disables the own rows.
4. `resolveEmailSender` / `getEmailSenderStatus` read
   `email_sending_option` first: `platform` → platform Resend sender (or `none`
   per rule 1); `resend` / `smtp` → that own provider (or `none` if not
   configured). There is no silent fallback from an own option to the platform
   sender.
5. A **Send test email** button on the card sends to an address the user types,
   through the saved option, synchronously, rate limited (5/hour per company),
   audited `email_settings.test`.

### A4. Bounce routing

- Platform-option sends are attributed to the company through the existing
  `platform_email_notification_owner` RPC and arrive at
  `/api/public/webhooks/resend-platform`, verified with
  `PLATFORM_RESEND_WEBHOOK_SECRET`.
- Own-Resend sends arrive at `/api/public/webhooks/resend/<companyId>`,
  verified with that company's decrypted `webhook_secret`. The card shows the
  full URL to register in Resend.
- A permanently bounced row moves to `needs_review`, never `failed` (existing
  `applyDeliveryFailure`); tests cover both routes, including a company webhook
  event that must not match another company's notification.

---

## PR B — forgot password with a 6-digit code

### B1. Who and where

| Audience    | Page                                                                                 | Identifier                                      | Channels                    |
| ----------- | ------------------------------------------------------------------------------------ | ----------------------------------------------- | --------------------------- |
| Super admin | `admin.ijary.app/platform/login` → "نسيت كلمة المرور؟" → `/platform/forgot-password` | email                                           | email only, platform sender |
| Staff       | `<slug>.ijary.app/auth` → `/auth/forgot-password`                                    | username / phone / email, same rules as sign-in | email and/or WhatsApp       |
| Renter      | `<slug>.ijary.app/portal/auth` → `/portal/auth/forgot-password`                      | username / phone / email                        | email and/or WhatsApp       |

Company pages are company hosts only (A1 covers `/auth/*`; `/portal/*` already).

### B2. Flow (three steps)

1. **Identify** — user enters the identifier. Server resolves it strictly inside
   the host company (`companyClient(requireRequestCompany().id)`, reusing the
   sign-in resolution in `src/auth/loginIdentity.ts` / `findAccountEmail`
   rules; ambiguous match = no match), requiring an active profile of the right
   audience (staff page: staff account; renter page: `profiles.tenant_id` set).
   Super admin: active `platform_admins` row whose `auth.users.email` equals the
   input. The response is always `{ requestId, channels: [{ channel, masked }] }`,
   listing every channel the company has enabled (`enabledResetChannels`),
   whether the identifier matches an account or not.
2. **Choose channel** — the screen lists all channels the company has enabled
   with hints derived solely from the typed identifier (`w***@gmail.com`,
   `****1234`, or generic labels); the user picks one; server sends a code if
   the account exists and has a usable destination on that channel.
3. **Verify + new password** — user enters the 6-digit code and the new password
   (with confirmation, same strength rule as the existing password change). On
   success the password is updated, every session of that user is revoked, and
   the user is sent back to the sign-in page. No automatic sign-in.

### B3. Channel availability

- At step 1 (identify), a channel is listed whenever the **company** has it
  enabled (`enabledResetChannels`):
  - **Email**: the company email option resolves to a sender (PR A).
  - **WhatsApp**: the company `whatsapp` module is enabled, and the company has
    an enabled WhatsApp provider that can deliver free text now: Evolution with
    an active connected session, or Cloud API only when a
    `password-reset-code` template mapping exists.
- At step 2 (send), delivery happens only when the account also has a usable
  destination on the chosen channel:
  - **Email**: a real email (`profiles.email`; super admin: auth email).
    Synthetic `@auth.ijary.invalid` / `@users.local` addresses never count.
  - **WhatsApp**: a Kuwaiti E.164 phone (`profiles.phone` — never
    `tenants.email` / `whatsapp` / `mobile`, per D3).
- If the user picks a channel the account has no usable destination for,
  nothing is sent, and every observable outcome is identical to a decoy send.

### B4. Same response for unknown accounts

For an unknown, inactive, ambiguous or wrong-audience identifier the server
still creates a request row (with `user_id null`) and returns a `requestId`
plus the **exact same** channel list as a real account: every channel the
company has enabled (`enabledResetChannels`), with hints computed solely from
the typed identifier (`identifierHints`). When the identifier itself is an
email or a phone, the hint for that channel is the mask of the typed value;
otherwise it is `null` (generic label), which is identical to what a real
account shows. Sending to a decoy (or to a channel a real account lacks) does
nothing and returns the same `{ ok: true }` acknowledgement and timing floor;
verifying always fails with the generic "الرمز غير صحيح أو منتهي".

### B5. Code rules

- 6 digits from `crypto.randomInt`, valid 10 minutes.
- Stored only as `HMAC-SHA256(key, requestId || code)`; the key is derived with
  HKDF from `INTEGRATIONS_MASTER_KEY` (label `password-reset-code-v1`). The code
  never appears in plaintext in any table (including `notifications.body` /
  `payload`), log, audit row or API response.
- 5 wrong tries lock the request (`locked_at`); a locked or expired request
  needs a new request from step 1.
- Rate limits, persisted in Postgres (not in-memory): per account at most 3
  codes per 15 minutes and 10 per 24 hours; per client IP at most 10 requests
  per 15 minutes (counted across real and decoy requests). Over the limit the
  response is the generic "حاول مرة أخرى لاحقاً" with HTTP 429 semantics
  (`RESET_RATE_LIMITED`), identical for real and decoy.
- Verification is one atomic SQL statement (row locked): checks not consumed,
  not locked, not expired, increments `attempts`, sets `locked_at` on the 5th
  failure, sets `consumed_at` on success, and returns the user id.

### B6. Messages

- Email: branded Arabic RTL HTML template (`renderEmailDocument`), subject
  "رمز إعادة تعيين كلمة المرور", the code large and centred, validity, "if you
  didn't ask, ignore", company name/logo (platform: IJARY). English variant for
  `preferred_locale = en`.
- WhatsApp text: "رمز إعادة تعيين كلمة المرور في {اسم الشركة}: {code}. صالح لمدة
  10 دقائق. لا تشاركه مع أحد."
- Both are sent **directly and synchronously** through the company's resolved
  sender (email) or active WhatsApp provider (WhatsApp, respecting the WhatsApp
  quota), not through the notifications outbox, so the code is never persisted.
  A send failure returns the **same success shape** as a real send and a
  decoy (review of PR A: a distinct error would reveal that the account
  exists whenever the provider fails); the failure is logged and audited on
  the server only, without the code.
- Timing (review of PR A): a real send waits for the provider while a decoy
  does no delivery work, so response time alone could reveal that an account
  exists. Every request-a-code response (real, decoy, refused) is therefore
  padded to the same floor (`RESET_RESPONSE_FLOOR_MS`, 1500 ms, above the
  provider timeout's typical success time); a real send slower than the floor
  is logged. The residual signal (a provider slower than the floor) is
  accepted.

### B7. MFA is never bypassed

Reset changes the password only. TOTP factors, recovery codes and
`platform_admins` rows are untouched. After resetting, a super admin signs in
with the new password and still lands on `/platform/mfa` until aal2. Staff and
renters with MFA enrolled keep it.

### B8. Audit

- Company: `write_audit` actions `auth.password_reset.request` (real accounts
  only, with channel), `auth.password_reset.success`,
  `auth.password_reset.lockout`. Client IP recorded. No code, no identifier
  beyond what login audit already stores.
- Platform: `writePlatformAudit` actions `platform.password_reset.request`,
  `.success`, `.lockout`.

### B9. Isolation

Every lookup runs on `companyClient(host company)` so RLS forbids any match in
another company. The request row stores `company_id`; steps 2–3 load the row
by `(company_id = host company, id = requestId)`, so a request id from company X
is "not found" on company Y's host. Platform requests live in a separate
platform table reachable only through `service_role` from `src/platform/**`.

---

## PR C — super admin edit / archive / delete company

### C1. Edit

The company detail page edits everything except `slug`: names, contact details
(email, phone, WhatsApp, addresses), plan (existing `SubscriptionPanel`), limits
(existing `LimitsPanel`). `slug` is shown read-only with the note "رابط الشركة
لا يتغير". `platformUpdateCompany` drops `slug` from its schema and rejects an
input that carries one (`SLUG_IMMUTABLE`). The DB trigger
`tg_guard_company_slug` remains the backstop.

The form tracks which fields the admin edited. A refresh of the same company
keeps the edited fields and shows the stored value of the others; a save sends
only the edited fields (`platformUpdateCompany` patches only the fields a
request names), so it cannot write back a value another admin changed since
the page loaded. A save's answer is applied to the fields it sent only, and
only when no load was in flight at its start or started since and the draft
still belongs to the company it started for; otherwise the page reads the
company again, which supersedes every older load. Each save is numbered;
only the latest save on the current draft may show its error or the saved
notice or end the busy state, so an older save finishing late (after A, B,
A and a new save) changes neither; the saved notice also waits until no
field edited while the save was pending is left unsaved. A save with no
edited field sends no request and says there is nothing to save. If a refresh of a company whose form is
already on screen fails, the form and the edits stay and a retryable error
with a reload button is shown; only a company never loaded on the page gets
the full-page error. Until a reload succeeds, save, suspend or activate,
archive or restore, delete, retry and cancel the deletion are disabled,
since the row on screen may be out of date. A save refused with
`COMPANY_UPDATE_CONFLICT` marks the row it was built on the same way at
once, before its reload lands, even if the route has left that company
meanwhile; a late refusal never replaces the mark of a newer row on screen.
The mark names the row (company id and `updatedAt`): leaving
the company and coming back while its reload is pending keeps it, and only a
load that succeeds clears it; the save handler checks it too. A change of locale does not
reload the page or end a pending save.

Writes are ordered on the server too: a save carries `expectedUpdatedAt`,
the `updated_at` of the row the form was loaded from, and
`platformUpdateCompany` calls `platform_update_company` (migration 346,
service_role only), which locks the row and changes it only while
`updated_at` still equals that version (`set_updated_at` moves `updated_at`
on every update). When it does not, because another write landed first (an
older save of the same page included), it refuses with
`COMPANY_UPDATE_CONFLICT`, audits nothing, and the page reads the company
again. The edit and its `company.update` audit row are one transaction, so a
failed audit leaves the row and its version unchanged. A request with no
field still has its version checked and is not audited.

### C2. Archive (company with data)

New columns `companies.archived_at timestamptz`, `archived_by uuid` (FK
`auth.users`, on delete set null), check: `archived_at is null or status =
'suspended'`. Both added to the platform-only columns guarded by
`tg_companies_guard_platform_columns`.

- **Archive** = suspend (reason required) + `archived_at = now()`. Data kept.
- Default company list hides archived companies; a filter "المؤرشفة" shows them.
- **Restore** = clear `archived_at`/`archived_by` and set status `active`.
- Both audited: `company.archive`, `company.restore`.

### C3. Hard delete (empty company only)

Allowed only when **all** hold:

1. the company is suspended (archive or suspend first);
2. it has no money or renter-history records, as counted by
   `public.company_delete_blockers`: contracts, invoices (with non-draft
   electricity charges), concession invoice links, payments (with partial
   payments, deposits, insurance payments and refunds), payment requests,
   expenses, salaries, and renter documents and messages;
3. the super admin types the company name exactly (Arabic or English name)
   in the confirm dialog. The text is sent as typed; only the database
   compares it, after trimming spaces from both ends (`btrim`).

Implementation: `public.platform_delete_empty_company(p_company_id uuid,
p_confirm_name text, p_actor_id uuid, p_attempt_at timestamptz)` — `security definer`, owned by the migration owner,
`execute` granted to `service_role` only, revoked from everyone else. In one
transaction it re-checks the three conditions (locking the company row
`for update`; every contract, invoice and payment row references
`companies(id)`, and an insert of a referencing row takes `for key share` on
that row, which conflicts with `for update`, so a concurrent writer waits for
the delete and then fails its FK check — no blocker can commit between the
check and the purge),
deletes every company-scoped row (all `public` tables with a `company_id`
column, in an order that satisfies FKs), deletes the company's auth users
(profiles of that company — staff and renters; never a platform admin), adds the
slug to `reserved_slugs` so the URL is never reused, and deletes the
`companies` row. Errors: `PLATFORM_ACTOR_REQUIRED`, `COMPANY_NOT_FOUND`,
`COMPANY_DELETION_NOT_STARTED`, `COMPANY_DELETION_ATTEMPT_EXPIRED`,
`COMPANY_NOT_SUSPENDED`, `COMPANY_NOT_EMPTY`, `CONFIRM_NAME_MISMATCH`.

Storage is outside that transaction, so deletion has two phases
(migration 347):

1. `public.platform_begin_company_deletion(p_company_id, p_confirm_name,
p_actor_id)` runs the same checks under the row lock, then sets
   `companies.deletion_started_at` / `deletion_started_by` and audits
   `company.delete_started`. It also opens an attempt: it stamps
   `deletion_attempt_at` with `clock_timestamp()` read after the row lock
   (never earlier than the previous stamp) and returns it as the attempt's
   token. It refuses with `COMPANY_DELETION_BUSY` while another attempt is
   open (`deletion_attempt_at` set and younger than
   `public.company_deletion_stale_attempt()`, 24 hours). Calling it again on a
   marked company with no open attempt re-checks, opens a new attempt and
   changes nothing else (no second audit row). While the mark is set the company cannot be restored or
   archived (both refuse with `COMPANY_DELETION_IN_PROGRESS`) or activated
   (check constraints `companies_deletion_requires_suspended` and, for an
   archived company, `companies_archived_requires_suspended`; the server reads
   the mark again and reports `COMPANY_DELETION_IN_PROGRESS`). Its `id`,
   `slug`, `name_ar` and `name_en` cannot change for any role, the platform
   included (guard trigger, `COMPANY_DELETION_IN_PROGRESS`; the edit form's
   save is disabled): the final delete compares the typed name again after
   public files are gone, so a rename must not be able to make it refuse.
2. The server function removes the public-bucket files under
   `companies/<company_id>/` through a storage client made for the attempt.
   Its `fetch` is bounded by the cleanup budget, 10 minutes from before begin
   (`COMPANY_DELETION_CLEANUP_BUDGET_MS`): no request starts after it, and a
   request still open then is aborted (storage-js `remove` takes no signal, so
   the bound sits in the client's `global.fetch`; a caller's own signal still
   cancels, and one already aborted rejects before sending, uncounted). Past the budget, also
   checked again once cleanup returns and before the final delete, the
   attempt fails with `COMPANY_DELETION_ATTEMPT_EXPIRED`: the company row is
   not deleted, but public files may already have been removed. If any
   removal or listing fails it stops
   with `COMPANY_STORAGE_CLEANUP_FAILED`: the company is not deleted and the
   mark stays. Some public files may already be gone.
3. `platform_delete_empty_company` refuses an unmarked company
   (`COMPANY_DELETION_NOT_STARTED`) and an attempt token (`p_attempt_at`, as
   begin returned it) that is missing, not exactly the row's
   `deletion_attempt_at`, or older than `public.company_deletion_attempt_lease()`
   (15 minutes) by `clock_timestamp()` (`COMPANY_DELETION_ATTEMPT_EXPIRED`),
   re-checks everything, and deletes as above, writing the `company.delete`
   audit row in the same transaction.
4. If the delete did not finish, the server then ends the attempt with
   `public.platform_end_company_deletion_attempt(p_company_id, p_attempt_at)`,
   which clears `deletion_attempt_at` only while it still equals the token
   (the mark stays), but only when every removal request (storage-js
   `remove`, `DELETE /object/<bucket>`, read from `init.method` or from a
   `Request` input) was answered with a 2xx. Removals are sent with
   `redirect: "manual"`, so a 3xx is not followed as a GET and counts as
   unconfirmed. A removal
   aborted, cut off, or answered with any 4xx or 5xx (which a gateway in
   front of Storage may send) does not prove Storage stopped deleting, so
   that attempt is left open and expires after 24 hours. A failed list or
   read changes no file: it fails the attempt under the same budget but does
   not keep it open. After a finished delete the row is gone and no end call
   is made. A failure to end the attempt is logged, not reported.
5. The private-bucket files are removed best-effort after commit; failures are
   logged.

`public.platform_cancel_company_deletion(p_company_id, p_actor_id)` clears the
mark and the attempt and audits `company.delete_cancelled`; removed public
files are not restored. It refuses with `COMPANY_DELETION_BUSY` while an
attempt is open and younger than 24 hours (checked with `clock_timestamp()`
after the row lock): the row lock does not cover storage calls, so that
attempt may still be removing public files, and clearing the mark would let
the company be restored or activated under it. The screen says the deletion
is still running and to try cancelling again later. An attempt is closed only
by its own end call or by the 24-hour stale timeout, so the final delete,
which requires the open attempt's exact token, knows no cancel or restore
happened since its begin. The 15-minute lease bounds how long one attempt may
take to reach the final delete; the cleanup budget is 10 minutes.

Audit survival: `platform_audit_log.company_id` keeps the id but its FK to
`companies` is dropped, because `on delete set null` fires the
`tg_platform_audit_log_immutable` UPDATE guard and would block every delete.

### C4. Rule change (stated in the PR)

`CLAUDE.md` structure rule 4 ("Never grant delete on companies") becomes:
"Never grant delete on companies to any role. The only deletion path is the
audited, platform-only `platform_delete_empty_company` definer function, for
empty suspended companies." The existing grant assertion in
`src/db/isolation/twoCompanies.sqltest.ts` stays (no role gets DELETE). New SQL
tests assert that this function is the only `public` function that deletes from
`companies`, that only `service_role` can execute it, and its behaviour.

---

## Binding amendments from the debate round (override the sections above)

- **D1 (A3, B3).** Saving the company email option or its credentials needs
  both `settings.integrations` **and** `users.update` — a principal who could
  already reset other staff passwords — because an own SMTP/Resend account sees
  every reset code the company sends.
- **D2 (B6).** Evolution echoes outgoing messages back through its webhook and
  history sync. Both ingestion paths (`evolutionWebhook.server.ts`,
  `evolutionIngestRow.ts`, `evolutionHistorySync*`) store an outbound
  (`fromMe`) message whose text matches the reset-code template marker with its
  body replaced by `[رمز أمان محجوب]`. Tested with the echo arriving before the
  send returns.
- **D3 (B3).** Renter destinations are account-bound only: `profiles.email`
  and `profiles.phone`. `tenants.email` / `whatsapp` / `mobile` are never used
  for recovery.
- **D4 (B4).** Updated 2026-11-29 (owner decision after PR #9 / CodeRabbit
  review: "نعرض كل الطرق للكل"): the identify response lists **all** channels the
  company has enabled (`identifierHints(identifier, enabledResetChannels(channels))`),
  identically for real accounts and unknown identifiers — no per-account
  channel filtering and no HMAC decoy channel-set selection. Masks come only
  from the typed identifier, never from the stored contact: a typed email is
  masked as typed on the email channel, a typed phone on the WhatsApp channel;
  every other channel, and every channel for a typed username, carries `null`
  and the screen shows the generic label «البريد المسجّل» / «واتساب المسجّل».
  `destination_hint` is always written as `null`. If the user then chooses a
  channel the real account has no usable destination for, nothing is sent, and
  every observable outcome (response `{ ok: true }`, HTTP status, timing path
  via `runWithinDeadline` + `withResponseFloor`, no code hash written unless an
  earlier send already wrote one) is identical to sending to a decoy.
  WhatsApp is delivered only for a stored Kuwait E.164 number, and the send
  uses that normalized number. Send failures, decoy sends, unavailable-channel
  sends and real sends all return `{ ok: true }`; failures are logged without
  the code.
- **D5 (B5).** Rate limits are reserved atomically before any send: one SQL
  function `reserve_password_reset_slot` takes
  `pg_advisory_xact_lock` on the account key (user id, or identifier hash for
  decoys) and on the IP key, counts rows in an append-only
  `password_reset_events` log in both rolling windows, inserts the event and
  returns allowed/refused. Decoys are limited by identifier hash exactly like
  real accounts. Same for the platform (separate platform table/function).
  Amended in PR B review: the limit the browser can see (`send`) is keyed on
  the identifier hash for real and decoy requests alike, so an account-level
  limit is never an existence oracle; the per-account cap of B5 is a second,
  hidden reservation (`user_send`, keyed on the user id) that, once spent,
  skips delivery behind the usual `{ ok: true }` and is audited server-side
  as `ACCOUNT_RATE_LIMITED`. The D7 hold is reported only for a correct code,
  so a wrong guess on a held account reads like any wrong code.
- **D6 (B5).** A successful reset invalidates every outstanding recovery
  credential of that user: all open code requests and all
  `password_reset_tokens`; the link flow (`confirmPasswordReset`) also
  invalidates open code requests. Amended in PR B review: **every** password
  change does the same, not only a reset — the code and link resets, the
  signed-in changes (the renter portal's `src/fns/changeOwnPassword.ts` and
  the staff `changeOwnPassword` in `src/fns/passwordReset.ts`), a staff edit that sets a password (`updateAppUser`),
  the super admin's reset of a company user (`platformResetPassword`), and,
  for super admins, `changePlatformAdminPassword` and the platform code reset.
  Company paths call `finalize_password_reset` and platform paths
  `finalize_platform_password_reset` right after GoTrue accepts the password.
  Each finalize first revokes (`revoke_password_reset_credentials` /
  `revoke_platform_password_reset_codes`, under the per-user lock, logging a
  `reset` event so an earlier consume can never be reopened after the change),
  then releases only its own attempt's reservation, in one transaction. The
  revoke runs even when the caller outlived its reservation.
- **D7 (B5).** Confirm order: per-user `pg_advisory_xact_lock` on the user
  id (shared by the code flow and `confirmPasswordReset`, so two confirmations
  for one user never run their password updates concurrently) → atomic consume
  (row lock, which also invalidates the user's other open requests) → GoTrue
  password update. The consume is compensated (`consumed_at = null`, attempt
  not counted) **only** on a definitive GoTrue rejection (a 4xx such as a
  password-policy error), and only if no other reset of that user succeeded
  since (the compensation checks `password_reset_events`). A timeout, network
  error or 5xx is ambiguous: the request stays consumed, the user requests a
  new code, and the outcome is audited as `…ambiguous`. Because a timed-out
  GoTrue update may still commit later, an ambiguous outcome also records an
  `ambiguous` event for that user, and for `RESET_AMBIGUOUS_HOLD` (2 minutes,
  far above the GoTrue call timeout of 10 s set on that request) every consume
  for that user (code or link) returns `held` without consuming, so no newer
  reset starts while a late write of the earlier attempt may still commit.
  The hold and the write guard match a write to the user's one live permit,
  not to the attempt that sent it: a GoTrue request delayed past its own
  permit can still land on a newer attempt's live permit. That newer
  attempt's own write then fails and reads ambiguous, and a completed reset
  is never overwritten (accepted residual, Owner decisions item 3; see
  `db/migrations/350_password_reset_link_coordination.sql`). The user
  is told to try again in a few minutes. Session revocation /
  flag clear / audit failures after the
  password changed are logged and audited as `…success` with
  `cleanup_failed: true`; the response is still success.
  Amended in PR B review — persisted in-flight reservation: the advisory lock
  ends with the consume's transaction, before the GoTrue call, so it cannot
  serialize two password updates on its own. Each successful consume (code or
  link) therefore also writes one `password_reset_inflight` row per user
  (`platform_password_reset_inflight` for super admins), owned by a fresh
  attempt uuid that the consume returns (`attempt_id`); a code or link
  reopened and consumed again gets a new one, so a delayed release of the
  first attempt never touches the second. **Every** password writer reserves
  the same row before writing: the signed-in changes, `updateAppUser` and
  `platformResetPassword` call `reserve_password_write`, and
  `changePlatformAdminPassword` calls `reserve_platform_password_write`. While the
  row is live (or a hold is), every consume returns `held` and every reserve
  returns null, which the app answers with `PASSWORD_WRITE_BUSY` before
  writing anything. A GoTrue user has one password, so the reservation is
  one per user across both scopes: one per-user lock
  (`lock_password_reset_user(user_id)`), and every reserve, consume and
  hold check looks at the company and the platform rows, so a super admin
  who is also a company profile can never have a company write and a
  platform write in flight together. The signed-in changes reserve
  **before** checking the current password (staff `changeOwnPassword`,
  `changePlatformAdminPassword`), so no recovery can change the password
  between the check and the write; a wrong password or an exception
  releases the reservation. `platformResetPassword` releases it when a step
  before the write (session sweep, flag write) fails or throws. After a definitive rejection the attempt releases its
  own row (the link or code is reopened too); an ambiguous outcome first
  turns its own row into the 2-minute hold, then audits; neither touches a
  row a newer attempt owns. If the process dies in between, the row expires
  on its own after `password_reset_inflight_ttl()` (60 s). Every consume also
  rechecks the account at the moment of use — an active company profile, or
  an active `platform_admins` row — and the send step rechecks it before
  delivering.
  Amended in PR B review — late write permit and database write fence: a
  timed-out request does not stop GoTrue committing, so the reservation row
  also carries a write permit (`write_permit_until`,
  `password_write_permit_ttl()` = 30 s). A reserve or consume leaves it null;
  the app issues it right before the GoTrue call
  (`issue_password_write_permit` / `issue_platform_password_write_permit`,
  migration 350), only while the calling attempt still owns a live
  reservation (judged on `clock_timestamp()`), so slow preparation never
  spends it. A refused permit writes nothing: confirm paths answer
  `RESET_HELD`, change paths `PASSWORD_WRITE_BUSY`; a failed permit call
  throws the fixed `PASSWORD_PERMIT_FAILED`. Issuing the permit also closes
  the user's open links and codes in both scopes, so they die even if the
  write's answer is lost; the credential this attempt consumed stays
  reopenable by it. The `guard_password_write` trigger (migration 351;
  BEFORE UPDATE on `auth.users`, only when `encrypted_password` changes)
  locks the user's reservation row, then lets the change through only on a
  live permit and a live reservation, judged on `clock_timestamp()` after
  the lock, and consumes the permit in the same statement; otherwise it
  raises `PASSWORD_WRITE_NOT_PERMITTED`, GoTrue answers 5xx and the attempt
  reads ambiguous. An update that waited on the row lock past the permit is
  refused. A released or ambiguous attempt has no permit left, so its late
  write cannot land. A SQL test orders the bounds: GoTrue timeout (10 s) <
  permit (30 s) < reservation (60 s). The guard ships in its own migration
  because every web and worker instance must issue permits before it is
  applied (rollout order in `deploy/ijary/README.md`).
  Residual risk (accepted): GoTrue carries no attempt id, so the guard
  cannot tell whose write it is checking. A write of attempt A that GoTrue
  delays past A's permit and reservation can still land on the live permit
  of a newer attempt B, in the window between B's permit and B's own write;
  B's write then finds no permit and reads ambiguous (the user is held and
  retries), and the password ends as A's value. Closing it fully needs an
  attempt id carried through GoTrue, which GoTrue does not offer. The app
  keeps the window short by issuing the permit immediately before its call.
  Amended in PR B review — compensation is bound to the attempt:
  `unconsume_password_reset_code`, `unconsume_password_reset_token` and
  `unconsume_platform_password_reset_code` take the attempt id and reopen
  only while that attempt still owns a live reservation, so a delayed
  callback whose reservation expired and was reserved again by a newer
  attempt reopens nothing.
  Amended in PR B review — finalize order after GoTrue accepts: finalize
  (revoke, then release its own reservation, then clear the
  `must_change_password` flag when asked) → session sign-out → audit. The
  flag clear is part of `finalize_password_reset` (`p_clear_must_change`)
  and runs only while the attempt still owns its reservation, so an older
  recovery never clears a forced change that a newer super admin reset set;
  the recoveries and the staff self-change ask for it, the super admin
  reset (which sets the flag) does not. A failed finalize or sign-out logs
  a fixed code (`CREDENTIAL_REVOKE_FAILED`, `SESSION_REVOKE_FAILED`) and
  sets `cleanup_failed`; the later steps still run. A finalize that no
  longer owns the reservation logs `RESERVATION_NOT_OWNED` and the change
  stands. The renter portal change and `updateAppUser` answer a failed
  finalize with the fixed warning `RESET_CLEANUP_FAILED`, never plain
  success. `platformResetPassword` returns the temporary
  password with the fixed warning `RESET_CLEANUP_FAILED` in that case, and
  its second session sweep runs even if the revocation threw.
- **D8 (C3).** `company_subscriptions` has an immutability trigger raising on
  DELETE. Every `BEFORE DELETE` guard on a company-scoped table is inventoried;
  each allows the delete only when the transaction-local setting
  `ijary.deleting_company` equals `old.company_id::text` **and** the request
  role is not an API role (`anon`, `authenticated`, `company_service`). Only
  `platform_delete_empty_company` sets that setting. Tested with a company that
  has a subscription row.
- **D9 (C3).** The delete uses an explicit, reviewed list of tables to purge,
  not a blind sweep; retained history (`platform_audit_log`) is exempt and the
  acceptance test asserts those rows survive with their `company_id`. A
  structure test fails when a new table with `company_id` is added to `public`
  without being classified (purge list or retained list).
- **D10 (C3).** The function captures the company's profile user ids first
  (excluding any `platform_admins` user), and writes the `company.delete`
  platform audit row (actor id passed in as `p_actor_id`) inside the same
  transaction. Storage cleanup follows C3: a begin-deletion mark first, and
  one open attempt at a time (its token is the `deletion_attempt_at` stamp);
  public-bucket files removed before the database delete through a fetch
  bounded by a 10-minute budget, aborting on failure with the mark kept; the
  final delete needs the exact token within its 15-minute lease; the attempt
  ended afterwards only when every removal request was confirmed with a 2xx
  (`allRemovalsConfirmed()`), otherwise left open for the 24-hour stale
  timeout, while a failed or aborted list or read, which changes no file,
  does not keep it open; retry and cancel refused while an
  attempt is open; the company's names and slug locked while the mark is set;
  private-bucket files best-effort after commit, failures logged. Assumption,
  not verified against production: a storage backend that keeps working after
  the client stopped waiting finishes well within the 24-hour stale timeout.
- **D11 (A3).** Migration 344 backfills existing companies: an enabled resend
  or smtp row with `secrets_version > 0` sets the option (the `is_primary` row
  wins; Resend on a tie) only when the resolver would use it (`ownRowUsable`):
  its own credential, a nonblank From, and for SMTP a typed host the send
  guard does not refuse (a forbidden IP literal, or a host containing `:` that
  is not a valid IP literal) and a port that `parseSmtpPort` reads onto the
  transport's allowlist. A port is absent only when the key is missing, JSON
  null or a blank string (then 587, or the `port_env` rule). Any other stored
  port is read, and one that does not parse is invalid, never the 587
  default: a JSON number too long for a double, a boolean, an object or an
  array. A JSON number is read as the runtime reads it after `JSON.parse`, as a
  double: `587.00000000000001` is 587, `587.5` is invalid; the backfill bounds
  it as numeric before any float8 cast, so a 400-digit port is skipped without
  an error. Everything else stays `platform`. The status preview and the
  settings form use the same rule: every existing SMTP row has a preview (a
  blank host when none is typed), a row whose port exists only as a
  `port_env` previews a blank port (a legacy `host_env`/`port_env` row too,
  never the form's new-server 587), and the form refuses a blank or
  non-decimal port (never submitting 0 or NaN).
- **D12 (A3).** Saving is atomic: the server encrypts in the app, then one SQL
  function (`save_company_email_settings`, security invoker, runs as
  `company_service`) writes the new secrets version, **copies forward every
  secret left blank**, flips the option and the provider flags, and writes the
  audit row in one transaction. The status read returns a nonsecret
  company-wide `revision`: `{ option, resend, smtp }`, the active option plus
  each provider row's `secrets_version` (null when the row does not exist).
  Every save sends it back, `platform` included; a save from an older revision
  fails with `EMAIL_SETTINGS_CONFLICT` before any stored credential is reused,
  and the RPC repeats the check as `p_expected_revision` (null is refused)
  under a lock on the company row and on both provider rows, taken in a fixed
  order (resend, then smtp). On a conflict the card offers "Reload settings",
  which refetches the status and resets the form values and the revision
  together, dropping unsaved edits. Save, reload and the test email share one
  lock and never overlap. Save takes it at the submit event, before
  validation, binds the revision captured then to the payload, and releases
  it however the submission ends (invalid, saved, or dropped by a reset
  during validation). While a save (from the submit event, validation
  included) or a reload runs, the fields, Save, Test and Reload are locked;
  while a test sends, Save and Reload are locked and the fields stay
  editable. A test result is cleared when the saved revision changes, and a
  test response that arrives after the revision changed is dropped. A failed reload keeps the form and the Reload action with an
  inline error; the full-card load error shows only when no status was ever
  loaded, and a failed refetch with a cached status shows a non-blocking
  refresh warning above the form unless a more specific inline error is
  shown. A failed settings read fails with
  `EMAIL_SETTINGS_READ_FAILED` and logs only `{ companyId, code }`.
- **D13 (A3).** `resendMailboxSend.ts` sends only when the option is `resend`,
  using the resolver's decrypted key; under `platform` / `smtp` it refuses with
  `MAILBOX_NEEDS_OWN_RESEND`.
- **D14 (A4).** The company Resend webhook verifies against the current and the
  previous `webhook_secret` version and does not require the row to be
  enabled, so bounces of messages sent just before a switch still land.
- **D15 (B1).** `src/routes/platform.tsx` treats `/platform/forgot-password`
  like `/platform/login` (anonymous allowed, anonymous outlet rendered).
- **D16.** Guard results (`clean-code-guard`, `test-guard`, `docs-guard`) are
  part of every PR's acceptance.

## Owner decisions (2026-11-29)

Open points raised in PR review, settled by the owner:

1. **WhatsApp Cloud reset template.** The approved `password-reset-code`
   template is a Utility template with the code in the body. No
   copy-code button support is added; the Cloud adapter keeps sending body
   parameters only.
2. **Shared Evolution number.** Accepted as is: on a shared Evolution
   number, staff who open that number can read reset codes sent through it.
3. **GoTrue writes carry no attempt id.** The residual case documented in
   `db/migrations/350_password_reset_link_coordination.sql` is accepted; no
   attempt-bound write path is built.
4. **Permit after a policy rejection (K).** When GoTrue rejects the new
   password, the permit is left to expire on its own lease rather than
   revoked at once.
5. **WhatsApp reset quota.** The monthly count starts from zero at rollout;
   sends before rollout are not backfilled.
6. **Storage assumptions.** The 24-hour signed URL lifetime and treating any
   2xx response as success are accepted.
7. **Migration 349 length.** `db/migrations/349_platform_password_reset_codes.sql`
   stays over the 600-line ceiling as a documented exception, since it is
   unreleased and splitting it would need a new migration number.
8. **All enabled channels shown to everyone (D4, PR #9 / CodeRabbit).**
   "نعرض كل الطرق للكل": the identify step always returns every channel the
   company has enabled (`enabledResetChannels`), identically for real and
   unknown identifiers; choosing a channel a real account lacks behaves
   identically to a decoy send.

## Out of scope

- Deploying, migrating production, touching any server.
- Removing the old link-based `/reset-password` request flow (left as is; the
  forced/voluntary change modes on that page stay).
- Danat production in any form.
