/**
 * يختار عنوان الـ API الذي يستخدمه المتصفّح: نفس دومين الصفحة متى كان
 * الدومين تحت نطاق الـ API نفسه، وإلا العنوان المضبوط في الإعدادات.
 *
 * `api.ijary.app` is another origin than `<slug>.ijary.app`, so every request
 * carrying `Authorization` paid a CORS preflight first: two round trips to the
 * Mumbai origin instead of one, measured at 650-1000 ms per call from Kuwait.
 * Traefik routes `/auth/v1/`, `/rest/v1/` and `/storage/v1/` on every
 * `*.ijary.app` host to Kong (deploy/ijary/stack.compose.yml), so the page's
 * own origin serves the same API with no preflight. A host outside the API's
 * parent domain (a custom domain, localhost) keeps the configured URL.
 */
export function resolveBrowserApiUrl(configuredUrl: string, pageOrigin: string): string {
  const configured = new URL(configuredUrl);
  const page = new URL(pageOrigin);
  const parentDomain = configured.hostname.split(".").slice(1).join(".");
  const sharesParent =
    parentDomain.includes(".") &&
    (page.hostname === parentDomain || page.hostname.endsWith(`.${parentDomain}`));
  return sharesParent && page.protocol === "https:" ? page.origin : configuredUrl;
}

/**
 * يعيد مفتاح تخزين الجلسة المشتق من عنوان الـ API المضبوط لا من عنوان الطلبات.
 *
 * supabase-js names the stored session `sb-<first host label>-auth-token`.
 * Deriving it from the request URL would rename it per company host and sign
 * every user out once; pinning it to the configured URL keeps existing sessions.
 */
export function sessionStorageKey(configuredUrl: string): string {
  return `sb-${new URL(configuredUrl).hostname.split(".")[0]}-auth-token`;
}
