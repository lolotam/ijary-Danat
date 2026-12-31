const categories = {
  transport: "SC-006_IMPORT_RPC_TRANSPORT",
  statementTimeout: "SC-006_IMPORT_RPC_STATEMENT_TIMEOUT",
  dbCancelled: "SC-006_IMPORT_RPC_DB_CANCELLED",
  poolTimeout: "SC-006_IMPORT_RPC_POOL_TIMEOUT",
  httpTimeout: "SC-006_IMPORT_RPC_HTTP_TIMEOUT",
  contention: "SC-006_IMPORT_RPC_CONTENTION",
  integrity: "SC-006_IMPORT_RPC_INTEGRITY",
  permission: "SC-006_IMPORT_RPC_PERMISSION",
  gateway: "SC-006_IMPORT_RPC_GATEWAY",
  other: "SC-006_IMPORT_RPC_OTHER",
};

export const importRpcDiagnosticCodes = new Set(Object.values(categories));

/** يصنّف فشل الاستيراد دون إخراج رمز قاعدة البيانات أو نص الاستجابة. */
export function classifyImportFailure(status, code, message) {
  if (status === null) return categories.transport;
  if (code === "57014") {
    return message === "canceling statement due to statement timeout"
      ? categories.statementTimeout
      : categories.dbCancelled;
  }
  if (code === "PGRST003") return categories.poolTimeout;
  if (status === 504) return categories.httpTimeout;
  if (code === "55P03" || code === "40P01" || code === "40001") return categories.contention;
  if (typeof code === "string" && /^23[0-9A-Z]{3}$/u.test(code)) return categories.integrity;
  if (status === 401 || status === 403 || code === "42501") return categories.permission;
  if (status === 502 || status === 503) return categories.gateway;
  return categories.other;
}
