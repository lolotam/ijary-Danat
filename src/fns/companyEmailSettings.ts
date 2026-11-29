import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireRequestCompany } from "@/company/requestCompany.server";
import {
  saveCompanyEmailSettingsForCompany,
  sendCompanyTestEmailForCompany,
} from "@/fns/companyEmailSettings.server";
import { requirePermission } from "@/fns/requirePermission";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { ALLOWED_SMTP_PORTS } from "@/lib/providers/smtpPorts";

/*
 * واجهة المتصفح لإعدادات إرسال البريد للشركة: مخطّطات التحقق ودوال الخادم.
 *
 * Keeps Zod schemas and `createServerFn` wrappers separate from `.server.ts` so
 * the browser bundle never imports encryption or `companyClient`.
 */

/** إصدار صف مزوّد خاص كما قُرئ، أو null إن لم يكن الصف موجوداً. */
const rowVersion = z.number().int().nonnegative().nullable();

/**
 * مراجعة إعدادات البريد التي بُني منها النموذج (`revision` في حالة المُرسِل).
 *
 * Required for every option, `platform` included, not optional: a save that
 * omits it must not skip the stale-form check, so a missing value fails
 * validation instead.
 */
const expectedRevision = z.object({
  option: z.enum(["platform", "resend", "smtp"]),
  resend: rowVersion,
  smtp: rowVersion,
});

/** مخطّط حفظ خيار إرسال البريد للشركة وبيانات اعتماده. */
export const saveCompanyEmailSettingsSchema = z.discriminatedUnion("option", [
  z.object({
    option: z.literal("platform"),
    expectedRevision,
  }),
  z.object({
    option: z.literal("resend"),
    fromEmail: z.string().trim().email(),
    apiKey: z.string().trim().optional(),
    webhookSecret: z.string().trim().optional(),
    expectedRevision,
  }),
  z.object({
    option: z.literal("smtp"),
    fromEmail: z.string().trim().email(),
    host: z.string().trim().min(1),
    port: z.coerce
      .number()
      .int()
      .refine((port) => (ALLOWED_SMTP_PORTS as readonly number[]).includes(port), {
        message: "SMTP_PORT_NOT_ALLOWED",
      }),
    user: z.string().trim().min(1),
    // Not trimmed: a password's edge spaces are part of the credential.
    password: z.string().optional(),
    expectedRevision,
  }),
]);

export type SaveCompanyEmailSettingsInput = z.infer<typeof saveCompanyEmailSettingsSchema>;

/** مخطّط إرسال بريد اختباري للشركة. */
export const sendCompanyTestEmailSchema = z.object({
  to: z.string().trim().email(),
});

export type SendCompanyTestEmailInput = z.infer<typeof sendCompanyTestEmailSchema>;

/**
 * يحفظ خيار إرسال البريد للشركة وأسراره المشفّرة في معاملة واحدة،
 * ويشترط صلاحيتَي التكاملات وإدارة المستخدمين (D1).
 */
export const saveCompanyEmailSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) => saveCompanyEmailSettingsSchema.parse(input))
  .handler(async ({ data, context }) => {
    await requirePermission(context, {
      code: "settings.integrations",
      attempted: "email_settings.update",
      refusal: "Forbidden: you do not have permission to update email settings.",
    });
    await requirePermission(context, {
      code: "users.update",
      attempted: "email_settings.update",
      refusal: "Forbidden: updating email settings also requires user management permission.",
    });
    return saveCompanyEmailSettingsForCompany(requireRequestCompany().id, context.userId, data);
  });

/**
 * يرسل رسالة اختبار عبر خيار البريد المحفوظ للشركة بحد أقصى 5 رسائل في الساعة.
 */
export const sendCompanyTestEmail = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) => sendCompanyTestEmailSchema.parse(input))
  .handler(async ({ data, context }) => {
    await requirePermission(context, {
      code: "settings.integrations",
      attempted: "email_settings.test",
      refusal: "Forbidden: you do not have permission to send a test email.",
    });
    // D1 parity with save: the test sends through the saved sender, which can
    // carry reset codes, so the same pair of permissions guards it.
    await requirePermission(context, {
      code: "users.update",
      attempted: "email_settings.test",
      refusal: "Forbidden: you do not have permission to send a test email.",
    });
    return sendCompanyTestEmailForCompany(requireRequestCompany().id, context.userId, data);
  });
