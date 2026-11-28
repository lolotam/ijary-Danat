/**
 * منافذ SMTP المعيارية الوحيدة المسموح بها لخادم بريد تكتبه الشركة.
 *
 * Browser-safe so the settings form and its Zod schema share the list with the
 * server-side host guard (`smtpHostGuard.server.ts`); anything else (6379,
 * 5432, 80…) would let the "SMTP" setting probe other internal services.
 */
export const ALLOWED_SMTP_PORTS = [25, 465, 587, 2525] as const;
