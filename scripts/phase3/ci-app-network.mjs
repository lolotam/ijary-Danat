const allowedOrigins = new Set(["http://127.0.0.1:54321", "http://127.0.0.1:18081"]);
const runtimeFetch = globalThis.fetch;

if (process.env.CI !== "true" || process.env.PHASE3_ISOLATED !== "1") {
  throw new Error("PHASE3_APP_ENV");
}

/** يمنع fetch الخاص بـ Nitro من الوصول إلى أي مزوّد حقيقي أو اتباع تحويل خارجي. */
async function isolatedFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!allowedOrigins.has(url.origin) || url.username || url.password) {
    throw new Error("PHASE3_APP_EGRESS_BLOCKED");
  }
  return runtimeFetch(input, { ...init, redirect: "error" });
}

globalThis.fetch = isolatedFetch;
