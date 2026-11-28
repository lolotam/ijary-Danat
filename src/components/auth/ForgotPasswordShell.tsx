import { KeyRound } from "lucide-react";

import { BrandLogo } from "@/components/BrandLogo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useI18n } from "@/i18n/provider";

export interface ForgotPasswordShellProps {
  /** اسم الجهة المعروض في الترويسة: الشركة أو المنصة. */
  brandName: string;
  /** ألوان هوية الشركة، أو لا شيء لصفحة المنصة. */
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/**
 * إطار صفحة استعادة كلمة المرور: الهوية والعنوان حول خطوات الاستعادة.
 *
 * The three forgot-password pages share one frame so the staff page, the
 * renter portal and the super admin panel look like the same feature.
 */
export function ForgotPasswordShell({ brandName, style, children }: ForgotPasswordShellProps) {
  const { t, dir } = useI18n();
  return (
    <div
      dir={dir}
      style={style}
      className="grid min-h-dvh place-items-center bg-muted px-4 py-10 text-foreground"
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-background p-7 shadow-[var(--shadow-raised)]">
        <div className="flex items-start justify-between gap-3">
          <BrandLogo name={brandName} />
          <ThemeToggle />
        </div>
        <div className="mt-8 mb-6 flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-xl bg-accent/10 text-accent">
            <KeyRound className="size-5" />
          </div>
          <h1 className="text-xl font-bold">{t("forgotPassword.title")}</h1>
        </div>
        {children}
      </div>
    </div>
  );
}
