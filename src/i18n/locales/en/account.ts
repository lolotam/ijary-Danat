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
  "mfa.recovery.useLink": "No authenticator code? Use a recovery code",
  "mfa.recovery.back": "Back to the authenticator code",
  "mfa.recovery.hint": "Enter the eight-character recovery code, with or without the dash.",
  "mfa.recovery.code": "Recovery code",
  "mfa.recovery.submit": "Verify recovery code",
  "mfa.recovery.error.code": "Enter a valid eight-character recovery code.",
  "mfa.recovery.error.invalid": "That recovery code is invalid or has already been used.",
  "mfa.recovery.error.rateLimited": "Too many attempts. Try again in an hour.",
  "mfa.recovery.removed": "Two-step verification was removed. Set it up again from your account.",
  "mfa.recovery.refreshFailed":
    "The code was redeemed, but the session could not be refreshed. Reload the page and try again.",
  "mfa.recovery.generateFailed":
    "Could not create recovery codes. You can continue and create them later from your account.",
  "mfa.recovery.continue": "Continue",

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

  "account.platformPassword.current": "Current password",
  "account.platformPassword.new": "New password",
  "account.platformPassword.confirm": "Confirm new password",
  "account.platformPassword.submit": "Change password",
  "account.platformPassword.submitting": "Changing…",
  "account.platformPassword.changed": "Password changed. Sign in again.",
  "account.platformPassword.sessionsNotRevoked": "Other sessions may stay signed in for a while.",
  "account.platformPassword.error.currentRequired": "Enter your current password.",
  "account.platformPassword.error.weak": "New password must be at least 8 characters.",
  "account.platformPassword.error.sameAsCurrent": "New password must differ from current password.",
  "account.platformPassword.error.mismatch": "Passwords do not match.",
  "account.platformPassword.error.wrongPassword": "Current password is incorrect.",
  "account.platformPassword.error.rateLimited": "Too many attempts. Try again later.",
  "account.platformPassword.error.busy":
    "Another change of this password is in progress. Try again in a few minutes.",
  "account.platformPassword.error.generic": "Could not change password. Please try again.",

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
  "account.2fa.regenerate": "Generate new recovery codes",
  "account.2fa.regenerateConfirm":
    "Your old recovery codes will stop working. Do you want to continue?",
  "account.2fa.recoveryFailed": "Could not generate recovery codes. Please try again.",

  "account.recoveryCodes.title": "Recovery codes",
  "account.recoveryCodes.warning":
    "These codes are shown only once. Copy or download them and keep them somewhere safe; they will not appear again.",
  "account.recoveryCodes.copy": "Copy all",
  "account.recoveryCodes.copied": "Copied",
  "account.recoveryCodes.copyFailed": "Copying failed. Download the file instead.",
  "account.recoveryCodes.download": "Download text file",
  "account.recoveryCodes.saved": "I saved them",
};
