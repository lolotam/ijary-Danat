import { COMPANY_DELETION_ATTEMPT_EXPIRED } from "@/platform/companyDeletionLease";

/**
 * طلبات تخزين محاولة حذف واحدة: دالة `fetch` محدودة بميزانية المحاولة، ومعرفة هل أجاب الخادم عن كل طلب.
 *
 * `fetch` is handed to a storage client made for the attempt. `close` stops
 * the budget timer and is called once the attempt is over.
 */
export interface BoundedStorageFetch {
  fetch: typeof fetch;
  allRequestsAnswered(): boolean;
  close(): void;
}

/**
 * يبني `fetch` لا يبدأ طلباً بعد `deadline` ويقطع أي طلب ما زال مفتوحاً عندها، ويعدّ الطلبات التي لم يصلها رد.
 *
 * A request counts as answered once the storage server sent a response,
 * success or error. A request that failed without one (aborted at the
 * deadline, or cut off by the network) proves nothing about what the storage
 * backend went on to do, so the attempt must stay open in the database; a
 * request refused before it was sent is not counted, since nothing reached
 * the backend.
 */
export function createBoundedStorageFetch(
  deadline: number,
  baseFetch: typeof fetch = fetch,
): BoundedStorageFetch {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), Math.max(0, deadline - Date.now()));
  let unanswered = 0;

  const boundedFetch: typeof fetch = async (input, init) => {
    if (budget.signal.aborted || Date.now() >= deadline) {
      throw new Error(COMPANY_DELETION_ATTEMPT_EXPIRED);
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, budget.signal]) : budget.signal;
    try {
      return await baseFetch(input, { ...init, signal });
    } catch (cause) {
      unanswered += 1;
      throw cause;
    }
  };

  return {
    fetch: boundedFetch,
    allRequestsAnswered: () => unanswered === 0,
    close: () => clearTimeout(timer),
  };
}
