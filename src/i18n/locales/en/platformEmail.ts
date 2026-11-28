/**
 * English translation keys for the super admin platform email page.
 */
export const platformEmail: Record<string, string> = {
  "platform.nav.email": "Email",
  "platformEmail.title": "Platform email",
  "platformEmail.subtitle":
    "Read-only platform default email sender configuration and audited test send.",
  "platformEmail.configTitle": "Current sender configuration",
  "platformEmail.configDescription":
    "Values are read from server environment variables; full secrets are never exposed.",
  "platformEmail.provider": "Provider",
  "platformEmail.provider.resend": "Resend",
  "platformEmail.provider.smtp": "SMTP",
  "platformEmail.provider.none": "Not configured",
  "platformEmail.from": "From address",
  "platformEmail.apiKeyLast4": "Resend API key (last 4)",
  "platformEmail.smtpHost": "SMTP host",
  "platformEmail.smtpPort": "Port",
  "platformEmail.smtpUser": "Username",
  "platformEmail.smtpPassLast4": "SMTP password (last 4)",
  "platformEmail.webhookConfigured": "Webhook secret configured",
  "platformEmail.webhookYes": "Yes",
  "platformEmail.webhookNo": "No",
  "platformEmail.webhookPath": "Resend webhook URL",
  "platformEmail.loadError": "Could not load platform email configuration.",
  "platformEmail.testTitle": "Send platform test email",
  "platformEmail.testDescription":
    "Sends a synchronous test email through the platform sender only, recorded in the audit log (5 per hour limit).",
  "platformEmail.testRecipient": "Recipient email",
  "platformEmail.testSend": "Send test email",
  "platformEmail.testSuccess": "Test email sent successfully.",
  "platformEmail.testRateLimited":
    "Test email rate limit reached (5 per hour). Please try again later.",
  "platformEmail.testError": "Test email failed.",
};
