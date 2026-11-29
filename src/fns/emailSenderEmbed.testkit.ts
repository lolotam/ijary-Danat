/*
 * تضمين صفوف المزوّدين في صف الشركة كما يطلبه `readSenderSettings`.
 *
 * Fakes of the company client attach the provider rows only when a select asks
 * for this exact embed, as PostgREST would; a dropped or misspelled hint then
 * returns a company with no rows and fails the sender tests. The SQL test pins
 * the foreign key name this hint relies on.
 */

/** اسم المفتاح الأجنبي الذي يربط صفوف المزوّدين بالشركة. */
export const PROVIDER_CONFIGS_COMPANY_FK = "provider_configs_company_id_fkey";

/** نص التضمين المطلوب في `select` على جدول الشركات. */
export const PROVIDER_CONFIGS_EMBED = `provider_configs!${PROVIDER_CONFIGS_COMPANY_FK}(*)`;

/** يضمّ صفوف المزوّدين إلى صف الشركة إن طلبها الاستعلام بالتضمين نفسه فقط. */
export function withEmbeddedProviders<Row extends object>(
  company: Row,
  columns: string | undefined,
  providers: unknown[],
): Row | (Row & { provider_configs: unknown[] }) {
  return columns?.includes(PROVIDER_CONFIGS_EMBED)
    ? { ...company, provider_configs: providers }
    : company;
}
