import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { companyClient } from "@/company/companyClient.server";
import { requireRequestCompany } from "@/company/requestCompany.server";
import { assertNotSupportSession, isSupportSession } from "@/company/supportSessionGuard";
import { requirePermission, type PermissionContext } from "@/fns/requirePermission";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type {
  Database,
  WhatsappConnectionMethod,
  WhatsappConnectionRow,
  WhatsappConnectionStatus,
} from "@/integrations/supabase/database.types";
import {
  completeEmbeddedSignup,
  getEmbeddedSignupConfig,
  saveCloudCredentials,
  type EmbeddedSignupPublicConfig,
} from "@/whatsapp/embeddedSignup";
import {
  ensureEvolutionInstance,
  fetchEvolutionQr,
  logoutEvolutionInstance,
} from "@/whatsapp/evolutionInstance";

/*
 * دوال إعدادات واتساب للشركة: قراءة الحالة الحالية، بدء الاقتران برمز QR،
 * فصل الاتصال، وتبديل طريقة الربط النشطة.
 *
 * All reads and writes go through `companyClient(companyId)` (`company_service`
 * role). Mutating functions reject support impersonation sessions first (T181),
 * and `lastQr` is returned only while `status === "pairing"`.
 */

const WHATSAPP_METHODS = ["evolution_qr", "cloud_api", "cloud_coexistence"] as const;
const ONE_ACTIVE_CONNECTION_CONSTRAINT = "whatsapp_connections_one_active_per_company";
const MANAGE_WHATSAPP_PERMISSION_REFUSAL =
  "You do not have permission to manage the WhatsApp connection.";

const methodSchema = z.object({
  method: z.enum(WHATSAPP_METHODS),
});

const optionalMethodSchema = z
  .object({
    method: z.enum(WHATSAPP_METHODS).optional(),
  })
  .optional();

/** ملخص اتصال واتساب الآمن للعرض في واجهة الإعدادات (دون أسرار). */
export interface WhatsappConnectionSummary {
  id: string;
  method: WhatsappConnectionMethod;
  isActive: boolean;
  status: WhatsappConnectionStatus;
  connectedNumber: string | null;
  lastSeenAt: string | null;
  connectedAt: string | null;
  lastError: string | null;
  lastQr: string | null;
}

/** استجابة حالة واتساب للشركة: الاتصال النشط وقائمة الطرق المتاحة. */
export interface WhatsappSettingsStatus {
  active: WhatsappConnectionSummary | null;
  connections: WhatsappConnectionSummary[];
}

/**
 * يتحقق من صلاحية إدارة التكاملات للمستخدم ويسجّل الرفض عند انعدامها.
 */
async function assertCanManageIntegrations(
  context: PermissionContext,
  attempted: string,
  refusal: string,
): Promise<void> {
  await requirePermission(context, {
    code: "settings.integrations",
    attempted,
    refusal,
  });
}

/**
 * يتحقق من امتلاك المستخدم صلاحيتَي التكاملات وإدارة المستخدمين لإدارة جلسة Evolution واتساب.
 *
 * D1: staff reset codes are delivered through the company's paired Evolution
 * WhatsApp account, so whoever can pair or manage that session (or point the
 * `evolution_api` provider elsewhere) can intercept every reset code.
 */
async function assertCanManageEvolutionSession(
  context: PermissionContext,
  attempted: string,
  refusal: string,
): Promise<void> {
  await assertCanManageIntegrations(context, attempted, refusal);
  await requirePermission(context, {
    code: "users.update",
    attempted,
    refusal,
  });
}

/**
 * يتحقق من صلاحية المستخدم لتفعيل أو استبدال طريقة اتصال واتساب النشطة للشركة،
 * ويعيد `true` إذا استوفى فحص D1 (`users.update`) أو `false` إذا اكتفى بصلاحية التكاملات فقط.
 *
 * D1: switching onto or off an active `evolution_qr` session affects the
 * channel that carries staff reset codes, so either direction requires
 * `users.update` in addition to `settings.integrations`; fails closed on DB read error.
 */
