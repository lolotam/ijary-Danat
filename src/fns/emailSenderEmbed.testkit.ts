/*
 * تضمين صفوف المزوّدين في صف الشركة كما يطلبه `readSenderSettings`.
 *
 * Fakes of the company client attach the provider rows only when a select asks
 * for this exact, unaliased embed, as PostgREST would; a dropped or misspelled hint then
 * returns a company with no rows and fails the sender tests. The SQL test pins
 * the foreign key name this hint relies on.
 */

/** اسم المفتاح الأجنبي الذي يربط صفوف المزوّدين بالشركة. */
export const PROVIDER_CONFIGS_COMPANY_FK = "provider_configs_company_id_fkey";

/** نص التضمين المطلوب في `select` على جدول الشركات. */
export const PROVIDER_CONFIGS_EMBED = `provider_configs!${PROVIDER_CONFIGS_COMPANY_FK}(*)`;

/**
 * يقسّم نص `select` إلى عناصره العليا، متجاهلاً الفواصل داخل الأقواس والأسماء المقتبسة.
 *
 * An embed's own column list is nested in parentheses, so only commas at
 * depth zero separate select items. A double-quoted identifier may itself
 * hold parentheses or commas, so nothing inside quotes counts; PostgREST
 * reads a backslash inside quotes as escaping the next character.
 */
function topLevelSelectItems(columns: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let current = "";
  for (const char of columns) {
    if (escaped) {
      escaped = false;
      current += char;
      continue;
    }
    if (quoted && char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
    if (!quoted && char === "(") depth += 1;
    if (!quoted && char === ")") depth -= 1;
    if (!quoted && char === "," && depth === 0) {
      items.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  items.push(current.trim());
  return items;
}

/** يتحقق أن `select` يطلب التضمين بلا اسم بديل، فيعود تحت المفتاح `provider_configs`. */
export function requestsProviderEmbed(columns: string | undefined): boolean {
  return columns !== undefined && topLevelSelectItems(columns).includes(PROVIDER_CONFIGS_EMBED);
}

/** يضمّ صفوف المزوّدين إلى صف الشركة إن طلبها الاستعلام بالتضمين نفسه فقط. */
export function withEmbeddedProviders<Row extends object>(
  company: Row,
  columns: string | undefined,
  providers: unknown[],
): Row | (Row & { provider_configs: unknown[] }) {
  return requestsProviderEmbed(columns) ? { ...company, provider_configs: providers } : company;
}
