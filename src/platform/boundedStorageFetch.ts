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
 * حالات 4xx التي قد تصدر عن بوابة أو وسيط لا عن خدمة التخزين نفسها.
 *
 * 408 (timeout), 425 (too early) and 429 (rate limit) are what Kong, a load
 * balancer or Cloudflare answer without the request reaching Storage, or
 * while Storage may still act on it.
 */
const GATEWAY_CLIENT_ERRORS = new Set([408, 425, 429]);

/**
 * هل الرد حاسم من خدمة التخزين نفسها، فيثبت أنها انتهت من الطلب؟
 *
 * Only a 2xx, or a 4xx that Storage itself sent, says the backend finished:
 * a 5xx (502/503/504 included) may come from a gateway while Storage is still
 * working. Kong marks a response it generated itself, not proxied, with
 * `X-Kong-Response-Latency`, so such a 4xx is not taken as Storage's.
 */
function isDefinitiveStorageResponse(response: Response): boolean {
  if (response.status >= 200 && response.status < 300) return true;
  if (response.status < 400 || response.status >= 500) return false;
  return (
    !GATEWAY_CLIENT_ERRORS.has(response.status) && !response.headers.has("x-kong-response-latency")
  );
}

/**
 * يبني `fetch` لا يبدأ طلباً بعد `deadline` ويقطع أي طلب ما زال مفتوحاً عندها، ويعدّ الطلبات التي لم يصلها رد حاسم.
 *
 * A request counts as answered only once Storage itself gave a definitive
 * response (`isDefinitiveStorageResponse`). A request that failed without
 * one (aborted at the deadline, cut off by the network, or answered by a
 * gateway) proves nothing about what the storage backend went on to do, so
 * the attempt must stay open in the database; a request refused before it
 * was sent is not counted, since nothing reached the backend.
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
    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal });
    } catch (cause) {
      unanswered += 1;
      throw cause;
    }
    if (!isDefinitiveStorageResponse(response)) unanswered += 1;
    return response;
  };

  return {
    fetch: boundedFetch,
    allRequestsAnswered: () => unanswered === 0,
    close: () => clearTimeout(timer),
  };
}
