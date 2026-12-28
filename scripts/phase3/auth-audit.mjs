import {
  button,
  check,
  companyOrigin,
  localApi,
  platformOrigin,
  visible,
} from "./auth-runtime.mjs";
import { adminName } from "./auth-journeys.mjs";

const planName = "Phase Three Synthetic Plan";
const propertyName = "Phase Three Support Property";
const supportReason = "Phase Three synthetic audit verification";

/** يحوّل تاريخ اختبار الاشتراك إلى الصيغة المقبولة في مُدخل التاريخ. */
function dateInDays(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** ينفّذ التغييرات اللازمة لتوليد سجلات الخطوة 11 من المنصة نفسها. */
export async function platformChanges(page, acme, step) {
  await step("T104.11 تعديل الوحدات الوظيفية", async () => {
    await page.goto(`${platformOrigin}/platform/companies/${acme.id}`);
    const electricity = page.locator("#platform-module-electricity");
    await electricity.waitFor();
    check((await electricity.getAttribute("aria-checked")) === "true");
    await electricity.click();
    await button(page, "Save sections").click();
    await button(page.getByRole("alertdialog"), "Confirm").click();
    await visible(page, "Section settings saved.");
  });
  await step("T104.11 تعديل الحد", async () => {
    await page.locator("#platform-limit-maxUnits").fill("0");
    await button(page, "Save limits").click();
    await visible(page, "Limits saved.");
  });
  await step("T104.11 تسجيل الاشتراك", async () => {
    await page.locator("#platform-subscription-plan").fill(planName);
    await page.locator("#platform-subscription-price").fill("17");
    await page.locator("#platform-subscription-start").fill(dateInDays(0));
    await page.locator("#platform-subscription-renewal").fill(dateInDays(14));
    await button(page, "Record subscription").click();
    await visible(page, "Subscription recorded.");
  });
  await step("T104.11 تعليق الشركة وإعادة تفعيلها", async () => {
    const dialog = page.getByRole("alertdialog");
    for (const [action, next] of [
      ["Suspend the company", "Reactivate"],
      ["Reactivate", "Suspend the company"],
    ]) {
      await button(page, action).click();
      await dialog
        .locator("#platform-company-status-reason")
        .fill("Phase Three synthetic status change");
      await button(dialog, "Confirm").click();
      await button(page, next).waitFor();
    }
  });
}

/** يتحقق بطلبات PostgREST مصادق عليها من أن جلسة الدعم لا ترى بيانات بيتا أو سجل المنصة. */
async function verifySupportReads(token, acme, beta, propertyId) {
  const own = await localApi(`/rest/v1/properties?select=id&id=eq.${propertyId}`, {
    bearer: token,
  });
  check(own.ok && (await own.json()).some((row) => row.id === propertyId));
  const other = await localApi(`/rest/v1/profiles?select=id&id=eq.${beta.staff_id}`, {
    bearer: token,
  });
  check(other.ok && (await other.json()).length === 0);
  const platformAudit = await localApi(
    `/rest/v1/platform_audit_log?select=id&company_id=eq.${acme.id}`,
    { bearer: token },
  );
  check(platformAudit.ok && (await platformAudit.json()).length === 0);
}

/** يفتح دعمًا فعليًا ويضيف عقارًا من حساب الشركة ثم ينهي الجلسة من المنصة. */
export async function supportChanges(platform, support, acme, beta, db, step) {
  const entry = await step("T104.11 بدء جلسة الدعم", async () => {
    await platform.locator("#platform-support-target").click();
    await platform.getByRole("option", { name: acme.staffName, exact: true }).click();
    await platform.locator("#platform-support-reason").fill(supportReason);
    await button(platform, "Start support session").click();
    await visible(platform, "Entry link (one time)");
    const url = new URL(
      (
        await platform
          .locator("code")
          .filter({ hasText: /\/support-session#/ })
          .innerText()
      ).trim(),
    );
    check(
      url.origin === companyOrigin(acme.slug) && url.pathname === "/support-session" && !url.search,
    );
    const token = new URLSearchParams(url.hash.slice(1)).get("token");
    check(token && /^[\w.-]+$/.test(token));
    await support.goto(url.href);
    await visible(support, "Support session active");
    await visible(support, `Platform admin ${adminName} is inside this company panel now.`);
    check(!new URL(support.url()).hash);
    return token;
  });

  await step("T104.11 إجراء دعم مدقّق وقراءة معزولة", async () => {
    await support.goto(`${companyOrigin(acme.slug)}/admin/properties`);
    await button(support, "Add property").click();
    const dialog = support.getByRole("dialog");
    await dialog.getByLabel("Arabic name", { exact: false }).fill(propertyName);
    await dialog.getByLabel("English name", { exact: true }).fill(propertyName);
    await button(dialog, "Save changes").click();
    await visible(support, "Saved successfully.");
    await button(dialog, "Cancel").click();
    await visible(support, propertyName);
    const property = await db.query(
      "select id, company_id from public.properties where name_ar = $1",
      [propertyName],
    );
    check(property.rowCount === 1 && property.rows[0].company_id === acme.id);
    await verifySupportReads(entry, acme, beta, property.rows[0].id);
  });

  await step("T104.11 إنهاء جلسة الدعم", async () => {
    await button(platform, "End session").click();
    await visible(platform, "No open support session for this company.");
    const sessions = await db.query(
      "select ended_at from public.impersonation_sessions where company_id = $1",
      [acme.id],
    );
    check(sessions.rowCount === 1 && sessions.rows[0].ended_at !== null);
  });
  return entry;
}

/** يرفض حقول الأسرار والقيم الفعلية المعروفة، حتى داخل بنية متداخلة. */
function noSecrets(value, secrets) {
  if (typeof value === "string") {
    check(!secrets.some((secret) => value.includes(secret)));
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      check(!/secret|password|token|key|credential/i.test(key));
      noSecrets(nested, secrets);
    }
  }
}

/** يطابق السجلات المحفوظة والصفوف الظاهرة مع الفاعل والشركة والإجراء الفعلي. */
export async function verifyAudit(page, db, admin, acme, beta, secrets) {
  const { rows } = await db.query(
    `select l.*, a.full_name from public.platform_audit_log l
    left join public.platform_admins a on a.user_id = l.actor_id
    where l.company_id in ($1, $2) or l.actor_id = $3`,
    [acme.id, beta.id, admin.id],
  );
  for (const row of rows) {
    check(!secrets.some((secret) => JSON.stringify(row).includes(secret)));
    noSecrets(row.before, secrets);
    noSecrets(row.after, secrets);
  }
  const expected = [
    [acme, "company.create", (row) => row.entity_id === acme.id && row.after?.slug === acme.slug],
    [beta, "company.create", (row) => row.entity_id === beta.id && row.after?.slug === beta.slug],
    [
      acme,
      "company.modules.update",
      (row) => row.before?.electricity === true && row.after?.electricity === false,
    ],
    [acme, "company.limits.update", (row) => row.after?.maxUnits === 0],
    [acme, "subscription.record", (row) => row.after?.planName === planName],
    [
      acme,
      "company.status.update",
      (row) => row.before?.status === "active" && row.after?.status === "suspended",
    ],
    [
      acme,
      "company.status.update",
      (row) => row.before?.status === "suspended" && row.after?.status === "active",
    ],
    [
      acme,
      "support_session.start",
      (row) => row.after?.target_user_id === acme.staff_id && row.after?.reason === supportReason,
    ],
    [acme, "support_session.end", (row) => Boolean(row.after?.ended_at)],
    [acme, "property.create", (row) => row.after?.name_ar === propertyName],
  ];
  await page.goto(`${platformOrigin}/platform/audit`);
  await page.getByRole("heading", { name: "Platform audit log", exact: true }).waitFor();
  const verified = [];
  for (const [company, action, matches] of expected) {
    const records = rows.filter(
      (row) => row.company_id === company.id && row.action === action && matches(row),
    );
    check(
      records.length === 1 &&
        records[0].actor_id === admin.id &&
        records[0].full_name === adminName,
    );
    verified.push(records[0]);
    const rendered = page
      .getByRole("row")
      .filter({
        has: page.getByRole("cell", { name: action, exact: true }),
      })
      .filter({ has: page.getByRole("cell", { name: company.id, exact: true }) });
    await rendered.first().getByRole("cell", { name: admin.id, exact: true }).waitFor();
  }
  check(verified[7].entity_id === verified[8].entity_id);
  const companyAudit = await db.query(
    `select actor_id, actor_label, before, after
    from public.audit_logs where company_id = $1 and action = 'property.create' and entity_id = $2`,
    [acme.id, verified[9].entity_id],
  );
  check(
    companyAudit.rowCount === 1 &&
      companyAudit.rows[0].actor_id === admin.id &&
      companyAudit.rows[0].actor_label === adminName,
  );
  noSecrets(companyAudit.rows[0].before, secrets);
  noSecrets(companyAudit.rows[0].after, secrets);
  return verified.length;
}
