import { markNonRetryableQueryError } from "@/lib/queryRetry";

/**
 * استرداد موحّد لخطأ النطاق `PGRST103` (HTTP 416) في استعلامات PostgREST المرقمَة.
 *
 * Shared by every 50-row server-paged read (unit history, and the payments
 * pattern it mirrors from PR #36). When a caller lands on a page that starts
 * after the last row — the count shrank between requests — PostgREST answers
 * 416/PGRST103, and `@supabase/postgrest-js` returns `{ error, status }`
 * without throwing and leaves `count` null because `Content-Range` is only
 * parsed on OK responses. Coercing that to an empty page with a wrong count
 * would hide real rows, so the miss is answered by a `head: true` count read
 * with identical filters, and at most one re-issued ranged GET.
 */

/** شكل استجابة مُنشئ استعلام PostgREST الذي ينتظرها مسار الاسترداد. */
export interface PagedRangeResponse<Row> {
  data: Row[] | null;
  error: { message?: string; code?: string | null; status?: number | null } | null;
  count: number | null;
  status?: number;
}

/** نتيجة الاستعلام المرقمَة: صفوف الصفحة والعدّ الدقيق وهل عاد عبر الاسترداد. */
export interface PagedRangeResult<Row> {
  rows: Row[];
  count: number;
  recovered: boolean;
}

/** استعلام نطاقي جاهز للانتظار مع إمكانية تعطيل إعادة محاولة SDK الاختيارية. */
export type PagedRangeQuery<Row> = PromiseLike<PagedRangeResponse<Row>> & {
  retry?: (enabled: boolean) => PagedRangeQuery<Row>;
};

export interface PagedRangeQuerySpec<Row> {
  /** إزاحة بداية الصفحة المطلوبة؛ صفر يعني الصفحة الأولى فلا مدخل لخطأ نطاق. */
  from: number;
  /**
   * يبني استعلام الصفحة النطاقي بالمرشّحات والترتيب نفسها؛ يُستدعى مرة للقراءة
   * الأولى ومرة واحدة كحد أقصى لإعادة المحاولة بعد تأكيد العدّ.
   */
  buildRangeQuery: () => PagedRangeQuery<Row>;
  /** يبني استعلام عدّ الرؤوس `head: true` بالمرشّحات نفسها دون نطاق. */
  buildHeadQuery: () => PagedRangeQuery<Row>;
  /**
   * هل يُسمح بالاسترداد عبر `HEAD` ثم إعادة `GET` عند خطأ النطاق؟ القيمة
   * الافتراضية `true` للقوائم المرقّمة؛ وتمرّر مسارات الجلب الكامل
   * (`fetchAll` / التصدير) `false` كي يظهر `416` خطأً بدل لقطة ممزقة.
   *
   * Full-fetch loops walk offset chunks and sum their counts; stopping on a
   * recovered empty chunk there would return a torn partial snapshot as a
   * successful export, so those callers turn recovery off and let the 416 fail.
   */
  recoverRangeMiss?: boolean;
}

/**
 * يتحقق من أن العدد الدقيق رقم صحيح غير سالب.
 *
 * `null` and `undefined` must stay invalid: coercing a missing count to 0
 * would turn a failed lookup into a convincing empty page.
 */
