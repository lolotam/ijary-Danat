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
 * `POST /object/list/<bucket>`; only the first mutates Storage. Its
 * `_handleRequest` calls `fetcher(url, { method, ... })` with a URL string,
 * and supabase-js 2.117 `fetchWithAuth` passes `(input, { ...init, headers })`
 * on unchanged, so today the method is always in `init`. A `Request` input is
 * still read, as `fetch` reads it, so a client change cannot hide a removal.
 */
function isRemoval(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  return method.toUpperCase() === "DELETE";
}

/**
 * يبني `fetch` لا يبدأ طلباً بعد `deadline` ويقطع أي طلب ما زال مفتوحاً عندها، ويعدّ طلبات الحذف التي لم تتأكد.
 *
 * Every request is bounded by the deadline. A removal is confirmed only by a
 * 2xx: a 4xx or 5xx may come from a gateway in front of Storage, and an
 * aborted or cut-off request proves nothing. A removal is sent with
 * `redirect: "manual"`: a followed redirect would turn the DELETE into a GET
 * whose 2xx says nothing about the files, so a 3xx counts as unconfirmed
 * and fails the cleanup. In each of these cases Storage may
 * still be deleting and the attempt must stay open in the database. A
 * failed list or read changes no file, so it fails the operation without
 * keeping the attempt open. A request refused before it was sent is not
 * counted, since nothing reached Storage; that includes a caller signal
 * already aborted before dispatch. The caller's own signal, from `init` or,
 * only when `init.signal` is undefined, from a `Request` input (as `fetch`
 * reads it), still cancels the request: the budget signal is added to it,
 * never put in its place. An explicit `init.signal: null` leaves the budget
 * signal alone.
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
    // `fetch` reads the Request's signal only when `init.signal` is undefined;
    // an explicit `null` there drops it, so only the budget applies.
    const callerSignal =
      init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : null;
    // Already cancelled: never sent, so nothing reached Storage to confirm.
    if (callerSignal?.aborted) throw callerSignal.reason;
    const signal = callerSignal ? AbortSignal.any([callerSignal, budget.signal]) : budget.signal;
    const removal = isRemoval(input, init);
    let response: Response;
    try {
      response = await baseFetch(input, {
        ...init,
        signal,
        ...(removal ? { redirect: "manual" } : {}),
      });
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
