import {
  makeTarget,
  type CompanyTableTarget,
  type SeededCompanyIds,
} from "@/db/isolation/seedGraphHelpers";

/**
 * يبني أهداف مصفوفة العزل لجداول المحتوى المنشور واستفسارات الشركة.
 *
 * Landing pages, notifications, e-mail records and the inquiries a company
 * receives all change together when it publishes something, so they share one
 * builder instead of growing the main list of company tables.
 */
export function buildContentMatrixTargets(
  cid: string,
  adminId: string,
  ids: SeededCompanyIds,
): CompanyTableTarget[] {
  return [
    makeTarget("contact_inquiries", "id", ids.contactInquiryId, "subject", "mutated", (t) => ({
      values: { name: t, email: `${t}@example.com`, message: "hi" },
    })),
    makeTarget("email_signatures", "id", ids.emailSigId, "name", "mutated", (t) => ({
      values: { admin_id: adminId, name: `Sig-x-${t}` },
    })),
    makeTarget("email_webhook_events", "id", ids.emailWebhookId, "event_type", "mutated", () => ({
      values: { provider: "resend", event_type: "bounced" },
      casts: { provider: "public.notification_providers" },
    })),
    makeTarget(
      "generated_reports",
      "id",
      ids.generatedReportId,
      "html_content",
      "<p>x</p>",
      () => ({
        values: { html_content: "<p>cross</p>" },
      }),
    ),
    makeTarget("gmail_connections", "id", ids.gmailConnectionId, "scope", "mutated", (t) => ({
      values: { email_address: `gx-${t}@example.com`, refresh_token: "enc" },
    })),
    makeTarget("gmail_messages", "id", ids.gmailMessageId, "subject", "mutated", (t) => ({
      values: {
        message_id: `gmx-${t}`,
        from_address: "a@example.com",
        received_at: "2026-01-01T00:00:00Z",
      },
    })),
    makeTarget("landing_carousel_slides", "id", ids.landingSlideId, "title_en", "mutated", (t) => ({
      values: { media_id: ids.mediaId, title_ar: t, title_en: t },
    })),
    makeTarget("landing_media", "id", ids.mediaId, "alt_en", "mutated", (t) => ({
      values: {
        storage_path: `companies/${cid}/landing/x-${t}.jpg`,
        mime_type: "image/jpeg",
        category: "gallery",
      },
    })),
    makeTarget("landing_page_sections", "id", ids.landingSectionId, "enabled", false, (t) => ({
      values: { section_key: `sec-x-${t}`, enabled: false },
    })),
    makeTarget(
      "landing_page_settings",
      "id",
      ids.landingSettingsId,
      "hero_title",
      "mutated",
      () => ({
        values: {
          locale: "en",
          hero_title: "x",
          hero_subtitle: "x",
          about_title: "x",
          about_body: "x",
          leasing_title: "x",
          leasing_body: "x",
        },
      }),
    ),
    makeTarget("leasing_inquiries", "id", ids.leasingInquiryId, "status", "contacted", (t) => ({
      values: { name: t, phone: "50000001", email: `${t}@example.com` },
    })),
    makeTarget("notification_templates", "id", ids.templateId, "subject_en", "mutated", (t) => ({
      values: { code: `tpl_x_${t}`, type: "manual_message", channel: "email" },
      casts: { type: "public.notification_types", channel: "public.notification_channels" },
    })),
    makeTarget("notifications", "id", ids.notificationId, "subject", "mutated", () => ({
      values: { type: "manual_message", channel: "email" },
      casts: { type: "public.notification_types", channel: "public.notification_channels" },
    })),
    makeTarget(
      "provider_configs",
      "id",
      ids.providerConfigId,
      "from_email",
      "x@example.com",
      () => ({
        values: { provider: "smtp", is_enabled: false, config: {} },
        casts: { provider: "public.notification_providers", config: "jsonb" },
      }),
    ),
    makeTarget("report_schedules", "id", ids.reportScheduleId, "name_en", "mutated", (t) => ({
      values: {
        code: `RS-x-${t}`,
        frequency: "daily",
        recipients: JSON.stringify(["a@example.com"]),
      },
      casts: { recipients: "jsonb" },
    })),
  ];
}
