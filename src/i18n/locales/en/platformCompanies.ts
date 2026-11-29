/**
 * ترجمة رسائل رفض عمليات لوحة المنصة (الإنجليزية).
 *
 * The panel turns a refusal code into one of these messages, so the server
 * carries the code alone and this file carries the sentence — one wording per
 * reason, in the language the super admin reads.
 */
export const platformCompanies: Record<string, string> = {
  "platformCompanies.error.SLUG_INVALID":
    "This short name is not valid: use lower-case letters, digits and hyphens, 3 to 32 characters, with no hyphen at either end.",
  "platformCompanies.error.SLUG_RESERVED":
    "This short name is reserved for the platform. Choose another one.",
  "platformCompanies.error.SLUG_TAKEN":
    "This short name is already used by another company. Choose another one.",
  "platformCompanies.error.SLUG_IMMUTABLE":
    "The short name cannot be changed after the company is created.",
  "platformCompanies.error.PLATFORM_ADMIN_REQUIRED":
    "This action requires a platform administrator account.",
  "platformCompanies.error.COMPANY_NOT_FOUND": "This company does not exist.",
  "platformCompanies.error.USER_NOT_FOUND": "This account does not exist in this company.",
  "platformCompanies.error.PASSWORD_WRITE_BUSY":
    "A password change or recovery for this account is in progress. Try again in a few minutes.",
  "platformCompanies.error.USERNAME_TAKEN":
    "This username is already taken by another account in this company.",
  "platformCompanies.error.EMAIL_TAKEN":
    "This email address is already used by another account in this company.",
  "platformCompanies.error.COMPANY_NOT_SUSPENDED":
    "Suspend or archive the company before deleting it permanently.",
  "platformCompanies.error.COMPANY_NOT_EMPTY":
    "The company cannot be deleted: it has contracts, invoices, payments, payment requests, expenses, salaries, or renter documents or messages. Archive it instead.",
  "platformCompanies.error.CONFIRM_NAME_MISMATCH":
    "The name you typed does not match the company name.",
  "platformCompanies.error.COMPANY_UPDATE_CONFLICT":
    "The company changed since this page loaded, so this edit was not saved. The company was reloaded: check the values and save again.",
  "platformCompanies.error.COMPANY_STORAGE_CLEANUP_FAILED":
    "Some of the company's public files could not be removed, and other public files may already be gone. The company was not deleted and its deletion is still in progress: retry or cancel the deletion. If an earlier file removal is unconfirmed, retry and cancel may stay unavailable for up to 24 hours.",
  "platformCompanies.error.COMPANY_DELETION_IN_PROGRESS":
    "Deleting this company started and did not finish. Retry or cancel the deletion before any other change.",
  "platformCompanies.error.COMPANY_DELETION_NOT_STARTED":
    "Deleting this company has not started. Start the deletion again.",
  "platformCompanies.error.COMPANY_DELETION_BUSY":
    "A deletion attempt for this company is still open and may still be removing its files, so the deletion cannot be cancelled or retried now. Try again once the attempt ends, or after 24 hours if it does not.",
  "platformCompanies.error.COMPANY_DELETION_ATTEMPT_EXPIRED":
    "The deletion stopped because the attempt took longer than allowed, and the company was not deleted. Retrying or cancelling the deletion may stay unavailable until the previous attempt finishes (up to 24 hours).",
  "platformCompanies.error.ARCHIVE_REASON_INVALID":
    "Write a reason for archiving of up to 500 characters.",
  "platformCompanies.error.PLATFORM_ACTOR_REQUIRED":
    "This action requires an active platform administrator account.",
  "platformCompanies.error.OWNER_MUST_BE_ADMIN":
    "The account must hold the admin role in this company before becoming primary owner.",
  "platformCompanies.error.OWNER_MUST_BE_ACTIVE":
    "The account must be active before becoming the company's primary owner.",
  "platformCompanies.error.OWNER_MUST_NOT_BE_PLATFORM_ADMIN":
    "A platform administrator account cannot be set as a company's primary owner.",
  "platformCompanies.error.COMPANY_OWNER_PROTECTED":
    "This is the company's primary owner account and can only be deleted, deactivated, or have its role changed from the platform panel.",
  "platformCompanies.error.PLATFORM_ADMIN_PROTECTED":
    "A platform administrator account cannot be deleted from the company accounts list.",
};