async function assertCanReplaceActiveMethod(
  context: PermissionContext,
  targetMethod: WhatsappConnectionMethod,
  attempted: string,
  refusal: string,
): Promise<boolean> {
  if (targetMethod === "evolution_qr") {
    await assertCanManageEvolutionSession(context, attempted, refusal);
    return true;
  }

  const companyId = requireRequestCompany().id;
  const db = companyClient(companyId);
  const { data: activeRow, error } = await db
    .from("whatsapp_connections")
    .select("method")
    .eq("is_active", true)
    .maybeSingle();

  if (error) {
    throw new Error("Failed to load active WhatsApp connection.");
  }

  if (activeRow?.method === "evolution_qr") {
    await assertCanManageEvolutionSession(context, attempted, refusal);
    return true;
  }

  await assertCanManageIntegrations(context, attempted, refusal);
  return false;
}

/**
 * يحوّل صف `whatsapp_connections` إلى ملخص آمن؛ يُظهر `lastQr` أثناء الاقتران فقط ولمن يملك صلاحية العرض.
 */
function toSummary(row: WhatsappConnectionRow, includeQr = true): WhatsappConnectionSummary {
  return {
    id: row.id,
    method: row.method,
    isActive: row.is_active,
    status: row.status,
    connectedNumber: row.connected_number,
    lastSeenAt: row.last_seen_at,
    connectedAt: row.connected_at,
    lastError: row.last_error,
    lastQr: includeQr && row.status === "pairing" ? row.last_qr : null,
  };
}

/**
 * يعطّل أي طريقة واتساب نشطة أخرى للشركة قبل تفعيل الطريقة المختارة
 * التزاماً بفهرس التفرد `whatsapp_connections_one_active_per_company`،
 * ويعيد تفعيلها يدوياً إذا فشل التفعيل حتى لا تبقى الشركة بلا قناة نشطة.
 *
 * Two separate statements run with no transaction across PostgREST calls, so a
 * failed activation rolls the deactivation back by hand (best-effort) before
 * rethrowing the original mapped error.
 * When `mayReplaceEvolution` is false, `evolution_qr` is excluded from the
 * deactivate update so a race between the permission check and the write cannot
 * switch Evolution off (D1). Any violation of the one-active unique index
 * during activation — whether from an active Evolution row or a concurrent
 * activation — maps to a conflict error telling the caller to reload.
 */
async function activateConnectionRow(
  db: SupabaseClient<Database>,
  connectionId: string,
  mayReplaceEvolution: boolean,
): Promise<WhatsappConnectionRow> {
  let deactivateQuery = db
    .from("whatsapp_connections")
    .update({ is_active: false })
    .eq("is_active", true)
    .neq("id", connectionId);

  if (!mayReplaceEvolution) {
    deactivateQuery = deactivateQuery.neq("method", "evolution_qr");
  }

  const { data: deactivated, error: deactivateError } = await deactivateQuery.select("id");

  if (deactivateError) {
    throw new Error(`Failed to deactivate previous WhatsApp method: ${deactivateError.message}`);
  }

  const { data: activated, error: activateError } = await db
    .from("whatsapp_connections")
    .update({ is_active: true })
    .eq("id", connectionId)
    .select("*")
    .single();

  if (activateError) {
    const deactivatedIds = (deactivated ?? []).map((row) => row.id);
    if (deactivatedIds.length > 0) {
      const { error: restoreError } = await db
        .from("whatsapp_connections")
        .update({ is_active: true })
        .in("id", deactivatedIds);
      if (restoreError) {
        console.error(
          "[whatsappSettings] failed to restore previous WhatsApp method after a failed activation",
          { connectionIds: deactivatedIds },
        );
      }
    }
    if (activateError.message.includes(ONE_ACTIVE_CONNECTION_CONSTRAINT)) {
      throw new Error(
        "WHATSAPP_ACTIVE_METHOD_CHANGED: the active WhatsApp method changed while saving; reload and try again.",
      );
    }
    throw new Error(`Failed to activate WhatsApp method: ${activateError.message}`);
  }

  return activated;
}

/**
 * يعرض حالة اتصالات واتساب للشركة الحالية دون كشف أي أسرار، مع إظهار رمز QR أثناء الاقتران فقط
 * ولمن يملك صلاحيتَي التكاملات وإدارة المستخدمين خارج جلسات الدعم الفني (D1).
 */
