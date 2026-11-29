import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { useI18n } from "@/i18n/provider";

/**
 * شاشة استعادة كلمة المرور برمز في ثلاث خطوات: التعريف، واختيار الوسيلة، والتحقق مع كلمة المرور الجديدة.
 *
 * Shared by the staff page, the renter portal and the super admin panel: each
 * page passes its own server calls and its sign-in path, and the screen keeps
 * the same wording for every answer so it never confirms that an account
 * exists (spec B4). There is no automatic sign-in at the end (B2).
 */

/** قناة الإرسال كما تعرضها الشاشة. */
export type ForgotChannel = "email" | "whatsapp";

/**
 * وجهة مخفية كما يعيدها الخادم؛ null حين لا يكشف المعرّف المكتوب شكل الوجهة،
 * فتعرض الشاشة «البريد المسجّل» أو «واتساب المسجّل».
 */
export interface ForgotMaskedChannel {
  channel: ForgotChannel;
  masked: string | null;
}

/** رد عام من خطوات الخادم: نجاح أو رمز خطأ. */
type Outcome<T = object> = ({ ok: true } & T) | { ok: false; error: string };

/** استدعاءات الخادم التي تحتاجها الشاشة؛ كل صفحة تمرّر دوالها. */
export interface ForgotPasswordApi {
  start: (
    identifier: string,
  ) => Promise<Outcome<{ requestId: string; channels: ForgotMaskedChannel[] }>>;
  send: (requestId: string, channel: ForgotChannel) => Promise<Outcome>;
  confirm: (requestId: string, code: string, newPassword: string) => Promise<Outcome>;
}

export interface ForgotPasswordFlowProps {
  api: ForgotPasswordApi;
  /** المعرّف المقبول: أي معرّف دخول لموظف أو مستأجر، أو البريد وحده لمشرف المنصة. */
  identifierKind: "any" | "email";
  /** صفحة تسجيل الدخول التي يعود إليها المستخدم بعد النجاح. */
  renderSignInLink: (label: string) => React.ReactNode;
}

/** خطوة الشاشة الحالية. */
type Step = "identify" | "channel" | "verify" | "done";

/** مفتاح ترجمة كل رمز خطأ يصل من الخادم. */
const ERROR_KEYS: Record<string, string> = {
  RESET_RATE_LIMITED: "forgotPassword.error.rateLimited",
  RESET_REQUEST_INVALID: "forgotPassword.error.requestInvalid",
  RESET_CODE_INVALID: "forgotPassword.error.codeInvalid",
  RESET_HELD: "forgotPassword.error.held",
  RESET_PASSWORD_REJECTED: "forgotPassword.error.passwordRejected",
};

/** الأخطاء التي لا يُصلحها إلا طلب جديد من الخطوة الأولى. */
const RESTART_ERRORS = new Set(["RESET_REQUEST_INVALID", "RESET_CODE_INVALID"]);

/** أصفار الأرقام العربية-الهندية (٠) والفارسية (۰) في يونيكود. */
const ARABIC_INDIC_ZERO = 0x0660;
const EASTERN_ARABIC_INDIC_ZERO = 0x06f0;

/**
 * يحوّل الأرقام العربية-الهندية (٠-٩) والفارسية (۰-۹) إلى أرقام لاتينية ويترك غيرها كما هو.
 *
 * Arabic keyboards type these digits by default; the code sent by email or
 * WhatsApp is ASCII, so the input and the 6-digit check both see ASCII.
 */
function toAsciiDigits(value: string): string {
  return value.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => {
    const point = digit.charCodeAt(0);
    const zero = point >= EASTERN_ARABIC_INDIC_ZERO ? EASTERN_ARABIC_INDIC_ZERO : ARABIC_INDIC_ZERO;
    return String(point - zero);
  });
}

/**
 * يعرض خطوات استعادة كلمة المرور ويحوّل ردود الخادم إلى رسائل مترجمة.
 */
