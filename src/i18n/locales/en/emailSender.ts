/**
 * English translation keys for company email sender status and settings (User Story 10 + Migration 344).
 */
export const emailSender: Record<string, string> = {
  "emailSender.title": "Email sender",
  "emailSender.subtitle": "Choose how your company sends email and send a test message to verify.",
  "emailSender.mode": "Sender",
  "emailSender.own": "The company's own sender",
  "emailSender.platform": "The platform's default sender",
  "emailSender.none": "No sender is configured",
  "emailSender.from": "Sending address",
  "emailSender.replyTo": "Replies go to",
  "emailSender.hint":
    "A company that configures no sender of its own sends through the platform's sender, with its name shown on the message and its address receiving the replies.",
  "emailSender.loadError": "Could not read the email sender status.",
  "emailSender.configuredBadge": "Configured",
  "emailSender.notConfiguredBadge": "Not configured",
  "emailSender.option.platform": "IJARY email (platform)",
  "emailSender.option.platformDesc":
    "Sent via the platform sender with your company name; replies go to your company email.",
  "emailSender.option.platformUnavailable":
    "Currently unavailable — platform sender is not configured on the server.",
  "emailSender.option.resend": "Own Resend account",
  "emailSender.option.resendDesc":
    "Send through your company's own Resend account with bounce tracking.",
  "emailSender.option.smtp": "Own SMTP server",
  "emailSender.option.smtpDesc": "Send through your company's own SMTP server.",
  "emailSender.field.fromEmail": "From email",
  "emailSender.field.apiKey": "Resend API key",
  "emailSender.field.webhookSecret": "Webhook signing secret",
  "emailSender.field.host": "SMTP host",
  "emailSender.field.port": "Port",
  "emailSender.field.user": "Username",
  "emailSender.field.password": "Password",
  "emailSender.secretKeepHint": "Leave blank to keep the stored secret.",
  "emailSender.webhookUrl": "Webhook URL to register in Resend",
  "emailSender.copyWebhook": "Copy URL",
  "emailSender.copiedWebhook": "Webhook URL copied.",
  "emailSender.saveButton": "Save email settings",
  "emailSender.saved": "Email settings saved.",
  "emailSender.savePermissionHint":
    "Saving email settings requires user management permission in addition to integrations permission.",
  "emailSender.error.secretRequired": "Please enter all required secrets on first setup.",
  "emailSender.error.rateLimited":
    "Test email rate limit exceeded (5 per hour). Please try again later.",
  "emailSender.error.invalidEmail": "Please enter a valid email address.",
  "emailSender.error.requiredField": "This field is required.",
  "emailSender.error.invalidPort": "Allowed SMTP ports are 25, 465, 587 or 2525.",
  "emailSender.error.hostForbidden":
    "The SMTP host points to a private or blocked address. Use a public server.",
  "emailSender.error.authFailed": "The mail server rejected the username or password.",
  "emailSender.test.title": "Send test email",
  "emailSender.test.recipient": "Recipient email",
  "emailSender.test.recipientPlaceholder": "name@example.com",
  "emailSender.test.send": "Send test",
  "emailSender.test.sending": "Sending...",
  "emailSender.test.success": "Test email sent successfully.",
  "emailSender.test.failed": "Failed to send test email.",
};