export const whatsappStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<WhatsappSettingsStatus> => {
    const permCtx = context as never as PermissionContext;
    await assertCanManageIntegrations(
      permCtx,
      "whatsapp.status",
      "You do not have permission to view WhatsApp settings.",
    );

    // `lastQr` is the pairing credential for the session that carries staff
    // reset codes (D1); hide it unless the caller also holds `users.update` and
    // is not in a support impersonation session (status itself stays visible).
    // Status is polled, and `requirePermission` records a denial audit row on
    // every refusal, so a plain `has_permission` check hides the QR without
    // flooding the audit log; an errored check fails closed (no QR).
    const claims = (context as { claims?: unknown } | undefined)?.claims;
    let canViewQr = false;
    if (!isSupportSession(claims)) {
      const { data: canUpdateUsers, error: qrCheckError } = await permCtx.supabase.rpc(
        "has_permission",
        {
          _code: "users.update",
          _user_id: permCtx.userId,
        },
      );
      canViewQr = !qrCheckError && canUpdateUsers === true;
    }

    const companyId = requireRequestCompany().id;
    const db = companyClient(companyId);
    const { data, error } = await db
      .from("whatsapp_connections")
      .select(
        "id, company_id, method, is_active, status, connected_number, instance_name, phone_number_id, waba_id, last_qr, last_seen_at, last_error, disconnect_alert_armed, disconnected_at, connected_at, created_at, updated_at",
      );

    if (error) {
      throw new Error(`Failed to load WhatsApp status: ${error.message}`);
    }

    const connections = (data ?? []).map((row) => toSummary(row, canViewQr));
    const active = connections.find((c) => c.isActive) ?? null;
    return { active, connections };
  });

/**
 * يبدأ أو يجدّد اقتران واتساب عبر Evolution QR، ويجعله الطريقة النشطة للشركة.
 */
export const whatsappStartQr = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    await assertCanManageEvolutionSession(
      context as never,
      "whatsapp.start_qr",
      "You do not have permission to manage the WhatsApp connection.",
    );

    const companyId = requireRequestCompany().id;
    const db = companyClient(companyId);
    const { connection } = await ensureEvolutionInstance(companyId);
    await activateConnectionRow(db, connection.id, true);
    return fetchEvolutionQr(companyId);
  });

/**
 * يفصل اتصال واتساب النشط أو المحدّد ويمسح رمز QR المخزّن.
 */
export const whatsappDisconnect = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(optionalMethodSchema)
  .handler(async ({ data, context }) => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    if (data?.method === "evolution_qr") {
      await assertCanManageEvolutionSession(
        context as never,
        "whatsapp.disconnect",
        "You do not have permission to manage the WhatsApp connection.",
      );
    } else {
      await assertCanManageIntegrations(
        context as never,
        "whatsapp.disconnect",
        "You do not have permission to manage the WhatsApp connection.",
      );
    }

    const companyId = requireRequestCompany().id;
    const db = companyClient(companyId);

    let targetMethod = data?.method;
    if (!targetMethod) {
      const { data: activeRow, error } = await db
        .from("whatsapp_connections")
        .select("method")
        .eq("is_active", true)
        .maybeSingle();
      if (error) {
        throw new Error(`Failed to load active WhatsApp connection: ${error.message}`);
      }
      targetMethod = activeRow?.method ?? "evolution_qr";
      if (targetMethod === "evolution_qr") {
        await assertCanManageEvolutionSession(
          context as never,
          "whatsapp.disconnect",
          "You do not have permission to manage the WhatsApp connection.",
        );
      }
    }

    if (targetMethod === "evolution_qr") {
      return logoutEvolutionInstance(companyId);
    }

    const { error: updateError } = await db
      .from("whatsapp_connections")
      .update({
        status: "disconnected",
        is_active: false,
        last_qr: null,
        disconnected_at: new Date().toISOString(),
      })
      .eq("company_id", companyId)
      .eq("method", targetMethod);

    if (updateError) {
      throw new Error(`Failed to disconnect WhatsApp method: ${updateError.message}`);
    }

    return { disconnected: true, status: "disconnected" as const };
  });

