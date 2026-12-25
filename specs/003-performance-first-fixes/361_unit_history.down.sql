-- تراجع عن الترحيل 361 (spec 003 PR C): يزيل هذا الملف فقط الكائنات الثلاثة
-- التي أضافها الترحيل 361 — الدالة public.unit_payments(uuid) والفهرسين
-- الجزئيين invoice_items_company_unit_invoice_idx و payments_company_unit_idx —
-- دون أي cascade. لا يمسّ الدالة أي جدول أو سياسة أو امتياز قائم، ولا يعيد
-- بناء فهارس قديمة.
--
-- شرط الترتيب قبل الاسترجاع: يجب أن تكون حزمة الواجهة التي تستدعي
-- `public.unit_payments` قد أُزيلت أو استُبدلت أولاً، وإلا فشلت طلبات صفحة
-- الوحدة الجديدة برسالة "function does not exist" (PGRST202). لا حاجة لسحب
-- الامتيازات صراحة لأن DROP FUNCTION يزيلها مع الدالة.
--
-- شروط الاسترجاع (جميعها لازم قبل التطبيق):
-- 1. موافقة المالك الصريحة في لحظة التنفيذ نفسها.
-- 2. نسخة pg_dump حديثة نُفِّذ التحقق منها بنجاح.
-- 3. مطابقة مجاميع SHA-256 للملفات المراجَعة مع بايتات الخادم قبل الاستخدام.
-- 4. تطبيق هذا الملف المراجَع وحده عبر psql -v ON_ERROR_STOP=1.
-- 5. بعد نجاح التطبيق يُرسل `notify pgrst, 'reload schema';` ثم يُتحقق في
--    الكتالوج من غياب الدالة والفهرسين، ومن بقاء امتيازات الدوال والسياسات
--    السابقة دون تغيير، قبل الإعلان عن نجاح الاسترجاع.
--
-- تنبيه: إسقاط الفهرس يأخذ قفلًا حصريًا على الجدول وقد يحجب الكتابة حتى
-- يكتمل، وكذلك إسقاطهما يعيد مسح الجداول الكاملة لاستعلامات تاريخ الوحدة في
-- أي حزمة لاحقة. Drop an index takes an ACCESS EXCLUSIVE lock and may block
-- writes until it completes.
--
-- English — prerequisites (all mandatory before applying): 1. the owner's
-- explicit approval at the moment of execution; 2. a fresh, verified pg_dump;
-- 3. reviewed files' SHA-256 checksums matched against the exact server bytes;
-- 4. only this reviewed file applied via psql -v ON_ERROR_STOP=1; 5. after
-- success send `notify pgrst, 'reload schema';` and verify in the catalog
-- that the function and both indexes are gone and prior function grants and
-- policies are untouched. Ordering prerequisite: deploy and verify the UI
-- revert and drain every `unit_payments` RPC client first, or the unit page's
-- requests fail with PGRST202. Dropping either index can block writes on its
-- table for the duration of the drop; removal also restores full-table scans
-- for unit-history queries.
--
-- هذا الملف خارج db/migrations/ ولا يدخل تسلسل الترحيلات؛ لا يُطبَّق إلا
-- يدوياً بعد المراجعة وداخل إجراء الاسترجاع المعتمد في deploy/ijary/README.md.

begin;

drop function if exists public.unit_payments(uuid);
drop index if exists public.payments_company_unit_idx;
drop index if exists public.invoice_items_company_unit_invoice_idx;

commit;

notify pgrst, 'reload schema';
