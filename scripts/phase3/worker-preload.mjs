import { fakeOrigin, isLoopback, requireIsolated } from "./worker-safety.mjs";

try {
  requireIsolated();
} catch {
  process.stderr.write("P3 FAIL WORKER_PRELOAD_ENV\n");
  process.exit(1);
}

const realFetch = globalThis.fetch;

/** يمنع خروج fetch من العامل ويحوّل نقطة إرسال Resend وحدها إلى الخادم الوهمي. */
async function isolatedFetch(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method === "POST" && url.href === "https://api.resend.com/emails") {
    return realFetch(`${fakeOrigin}/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: await request.text(),
      signal: request.signal,
      redirect: "error",
    });
  }
  if (!isLoopback(url, ["http:", "https:"])) throw new Error("WORKER_EGRESS_BLOCKED");
  return realFetch(request, { redirect: "error" });
}

globalThis.fetch = isolatedFetch;