/**
 * يبدّل طريقة اتصال واتساب النشطة للشركة إلى الطريقة المحددة.
 */
export const whatsappActivate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(methodSchema)
  .handler(async ({ data, context }): Promise<WhatsappConnectionSummary> => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    const mayReplaceEvolution = await assertCanReplaceActiveMethod(
      context as never,
      data.method,
      "whatsapp.activate",
      MANAGE_WHATSAPP_PERMISSION_REFUSAL,
    );

    const companyId = requireRequestCompany().id;
    const db = companyClient(companyId);

    const { data: target, error: findError } = await db
      .from("whatsapp_connections")
      .select("*")
      .eq("company_id", companyId)
      .eq("method", data.method)
      .maybeSingle();

    if (findError) {
      throw new Error(`Failed to load WhatsApp connection: ${findError.message}`);
    }
    if (!target) {
      throw new Error(`WhatsApp connection for ${data.method} is not configured.`);
    }

    const activated = await activateConnectionRow(db, target.id, mayReplaceEvolution);
    return toSummary(activated);
  });

const embeddedSignupConfigSchema = z.object({
  coexistence: z.boolean().default(true),
});

const completeEmbeddedSignupSchema = z.object({
  code: z.string().trim().min(1),
  phoneNumberId: z.string().trim().min(1),
  wabaId: z.string().trim().min(1),
  coexistence: z.boolean().optional(),
});

const saveCloudCredentialsSchema = z.object({
  phoneNumberId: z.string().trim().min(1),
  wabaId: z.string().trim().min(1),
  accessToken: z.string().trim().min(1),
});

/**
 * يعيد الإعدادات العامة اللازمة لفتح Meta Embedded Signup في المتصفح دون كشف أي أسرار.
 */
export const whatsappEmbeddedSignupConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(embeddedSignupConfigSchema)
  .handler(async ({ data, context }): Promise<EmbeddedSignupPublicConfig> => {
    await assertCanManageIntegrations(
      context as never,
      "whatsapp.embedded_signup_config",
      "You do not have permission to view WhatsApp settings.",
    );

    requireRequestCompany();
    return getEmbeddedSignupConfig({ coexistence: data.coexistence });
  });

/**
 * يتمم ربط واتساب عبر Meta Embedded Signup ويخزّن رمز الوصول مشفّراً للشركة الحالية.
 */
export const whatsappCompleteEmbeddedSignup = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(completeEmbeddedSignupSchema)
  .handler(async ({ data, context }): Promise<WhatsappConnectionSummary> => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    const mayReplaceEvolution = await assertCanReplaceActiveMethod(
      context as never,
      data.coexistence ? "cloud_coexistence" : "cloud_api",
      "whatsapp.complete_embedded_signup",
      MANAGE_WHATSAPP_PERMISSION_REFUSAL,
    );

    const companyId = requireRequestCompany().id;
    const connection = await completeEmbeddedSignup({
      companyId,
      code: data.code,
      phoneNumberId: data.phoneNumberId,
      wabaId: data.wabaId,
      coexistence: data.coexistence,
      mayReplaceEvolution,
    });
    return toSummary(connection);
  });

/**
 * يحفظ بيانات اعتماد WhatsApp Cloud API المُدخلة يدوياً ويفعّل الاتصال للشركة الحالية.
 */
export const whatsappSaveCloudCredentials = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(saveCloudCredentialsSchema)
  .handler(async ({ data, context }): Promise<WhatsappConnectionSummary> => {
    assertNotSupportSession((context as { claims?: unknown } | undefined)?.claims);
    const mayReplaceEvolution = await assertCanReplaceActiveMethod(
      context as never,
      "cloud_api",
      "whatsapp.save_cloud_credentials",
      MANAGE_WHATSAPP_PERMISSION_REFUSAL,
    );

    const companyId = requireRequestCompany().id;
    const connection = await saveCloudCredentials({
      companyId,
      phoneNumberId: data.phoneNumberId,
      wabaId: data.wabaId,
      accessToken: data.accessToken,
      mayReplaceEvolution,
    });
    return toSummary(connection);
  });
