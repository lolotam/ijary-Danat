/*
 * مدخل تسجيل الدخول من مضيف المنصة الجذري: يحوّل عنوان الشركة المختصر إلى رابط صفحة دخولها.
 *
 * `/auth` exists only on company hosts (route gating), so the platform root
 * cannot link to it. The visitor types the company address instead and the
 * browser goes straight to `<slug>.<root>/auth`. Nothing is looked up: an
 * address that belongs to no company lands on that host's 404, so the entry
 * reveals nothing about which companies exist. Browser-safe on purpose.
 */

/**
 * شكل المعرّف المختصر للشركة، نسخة من قيد قاعدة البيانات `companies_slug_format` (3 إلى 32 حرفاً).
 *
 * Shared with the host resolver so the browser accepts exactly the addresses
 * the server can resolve.
 */
export const COMPANY_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

/**
 * يطبّع ما كتبه الزائر إلى معرّف مختصر صالح، أو يعيد `null` إن لم يطابق الشكل.
 *
 * Accepts the full address too (`acme.ijary.app`), because that is what a
 * company shares with its staff; only the first label is kept.
 */
export function normalizeCompanySlug(input: string, rootHost: string): string | null {
  let value = input.trim().toLowerCase();
  const suffix = `.${rootHost.toLowerCase()}`;
  if (rootHost && value.endsWith(suffix)) value = value.slice(0, -suffix.length);
  return COMPANY_SLUG_PATTERN.test(value) ? value : null;
}

/**
 * يبني رابط صفحة دخول الشركة `<protocol>//<slug>.<root>[:port]/auth` من موقع الصفحة الحالية.
 *
 * The protocol and port follow the current page, so a local `http://localhost:3000`
 * stays on that server while production stays on https.
 */
export function companySignInUrl(
  slug: string,
  rootHost: string,
  location: { protocol: string; port: string },
): string {
  const port = location.port ? `:${location.port}` : "";
  return `${location.protocol}//${slug}.${rootHost}${port}/auth`;
}

/**
 * ينقل المتصفح إلى الرابط المعطى (فصل في دالة ليُستبدل في الاختبارات).
 */
export function openCompanySignIn(url: string): void {
  window.location.assign(url);
}
