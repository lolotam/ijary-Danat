import type { GatewayProvider } from "@/gateways/types";
import type {
  NotificationProvider,
  WhatsappConnectionMethod,
} from "@/integrations/supabase/database.types";

/**
 * مفاتيح التكاملات القابلة للإظهار والإخفاء على مستوى المنصة.
 *
 * Platform default email (`email_sending_option = 'platform'`) is intentionally
 * excluded because every company relies on it as the fallback sender.
 */
export const INTEGRATION_KEYS = [
  "gmail",
  "myfatoorah",
  "tap",
  "upayments",
  "whatsapp_evolution",
  "whatsapp_cloud_api",
  "twilio",
  "postora",
  "email_resend",
  "email_smtp",
] as const;

/** نوع مفتاح التكامل المعتمد في كتالوج المنصة. */
export type IntegrationKey = (typeof INTEGRATION_KEYS)[number];

/** مجموعات التكاملات للعرض المنظّم في لوحة مشرف المنصة. */
export const INTEGRATION_GROUPS = ["email", "whatsapp", "payments", "inbox"] as const;

/** نوع مجموعة التكامل. */
export type IntegrationGroup = (typeof INTEGRATION_GROUPS)[number];

/** البيانات الوصفية لكل تكامل في الكتالوج المشترك. */
export interface IntegrationMetadata {
  key: IntegrationKey;
  labelKey: string;
  iconName: string;
  group: IntegrationGroup;
}

/**
 * الكتالوج الموحّد للتكاملات: يربط كل مفتاح باسمه المترجم، وأيقونته، ومجموعته.
 */
export const INTEGRATION_CATALOG: Record<IntegrationKey, IntegrationMetadata> = {
  gmail: {
    key: "gmail",
    labelKey: "integrationVisibility.items.gmail",
    iconName: "Mail",
    group: "inbox",
  },
  myfatoorah: {
    key: "myfatoorah",
    labelKey: "integrationVisibility.items.myfatoorah",
    iconName: "CreditCard",
    group: "payments",
  },
  tap: {
    key: "tap",
    labelKey: "integrationVisibility.items.tap",
    iconName: "CreditCard",
    group: "payments",
  },
  upayments: {
    key: "upayments",
    labelKey: "integrationVisibility.items.upayments",
    iconName: "CreditCard",
    group: "payments",
  },
  whatsapp_evolution: {
    key: "whatsapp_evolution",
    labelKey: "integrationVisibility.items.whatsapp_evolution",
    iconName: "QrCode",
    group: "whatsapp",
  },
  whatsapp_cloud_api: {
    key: "whatsapp_cloud_api",
    labelKey: "integrationVisibility.items.whatsapp_cloud_api",
    iconName: "MessageCircle",
    group: "whatsapp",
  },
  twilio: {
    key: "twilio",
    labelKey: "integrationVisibility.items.twilio",
    iconName: "MessageSquare",
    group: "whatsapp",
  },
  postora: {
    key: "postora",
    labelKey: "integrationVisibility.items.postora",
    iconName: "Send",
    group: "whatsapp",
  },
  email_resend: {
    key: "email_resend",
    labelKey: "integrationVisibility.items.email_resend",
    iconName: "AtSign",
    group: "email",
  },
  email_smtp: {
    key: "email_smtp",
    labelKey: "integrationVisibility.items.email_smtp",
    iconName: "Server",
    group: "email",
  },
};

const PROVIDER_CONFIG_MAP: Record<NotificationProvider, IntegrationKey> = {
  smtp: "email_smtp",
  resend: "email_resend",
  evolution_api: "whatsapp_evolution",
  whatsapp_cloud_api: "whatsapp_cloud_api",
  twilio: "twilio",
  postora: "postora",
};

const GATEWAY_MAP: Record<GatewayProvider, IntegrationKey> = {
  myfatoorah: "myfatoorah",
  tap: "tap",
  upayments: "upayments",
};

const WHATSAPP_METHOD_MAP: Record<WhatsappConnectionMethod, IntegrationKey> = {
  evolution_qr: "whatsapp_evolution",
  cloud_api: "whatsapp_cloud_api",
  cloud_coexistence: "whatsapp_cloud_api",
};

/**
 * يحوّل نوع مزوّد الإشعارات في `provider_configs` إلى مفتاح التكامل المقابل في المنصة.
 */
export function integrationKeyForProviderConfig(provider: NotificationProvider): IntegrationKey {
  return PROVIDER_CONFIG_MAP[provider];
}

/**
 * يحوّل مزوّد بوابة الدفع في `gateway_connections` إلى مفتاح التكامل المقابل في المنصة.
 */
export function integrationKeyForGateway(provider: GatewayProvider): IntegrationKey {
  return GATEWAY_MAP[provider];
}

/**
 * يحوّل طريقة ربط واتساب في `whatsapp_connections` إلى مفتاح التكامل المقابل في المنصة.
 */
export function integrationKeyForWhatsappMethod(method: WhatsappConnectionMethod): IntegrationKey {
  return WHATSAPP_METHOD_MAP[method];
}

/**
 * يتحقق مما إذا كانت السلسلة النصية مفتاح تكامل صالحاً ضمن الكتالوج.
 */
export function isIntegrationKey(value: string): value is IntegrationKey {
  return (INTEGRATION_KEYS as readonly string[]).includes(value);
}
