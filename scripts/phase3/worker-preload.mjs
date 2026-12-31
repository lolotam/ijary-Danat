import { writeSync } from "node:fs";
import { classifyImportFailure } from "./worker-import-diagnostics.mjs";
import { createImportMarker, isImportRpc, readImportScope } from "./worker-import-request.mjs";
import { fakeOrigin, isLoopback, requireIsolated } from "./worker-safety.mjs";

let importScope;
try {
  requireIsolated();
  importScope = readImportScope(process.env.PHASE3_SC006_REQUEST);
  delete process.env.PHASE3_SC006_REQUEST;
} catch {
  process.stderr.write("P3 FAIL WORKER_PRELOAD_ENV\n");
  process.exit(1);
}

const realFetch = globalThis.fetch;
const markImport = createImportMarker(importScope);
let firstImportStarted = false;

/** يرسل فئة ثابتة في قناة منفصلة عن سجلات العامل، دون التأثير في نتيجة الطلب. */
function reportImportFailure(status, errorBody) {
  try {
    writeSync(3, `${classifyImportFailure(status, errorBody?.code, errorBody?.message)}\n`);
  } catch {
    // قناة التشخيص اختيارية لعملية العامل، وليست جزءًا من عقد fetch.
  }
}

/** يصنّف نسخة من استجابة الخطأ؛ تظل الاستجابة الأصلية دون قراءة لمعالج الاستيراد. */
async function observeImportResponse(response) {
  let errorBody;
  try {
    if (response.headers.get("content-type")?.includes("application/json")) {
      errorBody = await response.clone().json();
    }
  } catch {
    // عند تعذّر قراءة JSON تبقى فئة الاستجابة مبنية على HTTP فقط.
  }
  reportImportFailure(response.status, errorBody);
}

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
  const firstImport = !firstImportStarted && isImportRpc(request);
  if (firstImport) firstImportStarted = true;
  await markImport(request);
  if (!firstImport) return realFetch(request, { redirect: "error" });
  let response;
  try {
    response = await realFetch(request, { redirect: "error" });
  } catch (error) {
    reportImportFailure(null);
    throw error;
  }
  if (!response.ok) void observeImportResponse(response);
  return response;
}

globalThis.fetch = isolatedFetch;
