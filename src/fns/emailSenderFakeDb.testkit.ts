import { withEmbeddedProviders } from "./emailSenderEmbed.testkit";

/*
 * عميل شركة وهمي لاختبارات حالة مُرسِل البريد وحسمه.
 *
 * Moved out of `emailSenderStatus.test.ts` to keep that file under the size
 * ceiling. It filters rows by `eq` / `in`, embeds provider rows only for the
 * exact embed `readSenderSettings` asks for, and fails reads of one table on
 * demand with a raw Postgres message so tests can prove it never leaks.
 */

/** الحالة التي يقرأ منها العميل الوهمي. */
export interface FakeSenderDb {
  company: Record<string, unknown>;
  providerConfigs: Record<string, unknown>[];
  secrets: Record<string, unknown>[];
  /** جدول تفشل قراءته بخطأ Postgres خام، لاختبار أن الخطأ لا يتسرّب. */
  failingTable: string | null;
}

type Filter =
  | { kind: "eq"; column: string; value: unknown }
  | { kind: "in"; column: string; values: unknown[] };

/** يعيد صفوف الجدول المطابقة للمرشّحات، مع التضمين المطلوب لصف الشركة. */
function rowsFor(db: FakeSenderDb, table: string, filters: Filter[], columns?: string) {
  const rows =
    table === "companies"
      ? [withEmbeddedProviders(db.company, columns, db.providerConfigs)]
      : table === "provider_configs"
        ? db.providerConfigs
        : table === "company_secrets"
          ? db.secrets
          : [];
  return rows.filter((row: Record<string, unknown>) =>
    filters.every((filter) =>
      filter.kind === "eq"
        ? row[filter.column] === filter.value
        : filter.values.includes(row[filter.column]),
    ),
  );
}

/** يعيد البيانات، أو خطأ PostgREST بنص خام للجدول المعطّل عمداً. */
function outcome(db: FakeSenderDb, table: string, data: unknown) {
  return db.failingTable === table
    ? { data: null, error: { code: "57014", message: "canceling statement: raw detail" } }
    : { data, error: null };
}

/** يبني سلسلة استعلام وهمية لجدول واحد. */
function builder(db: FakeSenderDb, table: string) {
  const filters: Filter[] = [];
  let columns: string | undefined;
  const chain: Record<string, unknown> = {
    select: (requested?: string) => {
      columns = requested;
      return chain;
    },
    eq: (column: string, value: unknown) => {
      filters.push({ kind: "eq", column, value });
      return chain;
    },
    in: (column: string, values: unknown[]) => {
      filters.push({ kind: "in", column, values });
      return chain;
    },
    maybeSingle: () =>
      Promise.resolve(outcome(db, table, rowsFor(db, table, filters, columns)[0] ?? null)),
    then: (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(outcome(db, table, rowsFor(db, table, filters, columns))).then(onFulfilled),
  };
  return chain;
}

/** يبني بديل وحدة `@/company/companyClient.server` فوق الحالة المعطاة. */
export function fakeCompanyClientModule(db: FakeSenderDb, companyId: string) {
  const client = { from: (table: string) => builder(db, table) };
  return {
    companyClient: () => client,
    serverCompanyClient: (explicitCompanyId?: string) => ({
      companyId: explicitCompanyId ?? companyId,
      client,
    }),
  };
}
