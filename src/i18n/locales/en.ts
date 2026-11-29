import { contractBuilder } from "./en/contractBuilder";
import { admin } from "./en/admin";
import { users } from "./en/users";
import { documents } from "./en/documents";
import { invoices } from "./en/invoices";
import { notificationChannel } from "./en/notificationChannel";
import { landingSettings } from "./en/landingSettings";
import { audit } from "./en/audit";
import { jobs } from "./en/jobs";
import { publicPages } from "./en/publicPages";
import { passwordReset } from "./en/passwordReset";
import { modules } from "./en/modules";
import { platform } from "./en/platform";
import { platformCompanies } from "./en/platformCompanies";
import { platformCompaniesUi } from "./en/platformCompaniesUi";
import { subscriptions } from "./en/subscriptions";
import { platformBilling } from "./en/platformBilling";
import { gatewaySettingsUi } from "./en/gatewaySettingsUi";
import { suspended } from "./en/suspended";
import { limits } from "./en/limits";
import { gatewayLaunch } from "./en/gatewayLaunch";
import { integrationVisibility } from "./en/integrationVisibility";
import { limitsUi } from "./en/limitsUi";
import { platformOverview } from "./en/platformOverview";
import { platformOverviewUsage } from "./en/platformOverviewUsage";
import { importLimits } from "./en/importLimits";
import { platformDomains } from "./en/platformDomains";
import { emailSender } from "./en/emailSender";
import { platformEmail } from "./en/platformEmail";
import { whatsappSettings } from "./en/whatsappSettings";
import { supportSession } from "./en/supportSession";
import { marketing } from "./en/marketing";
import { deferred } from "./en/deferred";
import { account } from "./en/account";
import { forgotPassword } from "./en/forgotPassword";

/**
 * كتالوج الترجمة الإنجليزية — يجب أن يطابق مفاتيح `ar.ts` حرفياً.
 *
 * `dictionary.test.ts` fails the build on a key present in only one locale, so
 * add every key to both files in the same commit.
 *
 * Each module holds whole key namespaces and stays under the 500–600 line
 * ceiling; both locales use the same module names so a key's ar and en
 * entries are always found in files of the same name.
 */
export const en: Record<string, string> = {
  ...contractBuilder,
  ...admin,
  ...users,
  ...documents,
  ...invoices,
  ...notificationChannel,
  ...landingSettings,
  ...audit,
  ...jobs,
  ...publicPages,
  ...passwordReset,
  ...modules,
  ...platform,
  ...platformCompanies,
  ...platformCompaniesUi,
  ...subscriptions,
  ...platformBilling,
  ...gatewaySettingsUi,
  ...suspended,
  ...limits,
  ...gatewayLaunch,
  ...integrationVisibility,
  ...limitsUi,
  ...platformOverview,
  ...platformOverviewUsage,
  ...importLimits,
  ...platformDomains,
  ...emailSender,
  ...platformEmail,
  ...whatsappSettings,
  ...supportSession,
  ...marketing,
  ...deferred,
  ...account,
  ...forgotPassword,
};
