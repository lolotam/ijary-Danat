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
  "emailSender.error.settingsConflict":
    "The email settings changed since this page was opened (perhaps another admin saved them). Reload the settings, then make your changes again.",
  "emailSender.reloadSettings": "Reload settings",
  "emailSender.reloadError": "Could not reload the email settings. Try again.",
  "emailSender.refreshWarning":
    "Could not refresh the email settings; this is the last loaded copy and may be out of date.",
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
  "emailSender.test.otherSettings": "This test used settings that differ from the ones shown now.",
  "emailSender.test.failed": "Failed to send test email.",
  "emailSender.testError.EMAIL_TEST_AUTH_FAILED":
    "The provider rejected the credentials. Check the API key or the SMTP username and password.",
  "emailSender.testError.EMAIL_TEST_SENDER_REJECTED":
    "The provider rejected the sender. Verify the sending domain or the From address.",
  "emailSender.testError.EMAIL_TEST_RATE_LIMITED":
    "Too many test emails. You can send up to 5 per hour; try again later.",
  "emailSender.testError.EMAIL_TEST_NOT_CONFIGURED":
    "The selected email option is not fully configured. Save its settings first.",
  "emailSender.testError.EMAIL_TEST_HOST_FORBIDDEN":
    "The SMTP host points to a private or blocked address. Use a public server.",
  "emailSender.testError.EMAIL_TEST_CREDENTIAL_UNREADABLE":
    "The saved credential could not be read. Enter it again and save.",
  "emailSender.testError.EMAIL_TEST_RESERVATION_FAILED":
    "The test could not be started. Try again in a moment.",
  "emailSender.testError.EMAIL_TEST_PROVIDER_ERROR":
    "The email provider refused the message. Check the settings and try again.",
  "emailSender.logo.save": "Save logo",
  "emailSender.logo.saved": "Email logo saved.",
  "emailSender.logo.saveError": "Failed to save the email logo.",
};
