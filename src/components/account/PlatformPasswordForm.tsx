import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { useI18n } from "@/i18n/provider";
import { supabase } from "@/integrations/supabase/client";
import type { ChangePlatformPasswordResult } from "@/platform/platformPasswordFns";

/** دالة تغيير كلمة مرور مشرف المنصة المحقونة من الصفحة. */
export type ChangePlatformPassword = (input: {
  currentPassword: string;
  newPassword: string;
}) => Promise<ChangePlatformPasswordResult>;

export interface PlatformPasswordFormProps {
  /** يستدعي الخادم لتغيير كلمة المرور؛ يُمرَّر كخاصية لعزل الاختبار عن الشبكة. */
  changePassword: ChangePlatformPassword;
}

const formSchema = z
  .object({
    currentPassword: z.string().min(1, "account.platformPassword.error.currentRequired").max(128),
    newPassword: z.string().min(8, "account.platformPassword.error.weak").max(128),
    confirmPassword: z.string().min(1, "account.platformPassword.error.mismatch").max(128),
  })
  .refine((values) => values.newPassword !== values.currentPassword, {
    path: ["newPassword"],
    message: "account.platformPassword.error.sameAsCurrent",
  })
  .refine((values) => values.newPassword === values.confirmPassword, {
    path: ["confirmPassword"],
    message: "account.platformPassword.error.mismatch",
  });

type FormValues = z.infer<typeof formSchema>;

/**
 * نموذج تغيير كلمة مرور مشرف المنصة داخل صفحة حسابه.
 *
 * Uses a dedicated server flow instead of the company password flow because
 * super admins sign in with their real email in GoTrue rather than a synthetic
 * company address.
 */
export function PlatformPasswordForm({ changePassword }: PlatformPasswordFormProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
  });

  /**
   * يرسل كلمة المرور الحالية والجديدة إلى الخادم، ثم يخرج ويوجه للدخول مع إشعار النجاح.
   */
  async function onSubmit(values: FormValues) {
    setServerError(null);

    let outcome: ChangePlatformPasswordResult;
    try {
      outcome = await changePassword({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
    } catch {
      setServerError(t("account.platformPassword.error.generic"));
      return;
    }

    if (!outcome.ok) {
      setServerError(
        t(
          outcome.reason === "rate_limited"
            ? "account.platformPassword.error.rateLimited"
            : outcome.reason === "busy"
              ? "account.platformPassword.error.busy"
              : "account.platformPassword.error.wrongPassword",
        ),
      );
      return;
    }

    reset();
    await supabase.auth.signOut().catch(() => undefined);
    void navigate({
      to: "/platform/login",
      search: {
        passwordChanged: "1",
        ...(outcome.sessionsRevoked ? {} : { sessionsRevoked: "0" }),
      },
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-5 text-accent" />
          {t("account.password.title")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="grid max-w-md gap-4"
          onSubmit={(event) => void handleSubmit(onSubmit)(event)}
        >
          <div className="grid gap-2">
            <Label htmlFor="platform-current-password">
              {t("account.platformPassword.current")}
            </Label>
            <PasswordInput
              id="platform-current-password"
              autoComplete="current-password"
              {...register("currentPassword")}
            />
            {errors.currentPassword?.message && (
              <p className="text-sm text-destructive" role="alert">
                {t(errors.currentPassword.message)}
              </p>
            )}
          </div>

          <div className="grid gap-2">
            <Label htmlFor="platform-new-password">{t("account.platformPassword.new")}</Label>
            <PasswordInput
              id="platform-new-password"
              autoComplete="new-password"
              {...register("newPassword")}
            />
            {errors.newPassword?.message && (
              <p className="text-sm text-destructive" role="alert">
                {t(errors.newPassword.message)}
              </p>
            )}
          </div>

          <div className="grid gap-2">
            <Label htmlFor="platform-confirm-password">
              {t("account.platformPassword.confirm")}
            </Label>
            <PasswordInput
              id="platform-confirm-password"
              autoComplete="new-password"
              {...register("confirmPassword")}
            />
            {errors.confirmPassword?.message && (
              <p className="text-sm text-destructive" role="alert">
                {t(errors.confirmPassword.message)}
              </p>
            )}
          </div>

          {serverError && (
            <p
              className="rounded-[12px] border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              role="alert"
            >
              {serverError}
            </p>
          )}

          <Button type="submit" disabled={isSubmitting} className="w-fit">
            {isSubmitting
              ? t("account.platformPassword.submitting")
              : t("account.platformPassword.submit")}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
