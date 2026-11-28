import { useState, type FormEvent } from "react";
import { LogIn } from "lucide-react";

import {
  companySignInUrl,
  normalizeCompanySlug,
  openCompanySignIn,
} from "@/company/companySignInUrl";
import { useI18n } from "@/i18n/provider";

/**
 * مدخل تسجيل الدخول على صفحة التسويق: يكتب الزائر عنوان شركته فيُنقل إلى صفحة دخولها.
 *
 * Replaces the `/auth` links, which the platform hosts refuse. The format is
 * checked here and nothing is looked up, so the entry says nothing about which
 * companies exist; an unknown address lands on that host's 404.
 */
export function CompanySignInEntry({ id, rootHost }: { id: string; rootHost: string }) {
  const { t } = useI18n();
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputId = `${id}-address`;
  const errorId = `${id}-error`;

  /** يتحقق من شكل العنوان ثم ينقل المتصفح إلى صفحة دخول الشركة. */
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const slug = rootHost ? normalizeCompanySlug(address, rootHost) : null;
    if (!slug) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    openCompanySignIn(companySignInUrl(slug, rootHost, window.location));
  }

  return (
    <form
      id={id}
      onSubmit={handleSubmit}
      noValidate
      className="flex w-full max-w-md flex-col gap-2"
    >
      <label htmlFor={inputId} className="text-sm font-medium text-white/85">
        {t("marketing.companyAddressLabel")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <div
          dir="ltr"
          className="flex min-h-11 flex-1 items-center rounded-full border border-white/20 bg-white/5 px-4 focus-within:ring-2 focus-within:ring-ink-highlight"
        >
          <input
            id={inputId}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder={t("marketing.companyAddressPlaceholder")}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            className="min-w-0 flex-1 bg-transparent text-sm text-white placeholder:text-white/40 focus:outline-none"
          />
          {rootHost ? <span className="text-sm text-white/50">.{rootHost}</span> : null}
        </div>
        <button
          type="submit"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-transform hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-highlight"
        >
          <LogIn className="size-4" aria-hidden="true" />
          {t("marketing.signIn")}
        </button>
      </div>
      {invalid ? (
        <p id={errorId} role="alert" className="text-xs text-red-300">
          {t("marketing.companyAddressInvalid")}
        </p>
      ) : null}
    </form>
  );
}
