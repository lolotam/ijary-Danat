import { createHash } from "node:crypto";
import { localApi } from "./worker-safety.mjs";

export const importCount = 10_000;
export const importTimeoutHeader = "x-p3-sc006-import";
const importRpc = `${localApi}/rest/v1/rpc/bulk_import_phase6`;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const hex = /^[a-f0-9]{64}$/u;

/** يبصم قيمة الاختبار كي لا تحتاج قاعدة البيانات إلى الاحتفاظ بالعلامة نفسها. */
export function importDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** يرفض أي مجموعة غير كاملة من الأكواد، ثم يبصم الصفوف دون الاعتماد على ترتيبها أو ترتيب حقولها. */
export function contractRowsDigest(rows, prefix) {
  if (!Array.isArray(rows) || rows.length !== importCount) return null;
  const ordered = new Array(importCount);
  for (const row of rows) {
    if (typeof row?.code !== "string" || !row.code.startsWith(prefix)) return null;
    const index = Number(row.code.slice(prefix.length));
    if (
      !Number.isInteger(index) ||
      index < 1 ||
      index > importCount ||
      row.code !== `${prefix}${index}` ||
      ordered[index - 1] !== undefined
    )
      return null;
    ordered[index - 1] = Object.fromEntries(
      Object.keys(row)
        .sort()
        .map((key) => [key, row[key]]),
    );
  }
  return importDigest(JSON.stringify(ordered));
}

/** يقصر تطابق الاستثناء على عنوان RPC الدقيق بلا معاملات أو وجهات بديلة. */
export function isImportRpc(request) {
  return request.method === "POST" && request.url === importRpc;
}

/** يقرأ عقد المطابقة المحدود الممرّر للعامل، ويرفض عقدًا تالفًا دون إظهار قيمه. */
export function readImportScope(value) {
  if (value === undefined) return null;
  const scope = JSON.parse(value);
  if (
    ![scope?.requestedBy, scope?.prefix, scope?.token, scope?.rowsDigest].every(
      (field) => typeof field === "string",
    ) ||
    !uuid.test(scope.requestedBy) ||
    !/^p3worker-[a-f0-9]{12}-a-import-$/u.test(scope.prefix) ||
    !hex.test(scope.token) ||
    !hex.test(scope.rowsDigest)
  )
    throw new Error("SC-006_IMPORT_MARKER_SCOPE");
  return scope;
}

/** يزيل أي علامة واردة ويضيف العلامة الجديدة لطلب الدفعة المطابق مرة واحدة، حتى مع الطلبات المتزامنة. */
export function createImportMarker(scope) {
  let used = false;

  /** يبقي جسم الطلب الأصلي دون مساس عند قراءة النسخة الخاصة بالمطابقة. */
  return async function markImport(request) {
    request.headers.delete(importTimeoutHeader);
    if (!scope || used || !isImportRpc(request)) return;

    let body;
    try {
      body = await request.clone().json();
    } catch {
      return;
    }
    if (
      used ||
      body?.p_created_by !== scope.requestedBy ||
      body?.p_entity !== "contracts" ||
      Object.keys(body).length !== 3 ||
      contractRowsDigest(body.p_rows, scope.prefix) !== scope.rowsDigest
    )
      return;
    request.headers.set(importTimeoutHeader, scope.token);
    used = true;
  };
}
