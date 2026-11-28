/**
 * Account page, header account menu and two-factor step strings (English).
 *
 * The `mfa.*` keys are shared by every panel's second-factor step — the super
 * admin's mandatory one and the optional one of staff and renters.
 */
export const account: Record<string, string> = {
  "mfa.title": "Two-step verification",
  "mfa.subtitle": "Enter the code from your authenticator app to finish signing in.",
  "mfa.enrollHint":
    "Scan the QR code or add the key to your authenticator app, then enter its code.",
  "mfa.scan": "Enrollment QR code",
  "mfa.secret": "Enrollment key",
  "mfa.verifiedHint": "Enter the current code from your authenticator app.",
  "mfa.code": "Verification code",
  "mfa.submit": "Verify code",
  "mfa.submitting": "Verifying…",
  "mfa.error.code": "Enter a six-digit code.",
  "mfa.error.generic": "Verification failed. Check the code and try again.",
  "mfa.signOut": "Sign out",

  "account.menu.open": "Account menu",
  "account.menu.settings": "My account / Settings",
  "account.menu.signOut": "Sign out",
  "account.role.superAdmin": "Platform super admin",
  "account.role.staff": "Staff",

  "account.title": "My account",
  "account.subtitle": "Your account details and sign-in settings.",
  "account.profile.title": "Account details",
  "account.password.title": "Password",
  "account.password.hint": "Change your current password. You will sign in again afterwards.",
  "account.password.change": "Change password",

  "account.2fa.title": "Two-step verification",
  "account.2fa.statusOn": "On",
  "account.2fa.statusOff": "Off",
  "account.2fa.offHint":
    "When on, every sign-in asks for a code from the authenticator app on your phone after the password.",
  "account.2fa.enable": "Turn on two-step verification",
  "account.2fa.confirmEnable": "Confirm and turn on",
  "account.2fa.enabled": "Two-step verification is on.",
  "account.2fa.disable": "Turn off two-step verification",
  "account.2fa.disableHint": "Enter a new code from your authenticator app to confirm.",
  "account.2fa.confirmDisable": "Confirm turning off",
  "account.2fa.disabled": "Two-step verification is off.",
  "account.2fa.mandatory": "Two-step verification is required for platform super admins.",
  "account.2fa.factorFallback": "Authenticator app",
  "account.2fa.addedOn": "Added on",
  "account.2fa.retry": "Try again",
  "account.2fa.supportSession":
    "Two-step verification can't be changed during a support session. The account owner changes it from their own account.",
};
