import { vi } from "vitest";

/**
 * أدوات اختبار مشتركة لعمليات دورة حياة الشركة: ثوابت، و RPC وهمي، وتخزين وهمي.
 *
 * `vi.mock` is hoisted per test file, so each file keeps its own
 * `vi.hoisted` mocks and passes them to `lifecycleFakes`.
 */

export const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
export const COMPANY_ID = "aaaaaaaa-2222-4222-8222-222222222222";
export const NOW = "2026-02-01T00:00:00.000Z";

/** ردّ دالة بدء الحذف أو إلغائه حين تنجح. */
export const BEGUN = {
  data: { company_id: COMPANY_ID, deletion_started_at: NOW, deletion_attempt_at: NOW },
  error: null,
};

/** ردّ دالة إغلاق محاولة الحذف حين تغلقها. */
export const ENDED = { data: true, error: null };

/** نتيجة استدعاء RPC وهمي. */
export type RpcResult = { data: unknown; error: { message: string } | null };

/** الدوال الوهمية التي يستبدل بها ملف الاختبار العملاء والطلب. */
export interface LifecycleMocks {
  createClient: ReturnType<typeof vi.fn>;
  callerRpc: ReturnType<typeof vi.fn>;
  getRequest: ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  rpc: ReturnType<typeof vi.fn>;
  storageFrom: ReturnType<typeof vi.fn>;
  serviceStorage: ReturnType<typeof vi.fn>;
}

/** عملية تخزين سجّلها التخزين الوهمي. */
export interface StorageCall {
  bucket: string;
  method: "list" | "remove";
  arg: unknown;
}

/**
 * يبني أدوات تثبيت الردود الوهمية فوق دوال ملف الاختبار.
 */
export function lifecycleFakes(mocks: LifecycleMocks) {
  /** يجهّز طلباً لمشرف منصة بـ aal2 وعميلاً يجيب فحص الصلاحية بنعم. */
  function primeSignedInAdmin(): void {
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
    const token = `header.${Buffer.from(
      JSON.stringify({ sub: ADMIN_ID, aal: "aal2" }),
      "utf8",
    ).toString("base64url")}.signature`;
    mocks.getRequest.mockReturnValue({
      headers: {
        get: (name: string) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
      },
    });
    mocks.createClient.mockReturnValue({ rpc: mocks.callerRpc });
    mocks.callerRpc.mockResolvedValue({ data: true, error: null });
    mocks.serviceStorage.mockImplementation(() => ({ from: mocks.storageFrom }));
  }

  /**
   * يثبّت RPC وهمياً يجيب كل دالة باسمها، ويسجّل ترتيب الاستدعاءات.
   *
   * A function with no answer fails the test loudly instead of returning
   * `undefined`, so an unexpected database call cannot pass unnoticed.
   */
  function installRpc(answers: Record<string, RpcResult>, order: string[] = []): void {
    mocks.rpc.mockImplementation(async (name: string) => {
      order.push(`rpc:${name}`);
      const answer = answers[name];
      if (!answer) throw new Error(`unexpected rpc ${name}`);
      return answer;
    });
  }

  /** يثبّت قراءة صف الشركة (الحالة وعلامة الحذف) كما تقرؤه منطقة الحذف. */
  function installCompanyRow(row: Record<string, unknown> | null): void {
    mocks.from.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.select = vi.fn(() => chain);
      chain.eq = vi.fn(() => chain);
      chain.maybeSingle = vi.fn(async () => ({ data: row, error: null }));
      return chain;
    });
  }

  /**
   * يثبّت تخزيناً وهمياً: ملف واحد تحت مجلد الشركة بالحروف الصغيرة في كل حاوية.
   *
   * Buckets in `failingBuckets` answer their remove with an error whose text
   * must never reach a log. Removes are appended to `order`, beside the RPCs.
   */
  function installFakeStorage(failingBuckets: readonly string[] = [], order: string[] = []) {
    const calls: StorageCall[] = [];
    mocks.storageFrom.mockImplementation((bucket: string) => ({
      list: vi.fn(async (folder: string) => {
        calls.push({ bucket, method: "list", arg: folder });
        return {
          data: folder === `companies/${COMPANY_ID}` ? [{ id: "file-1", name: "logo.png" }] : [],
          error: null,
        };
      }),
      remove: vi.fn(async (paths: string[]) => {
        calls.push({ bucket, method: "remove", arg: paths });
        order.push(`remove:${bucket}`);
        return {
          data: [],
          error: failingBuckets.includes(bucket) ? { message: "signed-url secret" } : null,
        };
      }),
    }));
    return calls;
  }

  return { primeSignedInAdmin, installRpc, installCompanyRow, installFakeStorage };
}
