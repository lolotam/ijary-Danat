import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  authOrigin,
  button,
  check,
  companyOrigin,
  localApi,
  platformOrigin,
  visible,
} from "./auth-runtime.mjs";

export const adminName = "Phase Three Synthetic Administrator";
export const sharedUsername = "phase3-owner";

/** يولّد كلمة مرور مصطنعة تستوفي سياسة التعقيد دون إخراجها من الذاكرة. */
export function syntheticPassword() {
  return `Aa7!${randomBytes(24).toString("base64url")}`;
}

/** يهيئ حساب GoTrue المؤكد وصف المشرف الأول، دون إنشاء دليل تدقيق مصطنع. */
export async function provisionAdmin(db) {
  const state = await db.query(`select
    exists(select 1 from public.platform_admins) as has_admin,
    exists(select 1 from public.companies where slug in ('acme', 'beta', 'nothing')) as has_company`);
  check(!state.rows[0].has_admin && !state.rows[0].has_company);
  const email = `phase3-${randomBytes(8).toString("hex")}@example.invalid`;
  const password = syntheticPassword();
  const response = await localApi("/auth/v1/admin/users", {
    method: "POST",
    bearer: process.env.SUPABASE_SERVICE_ROLE_KEY,
    body: { email, password, email_confirm: true, user_metadata: { display_name: adminName } },
  });
  check(response.ok);
  const { id } = await response.json();
  check(typeof id === "string" && id.length === 36);
  await db.query(
    "insert into public.platform_admins (user_id, full_name, is_active) values ($1, $2, true)",
    [id, adminName],
  );
  return { id, email, password };
}

/** يحسب رمز RFC 6238 من مفتاح تسجيل الحساب المصطنع دون تعديل الجلسة أو عامل المصادقة. */
function totp(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  check(/^[A-Z2-7]+=*$/.test(secret));
  const bits = Array.from(secret.replace(/=+$/, ""), (char) =>
    alphabet.indexOf(char).toString(2).padStart(5, "0"),
  ).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** يثبت أن جلسة كلمة المرور لا تفتح اللوحة ثم يكمل تسجيل العامل الحقيقي. */
export async function enrollPlatformMfa(page, db, admin, step) {
  await step("T104.1 كلمة المرور لا تفتح لوحة المنصة", async () => {
    await page.goto(`${platformOrigin}/platform/companies`);
    await page.locator("#platform-login-email").fill(admin.email);
    await page.locator("#platform-login-password").fill(admin.password);
    const [passwordResponse] = await Promise.all([
      page.waitForResponse((response) =>
        response.url().startsWith(`${authOrigin}/auth/v1/token?grant_type=password`),
      ),
      page.locator("form button[type=submit]").click(),
    ]);
    check(passwordResponse.ok());
    const { access_token: bearer } = await passwordResponse.json();
    check(bearer);
    const denied = await localApi("/rest/v1/rpc/is_platform_admin", {
      method: "POST",
      bearer,
      body: {},
    });
    check(denied.ok && (await denied.json()) === false);
    await page.waitForURL(/\/platform\/mfa\/?$/);
    await page.locator("#platform-mfa-code").waitFor();
    check((await button(page, "New company").count()) === 0);
  });

  const secret = await step("T104.1 عرض مفتاح تسجيل TOTP", async () =>
    (await page.locator("code[dir=ltr]").innerText()).trim(),
  );
  await step("T104.1 تحقق GoTrue من رمز TOTP", async () => {
    const remaining = 30_000 - (Date.now() % 30_000);
    if (remaining < 5_000) await delay(remaining + 100);
    const code = totp(secret);
    await page.locator("#platform-mfa-code").fill(code);
    const [verified] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          /^\/auth\/v1\/factors\/[^/]+\/verify$/.test(new URL(response.url()).pathname),
      ),
      button(page, "Verify code").click(),
    ]);
    check(verified.ok());
  });
  await step("T104.1 حفظ العامل المؤكد في GoTrue", async () => {
    const factors = await db.query(
      "select count(*)::int as count from auth.mfa_factors where user_id = $1 and factor_type = 'totp' and status = 'verified'",
      [admin.id],
    );
    check(factors.rows[0].count === 1);
  });

  const recovery = page.getByRole("dialog");
  const recoveryCodes = await step("T104.1 عرض رموز الاستعادة", async () => {
    try {
      await recovery.locator("li").first().waitFor();
    } catch (error) {
      if (/^\/platform\/?$/.test(new URL(page.url()).pathname)) {
        return step("T104.1 فتح اللوحة قبل تأكيد رموز الاستعادة", () => check(false));
      }
      throw error;
    }
    const codes = await recovery.locator("li").allTextContents();
    check(codes.length === 10);
    return codes;
  });
  await step("T104.1 فتح اللوحة بعد تأكيد رموز الاستعادة", async () => {
    await button(recovery, "I saved them").click();
    await page.waitForURL(/\/platform\/?$/);
    await page.goto(`${platformOrigin}/platform/companies`);
    await button(page, "New company").waitFor();
  });
  return [secret, ...recoveryCodes.map((value) => value.trim())];
}