export function isValidExactCount(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * يعطّل إعادة المحاولة الداخلية في SDK (`503`/`520`) لاستعلام واحد إن كانت مدعومة.
 *
 * Recovery requests must be bounded: the SDK's own retry would multiply them
 * on top of React Query's. The `typeof` check avoids a cast and keeps
 * hand-rolled test doubles without `retry` working.
 */
export function withoutSdkRetry<T extends { retry?: (enabled: boolean) => T }>(query: T): T {
  return typeof query.retry === "function" ? query.retry(false) : query;
}

/**
 * ينفّذ استعلاماً مرقمَاً مع استرداد العدّ الدقيق عند خطأ النطاق بعد الصفحة الأولى.
 *
 * - خارج الاسترداد: يُرمى الخطأ كما هو (بلا وسم) فتبقى إعادة المحاولة العابرة
 *   للقراءة الأولى، وتُرفض استجابة غير مصفوفة، ويُرفض عدّ دقيق مفقود أو غير
 *   صالح، ويُرفض العدّ المتناقض مع الصفوف المستلمة على أي صفحة
 *   (`res.data.length > 0 && res.count < from + res.data.length`) بدل إعادة عدد
 *   مضلّل، مع إبقاء الاستجابات الفارغة الصالحة عند تقليص العدّ (مثل
 *   `data: [], count: 40` عند `from = 50`) مقبولة.
 * - عند خطأ النطاق: إن كان `recoverRangeMiss: false` يُرمى خطأ النطاق كما هو
 *   بلا استعلام `HEAD`، كي تفشل مسارات الجلب الكامل والتصدير ظاهرةً بدل
 *   إيقافها بلقطة جزئية ممزقة. وإلا يُجرى استعلام `head` بنفس المرشّحات،
 *   وكل أخطاء ما بعده موسومة بـ `markNonRetryableQueryError` كي لا يضاعف
 *   `shouldRetryQuery` الطلبات بعد استنفاد مسار الاسترداد.
 * - `from >= exactCount`: الصفحة سقطت بتقليص البيانات فتُرجع صفحة فارغة بعددٍ صادق.
 * - إعادة الـ GET النطاقي واحدة فقط، ويُرفض إن ناقض العدّ أو عاد فارغاً وعلى العدّ صفوف.
 *
 * On the normal path the exact count must be a non-negative integer, and any
 * non-empty page whose exact count is smaller than the offset plus the rows
 * returned (`res.data.length > 0 && res.count < from + res.data.length`) is
 * rejected as contradictory — on every page, not only the first; a missing or
 * contradictory count is an anomaly, never coerced to zero. Empty responses
 * stay valid even when the count shrank below `from` (for example
 * `data: [], count: 40` at `from = 50`), because there are no rows to
 * contradict the count.
 * `recoverRangeMiss: false` is for offset loops (fetchAll and CSV exports):
 * there a recovered empty page would end the loop early and hand back a torn
 * partial snapshot as success, so the 416 must reject instead.
 */
export async function executePagedRangeQuery<Row>({
  from,
  buildRangeQuery,
  buildHeadQuery,
  recoverRangeMiss = true,
}: PagedRangeQuerySpec<Row>): Promise<PagedRangeResult<Row>> {
  const res = await buildRangeQuery();
  const isRangeMiss =
    from > 0 &&
    (res.status === 416 ||
      (typeof res.error === "object" &&
        res.error !== null &&
        ((res.error as { code?: unknown }).code === "PGRST103" ||
          (res.error as { status?: unknown }).status === 416)));
  if (!isRangeMiss) {
    if (res.error != null) throw res.error;
    if (!Array.isArray(res.data)) throw new Error("Unexpected empty paged query response");
    if (
      !isValidExactCount(res.count) ||
      (res.data.length > 0 && res.count < from + res.data.length)
    ) {
      throw new Error("Missing or inconsistent exact count in paged query response");
    }
    return { rows: res.data, count: res.count, recovered: false };
  }
  const rangeError =
    res.error ??
    Object.assign(new Error("Requested range not satisfiable"), { code: "PGRST103", status: 416 });
  if (!recoverRangeMiss) throw rangeError;
  const { error: countError, count: exactCount } = await withoutSdkRetry(buildHeadQuery());
  if (countError != null) throw markNonRetryableQueryError(countError);
  if (!isValidExactCount(exactCount)) throw markNonRetryableQueryError(rangeError);
  if (from >= exactCount) return { rows: [] as Row[], count: exactCount, recovered: true };
  const retry = await withoutSdkRetry(buildRangeQuery());
  if (retry.error != null) throw markNonRetryableQueryError(retry.error);
  if (!Array.isArray(retry.data)) {
    throw markNonRetryableQueryError(
      new Error("Unexpected empty paged query response on range retry"),
    );
  }
  const resolvedCount = isValidExactCount(retry.count) ? retry.count : exactCount;
  if (resolvedCount < from + retry.data.length) throw markNonRetryableQueryError(rangeError);
  if (retry.data.length === 0 && resolvedCount > from) {
    throw markNonRetryableQueryError(rangeError);
  }
  return { rows: retry.data, count: resolvedCount, recovered: true };
}
