/**
 * English keys for the super admin shell, sign-in, second factor and audit log.
 *
 * Must stay key-for-key identical to `ar/platform.ts` or `dictionary.test.ts`
 * fails the build.
 */
export const platform: Record<string, string> = {
  "platform.title": "Platform administration",
  "platform.subtitle": "Super admin area",
  "platform.nav.overview": "Overview",
  "platform.nav.companies": "Companies",
  "platform.nav.audit": "Audit log",
  "platform.nav.settings": "Settings",
  "platform.signOut": "Sign out",
  "platform.language": "العربية",
  "platform.loading": "Checking super admin access…",
  "platform.error": "Could not verify super admin access.",

  "platform.login.title": "Super admin sign-in",
  "platform.login.subtitle": "Platform accounts are separate from company accounts.",
  "platform.login.email": "Login ID",
  "platform.login.password": "Password",
  "platform.login.submit": "Sign in",
  "platform.login.submitting": "Signing in…",
  "platform.login.error.forbidden": "This account is not a super admin.",
  "platform.login.error.invalid": "Incorrect login ID or password.",
  "platform.login.error.generic": "Sign-in failed. Please try again.",
  "platform.login.note": "After signing in you will set up or enter a second factor.",

  "platform.audit.title": "Platform audit log",
  "platform.audit.subtitle": "Every super admin action, with no secrets or passwords.",
  "platform.audit.time": "Time",
  "platform.audit.actor": "Actor",
  "platform.audit.action": "Action",
  "platform.audit.entity": "Entity",
  "platform.audit.company": "Company",
  "platform.audit.unknownActor": "Unknown",
  "platform.audit.noCompany": "Platform-wide",
  "platform.audit.empty": "No records on this page.",
  "platform.audit.error": "Could not read the audit log.",
  "platform.audit.previous": "Previous",
  "platform.audit.next": "Next",
  "platform.audit.page": "Page",
  "platform.audit.of": "of",

  "platform.settings.title": "Settings",
  "platform.settings.subtitle": "Security settings for your super admin account.",
  "platform.settings.mfa.title": "Two-step verification (TOTP)",
  "platform.settings.mfa.description":
    "Extra protection for your super admin account using an authenticator app.",
  "platform.settings.mfa.statusOn": "Enabled",
  "platform.settings.mfa.statusOff": "Off",
  "platform.settings.mfa.loading": "Loading two-step verification status…",
  "platform.settings.mfa.loadError": "Could not load two-step verification status.",
  "platform.settings.mfa.offWarning":
    "Two-step verification is currently off. Your account is protected by your password only.",
  "platform.settings.mfa.turnOff": "Turn off",
  "platform.settings.mfa.turnOn": "Turn on",
  "platform.settings.mfa.disableTitle": "Turn off two-step verification",
  "platform.settings.mfa.disableHint":
    "Choose what happens to your current code, then enter the code from your authenticator app to confirm.",
  "platform.settings.mfa.keepFactor":
    "Keep the current code — you can restore it later without scanning",
  "platform.settings.mfa.deleteFactor": "Delete the code permanently — you will need a new scan",
  "platform.settings.mfa.codeLabel": "Verification code (6 digits)",
  "platform.settings.mfa.confirmDisable": "Confirm turn off",
  "platform.settings.mfa.enableTitle": "Turn on two-step verification",
  "platform.settings.mfa.enableHint": "Choose how to enable two-step verification.",
  "platform.settings.mfa.restoreFactor": "Restore the old code",
  "platform.settings.mfa.newFactor": "Create a new code",
  "platform.settings.mfa.confirmEnable": "Confirm turn on",
  "platform.settings.mfa.cancel": "Cancel",
  "platform.settings.mfa.error.invalidCode": "Enter a 6-digit code.",
  "platform.settings.mfa.error.wrongCode":
    "Incorrect code. Check your authenticator app and try again.",
  "platform.settings.mfa.error.reverifyRequired":
    "Recent verification expired (5 minutes). Re-enter your code to continue.",
  "platform.settings.mfa.error.noKeptFactor":
    "No kept code was found to restore. Choose creating a new code.",
  "platform.settings.mfa.error.generic": "Action failed. Please try again.",
};