/** ينشئ الشركة من الحوار ويحفظ كلمة المرور المؤقتة فقط في ذاكرة الرحلة. */
export async function createCompany(page, slug) {
  const start = performance.now();
  const name = `Phase Three ${slug}`;
  const staffName = `${slug} Synthetic Owner`;
  await button(page, "New company").click();
  const dialog = page.getByRole("dialog");
  for (const [field, value] of Object.entries({
    "name-ar": `شركة المرحلة الثالثة ${slug}`,
    "name-en": name,
    slug,
    "admin-name": staffName,
    "admin-username": sharedUsername,
    "admin-email": `${slug}-phase3@example.invalid`,
  })) {
    await dialog.locator(`#platform-company-${field}`).fill(value);
  }
  await button(dialog, "Create the company").click();
  await visible(dialog, "Temporary password for the first administrator");
  const readyAt = performance.now();
  const durationMs = Math.ceil(readyAt - start);
  check(durationMs < 300_000);
  const password = (await dialog.locator("code").first().innerText()).trim();
  check(password.length >= 12);
  check((await dialog.locator("code").last().innerText()).trim() === `${slug}.localhost`);
  await button(dialog, "Done").click();
  await dialog.waitFor({ state: "hidden" });
  await visible(page, name);
  await page.reload();
  await visible(page, name);
  check(!(await page.locator("body").innerText()).includes(password));
  return { slug, name, staffName, password, readyAt, durationMs };
}

/** يثبت أن ملف المستخدم الذي أنشأه التطبيق يحمل اسم المستخدم المطلوب والشركة الصحيحة. */
export async function companyIdentity(db, company) {
  const result = await db.query(
    `select c.id, p.id as staff_id, p.must_change_password
    from public.companies c join public.profiles p on p.company_id = c.id
    where c.slug = $1 and p.username = $2`,
    [company.slug, sharedUsername],
  );
  check(result.rowCount === 1 && result.rows[0].must_change_password === true);
  return { ...company, ...result.rows[0] };
}

/** يرسل بيانات اعتماد مصطنعة من شاشة دخول الشركة. */
async function submitCompanyLogin(page, password) {
  await page.locator("#identifier").fill(sharedUsername);
  await page.locator("#password").fill(password);
  await page.locator("form button[type=submit]").click();
}

/** يثبت تبديل كلمة المرور ثم وصول الإدارة إلى لوحة عاملة بلا بيانات أعمال. */
export async function firstCompanyAccess(page, db, acme, step) {
  await step("T090.3 اسم الشركة وشعارها", async () => {
    const logoPath = "/brand/ijary-mark.svg?phase3=acme";
    await db.query("update public.companies set logo_url = $1 where id = $2", [logoPath, acme.id]);
    await page.goto(companyOrigin(acme.slug));
    await page.waitForURL(/\/auth\/?$/);
    await visible(page, acme.name);
    const logo = page.getByRole("img", { name: acme.name, exact: true });
    await logo.waitFor();
    check((await logo.getAttribute("src")) === logoPath);
    await page.waitForFunction((path) => {
      const image = document.querySelector(`img[src="${path}"]`);
      return image?.complete && image.naturalWidth > 0;
    }, logoPath);
  });
  await step("T090.3 ظهور شاشة تغيير كلمة المرور الإجباري", async () => {
    await submitCompanyLogin(page, acme.password);
    await page.waitForURL(/\/reset-password(?:\?|$)/);
    await page
      .getByRole("heading", { name: "You must change your temporary password", exact: true })
      .waitFor();
    await page.locator("#new-password").waitFor();
    check((await page.getByRole("heading", { name: "Dashboard", exact: true }).count()) === 0);
  });
  const replacement = syntheticPassword();
  await step("T090.3 حفظ كلمة المرور الجديدة", async () => {
    const current = page.locator("#current-password");
    const form = page.locator("form").filter({ has: page.locator("#new-password") });
    if (await current.isVisible()) await current.fill(acme.password);
    await page.locator("#new-password").fill(replacement);
    await page.locator("#confirm-password").fill(replacement);
    await form.locator("button[type=submit]").click();
    await visible(page, "Your password was changed. You can sign in now.");
  });
  return step("T090.3 الوصول الأول بكلمة المرور الجديدة", async () => {
    await page.goto(`${companyOrigin(acme.slug)}/auth`);
    await submitCompanyLogin(page, replacement);
    await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
    const durationMs = Math.ceil(performance.now() - acme.readyAt);
    check(durationMs < 60_000 && new URL(page.url()).origin === companyOrigin(acme.slug));
    await page.getByText("No data to display.", { exact: true }).first().waitFor();
    const profile = await db.query(
      "select must_change_password from public.profiles where id = $1",
      [acme.staff_id],
    );
    check(profile.rowCount === 1 && profile.rows[0].must_change_password === false);
    return { durationMs, replacement };
  });
}

/** يقارن رسالة الرفض بين كلمة خاطئة واعتماد من شركة أخرى، ثم يثبت أن المضيف المجهول لا يسرّب أسماء. */
export async function companyHostBoundaries(page, acme, beta, replacement, step) {
  await step("T090.4-5 اسم مشترك ورفض اعتماد الشركة الأخرى", async () => {
    check(acme.id !== beta.id && acme.staff_id !== beta.staff_id);
    const url = `${companyOrigin(beta.slug)}/auth`;
    const messages = [];
    for (const password of [syntheticPassword(), replacement]) {
      await page.goto(url);
      await submitCompanyLogin(page, password);
      const alert = page.getByRole("alert").filter({ hasText: /^Invalid credentials\.$/ });
      await alert.waitFor();
      messages.push(await alert.innerText());
      check(page.url() === url);
    }
    check(messages[0] === messages[1]);
    await page.goto(`${companyOrigin(beta.slug)}/admin`);
    await page.waitForURL(url);
    await page.locator("#identifier").waitFor();
  });
  await step("T090.6 المضيف المجهول", async () => {
    const response = await page.goto(companyOrigin("nothing"));
    check(response?.status() === 404);
    await page.getByRole("heading", { name: "404", exact: true }).waitFor();
    const content = await page.locator("body").innerText();
    check(
      content.includes("Page not found.") &&
        !content.includes(acme.name) &&
        !content.includes(beta.name),
    );
  });
}
