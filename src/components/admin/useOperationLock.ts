import { useCallback, useRef } from "react";

/** قفل عمليات بطاقة إعدادات البريد: بدء عملية وإنهاؤها. */
export interface OperationLock {
  /** يبدأ عملية إن لم تكن أخرى جارية، ويعيد رمزها أو null. */
  begin: () => number | null;
  /** ينهي العملية ذات الرمز المعطى إن كانت هي الجارية. */
  end: (operation: number) => void;
}

/**
 * يعيد قفلاً واحداً يمنع تداخل الحفظ وإعادة التحميل والبريد الاختباري في البطاقة.
 *
 * Save and reload both replace the form baseline and the revision, and a test
 * email reports on the saved settings, so only one of them runs at a time.
 * The lock lives in a ref, so a second start is refused before React has
 * re-rendered the disabled controls. The token makes `end` safe to call twice:
 * a stale release never frees a lock a later operation holds.
 */
export function useOperationLock(): OperationLock {
  const busyRef = useRef(false);
  const tokenRef = useRef(0);

  const begin = useCallback(() => {
    if (busyRef.current) return null;
    busyRef.current = true;
    tokenRef.current += 1;
    return tokenRef.current;
  }, []);

  const end = useCallback((operation: number) => {
    if (operation === tokenRef.current) busyRef.current = false;
  }, []);

  return { begin, end };
}