export function ForgotPasswordFlow({
  api,
  identifierKind,
  renderSignInLink,
}: ForgotPasswordFlowProps) {
  const { t } = useI18n();
  const [step, setStep] = useState<Step>("identify");
  const [identifier, setIdentifier] = useState("");
  const [requestId, setRequestId] = useState("");
  const [channels, setChannels] = useState<ForgotMaskedChannel[]>([]);
  const [channel, setChannel] = useState<ForgotChannel | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [canRestart, setCanRestart] = useState(false);
  // Bumped by "start over": a reply that arrives for an older generation
  // belongs to a request the person abandoned and is dropped.
  const generation = useRef(0);

  /**
   * ينفّذ استدعاء خادم مع حالة الانشغال، ويحوّل الاستثناء إلى رسالة فشل عامة،
   * ويتجاهل الرد إن بدأ المستخدم من جديد قبل وصوله.
   */
  async function run<T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T> | null> {
    const started = generation.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    setCanRestart(false);
    try {
      const result = await call();
      return generation.current === started ? result : null;
    } catch (failure) {
      if (generation.current !== started) return null;
      console.error("[forgot-password] request failed:", failure);
      setError(t("forgotPassword.error.failed"));
      return null;
    } finally {
      if (generation.current === started) setBusy(false);
    }
  }

  /**
   * يعرض رسالة رمز الخطأ، ويعرض زر البدء من جديد حين لا يصلحه إلا طلب جديد.
   */
  function showError(code: string) {
    setError(t(ERROR_KEYS[code] ?? "forgotPassword.error.failed"));
    setCanRestart(RESTART_ERRORS.has(code));
  }

  /**
   * يعيد الشاشة إلى الخطوة الأولى مع إبقاء المعرّف المكتوب.
   */
  function restart() {
    generation.current += 1;
    setBusy(false);
    setStep("identify");
    setRequestId("");
    setChannels([]);
    setChannel(null);
    setCode("");
    setError(null);
    setNotice(null);
    setCanRestart(false);
  }

  /**
   * الخطوة الأولى: يرسل المعرّف ويعرض الوجهات المخفية.
   */
  async function submitIdentifier(event: React.FormEvent) {
    event.preventDefault();
    const result = await run(() => api.start(identifier.trim()));
    if (!result) return;
    if (!result.ok) return showError(result.error);
    setRequestId(result.requestId);
    setChannels(result.channels);
    setChannel(result.channels.length === 1 ? result.channels[0].channel : null);
    setStep("channel");
  }

  /**
   * الخطوة الثانية: يطلب إرسال الرمز على الوسيلة المختارة.
   */
  async function submitChannel(event: React.FormEvent) {
    event.preventDefault();
    if (!channel) return;
    const result = await run(() => api.send(requestId, channel));
    if (!result) return;
    if (!result.ok) return showError(result.error);
    setStep("verify");
  }

  /**
   * يعيد إرسال الرمز على الوسيلة نفسها من خطوة التحقق.
   */
  async function resend() {
    if (!channel) return;
    const result = await run(() => api.send(requestId, channel));
    if (!result) return;
    if (!result.ok) return showError(result.error);
    setNotice(t("forgotPassword.verify.resent"));
  }

  /**
   * الخطوة الثالثة: يتحقق من شكل الرمز وكلمة المرور ثم يطلب التعيين.
   */
  async function submitCode(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const asciiCode = toAsciiDigits(code);
    if (!/^\d{6}$/.test(asciiCode)) return setError(t("forgotPassword.verify.codeFormat"));
    if (password.length < 8) return setError(t("passwordReset.weak"));
    if (password !== confirmPassword) return setError(t("passwordReset.mismatch"));
    const result = await run(() => api.confirm(requestId, asciiCode, password));
    if (!result) return;
    if (!result.ok) return showError(result.error);
    setStep("done");
  }

  const messages = (
    <>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="text-sm text-muted-foreground" role="status">
          {notice}
        </p>
      )}
      {canRestart && (
        <Button type="button" variant="outline" disabled={busy} onClick={restart}>
          {t("forgotPassword.startOver")}
        </Button>
      )}
    </>
  );

  if (step === "done") {
    return (
      <div className="grid gap-4" role="status">
        <p className="text-sm">{t("forgotPassword.done")}</p>
        {renderSignInLink(t("forgotPassword.signIn"))}
      </div>
    );
  }

  if (step === "identify") {
    return (
      <form className="grid gap-4" onSubmit={submitIdentifier}>
        <p className="text-sm text-muted-foreground">
          {t(
            identifierKind === "email"
              ? "forgotPassword.identify.descriptionEmail"
              : "forgotPassword.identify.description",
          )}
        </p>
        <div className="grid gap-2">
          <Label htmlFor="forgot-identifier">
            {t(
              identifierKind === "email"
                ? "forgotPassword.identify.email"
                : "forgotPassword.identify.identifier",
            )}
          </Label>
          <Input
            id="forgot-identifier"
            dir="ltr"
            type={identifierKind === "email" ? "email" : "text"}
            autoComplete="username"
            value={identifier}
            onChange={(event) => setIdentifier(event.target.value)}
            required
          />
        </div>
        {messages}
        <Button type="submit" disabled={busy || !identifier.trim()}>
          {busy ? "…" : t("forgotPassword.identify.submit")}
        </Button>
        {renderSignInLink(t("forgotPassword.signIn"))}
      </form>
    );
  }

  if (step === "channel") {
    return (
      <form className="grid gap-4" onSubmit={submitChannel}>
        {channels.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("forgotPassword.channel.none")}</p>
        ) : (
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm text-muted-foreground">
              {t("forgotPassword.channel.description")}
            </legend>
            {channels.map((option) => (
              <label
                key={option.channel}
                className="flex cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2"
              >
                <input
                  type="radio"
                  name="forgot-channel"
                  value={option.channel}
                  checked={channel === option.channel}
                  onChange={() => setChannel(option.channel)}
                />
                <span className="text-sm">{t(`forgotPassword.channel.${option.channel}`)}</span>
                {option.masked ? (
                  <span dir="ltr" className="ms-auto font-mono text-sm text-muted-foreground">
                    {option.masked}
                  </span>
                ) : (
                  <span className="ms-auto text-sm text-muted-foreground">
                    {t(`forgotPassword.channel.registered.${option.channel}`)}
                  </span>
                )}
              </label>
            ))}
          </fieldset>
        )}
        {messages}
        <Button type="submit" disabled={busy || !channel}>
          {busy ? "…" : t("forgotPassword.channel.submit")}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={restart}>
          {t("forgotPassword.startOver")}
        </Button>
      </form>
    );
  }

  return (
    <form className="grid gap-4" onSubmit={submitCode}>
      <p className="text-sm text-muted-foreground">{t("forgotPassword.verify.description")}</p>
      <div className="grid gap-2">
        <Label htmlFor="forgot-code">{t("forgotPassword.verify.code")}</Label>
        <Input
          id="forgot-code"
          dir="ltr"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          className="text-center font-mono tracking-[0.5em]"
          value={code}
          onChange={(event) =>
            setCode(toAsciiDigits(event.target.value).replace(/\D/g, "").slice(0, 6))
          }
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="forgot-new-password">{t("passwordReset.newPassword")}</Label>
        <PasswordInput
          id="forgot-new-password"
          autoComplete="new-password"
          minLength={8}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="forgot-confirm-password">{t("passwordReset.confirmPassword")}</Label>
        <PasswordInput
          id="forgot-confirm-password"
          autoComplete="new-password"
          minLength={8}
          value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)}
          required
        />
      </div>
      {messages}
      <Button type="submit" disabled={busy}>
        {busy ? "…" : t("forgotPassword.verify.submit")}
      </Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={resend}>
        {t("forgotPassword.verify.resend")}
      </Button>
    </form>
  );
}
