/**
 * مفاتيح الترجمة (en) لاستعادة كلمة المرور برمز من 6 أرقام.
 *
 * Mirrors the Arabic catalog key for key; the wording never confirms that an
 * account exists (spec B4).
 */
export const forgotPassword: Record<string, string> = {
  "forgotPassword.link": "Forgot your password?",
  "forgotPassword.title": "Recover your password",
  "forgotPassword.identify.description":
    "Enter the username, email or mobile number linked to your account.",
  "forgotPassword.identify.descriptionEmail": "Enter the email of your platform admin account.",
  "forgotPassword.identify.identifier": "Username, email or mobile number",
  "forgotPassword.identify.email": "Email",
  "forgotPassword.identify.submit": "Continue",
  "forgotPassword.channel.description": "Choose where we should send the verification code.",
  "forgotPassword.channel.email": "Email",
  "forgotPassword.channel.whatsapp": "WhatsApp",
  "forgotPassword.channel.registered.email": "Registered email",
  "forgotPassword.channel.registered.whatsapp": "Registered WhatsApp",
  "forgotPassword.channel.submit": "Send code",
  "forgotPassword.channel.none":
    "There is no way to send a verification code right now. Contact your account administrator.",
  "forgotPassword.verify.description":
    "If this destination belongs to an account, a 6-digit code valid for 10 minutes is on its way.",
  "forgotPassword.verify.code": "Verification code",
  "forgotPassword.verify.submit": "Set password",
  "forgotPassword.verify.resend": "Resend code",
  "forgotPassword.verify.resent": "The code was sent again.",
  "forgotPassword.verify.codeFormat": "The code has 6 digits.",
  "forgotPassword.done": "Your password was changed. Sign in with the new password.",
  "forgotPassword.signIn": "Back to sign in",
  "forgotPassword.startOver": "Request a new code",
  "forgotPassword.error.rateLimited": "Try again later.",
  "forgotPassword.error.requestInvalid": "This request has expired. Start again.",
  "forgotPassword.error.codeInvalid": "The code is wrong or has expired.",
  "forgotPassword.error.held":
    "An earlier request for this account is still being checked. Try again in a few minutes.",
  "forgotPassword.error.passwordRejected": "This password was refused. Choose another one.",
  "forgotPassword.error.failed": "We could not finish this. Try again.",
};
