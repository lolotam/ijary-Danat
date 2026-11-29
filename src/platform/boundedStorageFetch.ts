import { COMPANY_DELETION_ATTEMPT_EXPIRED } from "@/platform/companyDeletionLease";

/**
 * طلبات تخزين محاولة حذف واحدة: دالة `fetch` محدودة بميزانية المحاولة، ومعرفة هل تأكد كل طلب حذف أرسلته.
 *
 * `fetch` is handed to a storage client made for the attempt. `close` stops
 * the budget timer and is called once the attempt is over.
 */
export interface BoundedStorageFetch {
  fetch: typeof fetch;
  allRemovalsConfirmed(): boolean;
  close(): void;
}

/**
 * هل الطلب طلب حذف ملفات، أي الطلب الوحيد الذي قد يظل يغيّر التخزين بعد أن يتوقف العميل عن انتظاره؟
 *
 * storage-js 2.117 sends `remove` as `DELETE /object/<bucket>` and `list` as
 * `POST /object/list/<bucket>`; only the first mutates Storage.
 */
function isRemoval(init: RequestInit | undefined): boolean {
  return (init?.method ?? "GET").toUpperCase() === "DELETE";
}

/**
 * يبني `fetch` لا يبدأ طلباً بعد `deadline` ويقطع أي طلب ما زال مفتوحاً عندها، ويعدّ طلبات الحذف التي لم تتأكد.
 *
 * Every request is bounded by the deadline. A removal is confirmed only by a
 * 2xx: a 4xx or 5xx may come from a gateway in front of Storage, and an
 * aborted or cut-off request proves nothing, so in each case Storage may
 * still be deleting and the attempt must stay open in the database. A
 * failed list or read changes no file, so it fails the operation without
 * keeping the attempt open. A request refused before it was sent is not
 * counted, since nothing reached Storage.
 */
export function createBoundedStorageFetch(
  deadline: number,
  baseFetch: typeof fetch = fetch,
): BoundedStorageFetch {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), Math.max(0, deadline - Date.now()));
  let unconfirmedRemovals = 0;

  const boundedFetch: typeof fetch = async (input, init) => {
    if (budget.signal.aborted || Date.now() >= deadline) {
      throw new Error(COMPANY_DELETION_ATTEMPT_EXPIRED);
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, budget.signal]) : budget.signal;
    const removal = isRemoval(init);
    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal });
    } catch (cause) {
      if (removal) unconfirmedRemovals += 1;
      throw cause;
    }
    if (removal && !response.ok) unconfirmedRemovals += 1;
    return response;
  };

  return {
    fetch: boundedFetch,
    allRemovalsConfirmed: () => unconfirmedRemovals === 0,
    close: () => clearTimeout(timer),
  };
}
