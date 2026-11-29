/**
 * Translation of the platform screens: companies and their accounts (English).
 *
 * The refusal codes live beside these strings in `platformCompanies.ts`; this
 * file carries the sentences the screens show around them.
 */
export const platformCompaniesUi: Record<string, string> = {
  "platformCompaniesUi.title": "Companies",
  "platformCompaniesUi.subtitle": "Every company registered on the platform.",
  "platformCompaniesUi.create": "New company",
  "platformCompaniesUi.search": "Search",
  "platformCompaniesUi.searchPlaceholder": "Company name or short name",
  "platformCompaniesUi.filter.label": "Status",
  "platformCompaniesUi.filter.all": "All",
  "platformCompaniesUi.filter.active": "Active",
  "platformCompaniesUi.filter.suspended": "Suspended",
  "platformCompaniesUi.column.name": "Name",
  "platformCompaniesUi.column.slug": "Short name",
  "platformCompaniesUi.column.status": "Status",
  "platformCompaniesUi.column.users": "Accounts",
  "platformCompaniesUi.column.created": "Created",
  "platformCompaniesUi.status.active": "Active",
  "platformCompaniesUi.status.suspended": "Suspended",
  "platformCompaniesUi.empty": "No matching company.",
  "platformCompaniesUi.error.load": "The companies could not be read.",
  "platformCompaniesUi.error.generic": "The action could not be completed. Try again.",
  "platformCompaniesUi.page": "Page",
  "platformCompaniesUi.of": "of",
  "platformCompaniesUi.open": "Open",

  "platformCompaniesUi.create.title": "Create a company",
  "platformCompaniesUi.create.description":
    "The company is created with its first administrator and its default data, and that administrator receives a temporary password.",
  "platformCompaniesUi.create.nameAr": "Arabic name",
  "platformCompaniesUi.create.nameEn": "English name",
  "platformCompaniesUi.create.slug": "Short name",
  "platformCompaniesUi.create.slugHint":
    "Lower-case letters, digits and hyphens, 3 to 32 characters, with no hyphen at either end.",
  "platformCompaniesUi.create.slugInvalid": "This short name is not valid.",
  "platformCompaniesUi.create.adminName": "First administrator's name",
  "platformCompaniesUi.create.adminUsername": "Username (optional)",
  "platformCompaniesUi.create.adminEmail": "Email address (optional)",
  "platformCompaniesUi.create.adminPhone": "Phone number (optional)",
  "platformCompaniesUi.edit.whatsapp": "WhatsApp number (optional)",
  "platformCompaniesUi.create.submit": "Create the company",
  "platformCompaniesUi.create.submitting": "Creating…",
  "platformCompaniesUi.create.host": "Company address",
  "platformCompaniesUi.create.tempPassword": "Temporary password for the first administrator",
  "platformCompaniesUi.create.tempPasswordWarning":
    "This password will not be shown again. Copy it now and hand it to the first administrator; they will change it at the first sign-in.",
  "platformCompaniesUi.create.copy": "Copy",
  "platformCompaniesUi.create.copied": "The password was copied.",
  "platformCompaniesUi.create.done": "Done",

  "platformCompaniesUi.detail.title": "Company details",
  "platformCompaniesUi.detail.slugReadOnly": "The company link does not change",
  "platformCompaniesUi.detail.suspendedAt": "Suspended at",
  "platformCompaniesUi.detail.suspendedReason": "Reason for suspension",
  "platformCompaniesUi.detail.error.nameRequired":
    "Write the company's name in Arabic and in English before saving.",
  "platformCompaniesUi.detail.refreshRetry": "Reload the company",
  "platformCompaniesUi.detail.nothingToSave": "There are no changes to save",
  "platformCompaniesUi.detail.saveLockedDuringDeletion":
    "The company's details cannot be saved while its deletion is in progress. Cancel the deletion first to edit them.",

  "platformCompaniesUi.status.suspend": "Suspend the company",
  "platformCompaniesUi.status.activate": "Reactivate",
  "platformCompaniesUi.status.suspendTitle": "Suspend the company",
  "platformCompaniesUi.status.suspendBody":
    "The company's staff and renters reach neither its panel nor its portal until it is reactivated.",
  "platformCompaniesUi.status.activateTitle": "Reactivate the company",
  "platformCompaniesUi.status.activateBody":
    "The company goes back to work with all of its data as it is.",
  "platformCompaniesUi.status.reason": "Reason for the decision",
  "platformCompaniesUi.status.reasonHint":
    "3 to 500 characters, recorded in the platform audit log.",
  "platformCompaniesUi.status.reasonInvalid": "Write a reason of at least 3 characters.",
  "platformCompaniesUi.status.confirm": "Confirm",
  "platformCompaniesUi.status.busy": "Working…",

  "platformCompaniesUi.filter.archived": "Archived",
  "platformCompaniesUi.status.archived": "Archived",

  "platformCompaniesUi.archive.button": "Archive",
  "platformCompaniesUi.archive.title": "Archive the company",
  "platformCompaniesUi.archive.body":
    "The company is suspended and hidden from the companies list; all its data is kept. It can be restored later.",
  "platformCompaniesUi.archive.reason": "Reason for archiving",
  "platformCompaniesUi.archive.reasonHint":
    "Up to 500 characters, written to the platform audit log.",
  "platformCompaniesUi.archive.confirm": "Archive",
  "platformCompaniesUi.restore.button": "Restore",
  "platformCompaniesUi.restore.title": "Restore the company",
  "platformCompaniesUi.restore.body":
    "The company becomes active again and returns to the companies list with all its data.",
  "platformCompaniesUi.restore.confirm": "Restore",
  "platformCompaniesUi.archive.archivedAt": "Archived at",

  "platformCompaniesUi.delete.title": "Delete the company permanently",
  "platformCompaniesUi.delete.body":
    "Deletes the company with all its accounts, data and files. This cannot be undone. Once confirmed, the company cannot be restored or activated, and its public files are removed first. If some cannot be removed, other public files may already be gone; you can retry the deletion or cancel it. The company link stays reserved.",
  "platformCompaniesUi.delete.button": "Delete the company permanently",
  "platformCompaniesUi.delete.blocked":
    "Cannot delete: only a suspended company with no contracts, invoices, payments, payment requests, expenses, salaries, or renter documents and messages can be deleted. Suspend or archive the company first.",
  "platformCompaniesUi.delete.contracts": "Contracts",
  "platformCompaniesUi.delete.invoices": "Invoices",
  "platformCompaniesUi.delete.concessionInvoices": "Concession invoices",
  "platformCompaniesUi.delete.payments": "Payments",
  "platformCompaniesUi.delete.paymentRequests": "Payment requests",
  "platformCompaniesUi.delete.expenses": "Expenses",
  "platformCompaniesUi.delete.salaries": "Salaries",
  "platformCompaniesUi.delete.renterHistory": "Renter documents and messages",
  "platformCompaniesUi.delete.inProgressTitle": "Deletion started and not finished",
  "platformCompaniesUi.delete.inProgressBody":
    "Deleting this company started but did not finish, so some of its public files may already be removed. It cannot be restored or activated until you retry the deletion or cancel it. Cancelling does not bring removed files back.",
  "platformCompaniesUi.delete.retry": "Retry the deletion",
  "platformCompaniesUi.delete.cancelDeletion": "Cancel the deletion",
  "platformCompaniesUi.delete.confirmLabel":
    "Type the company name in Arabic or English to confirm",
  "platformCompaniesUi.delete.confirm": "Delete permanently",

  "platformCompaniesUi.users.title": "Company accounts",
  "platformCompaniesUi.users.refresh": "Refresh",
  "platformCompaniesUi.users.create": "New account",
  "platformCompaniesUi.users.primaryOwner": "Primary owner",
  "platformCompaniesUi.users.role": "Role",
  "platformCompaniesUi.users.active": "Active",
  "platformCompaniesUi.users.inactive": "Suspended",
  "platformCompaniesUi.users.activate": "Activate",
  "platformCompaniesUi.users.deactivate": "Suspend",
  "platformCompaniesUi.users.resetPassword": "Reset the password",
  "platformCompaniesUi.users.mustChange": "Must change the password at the first sign-in",
  "platformCompaniesUi.users.empty": "This company has no accounts.",
  "platformCompaniesUi.users.create.title": "New account",
  "platformCompaniesUi.users.create.fullName": "Full name",
  "platformCompaniesUi.users.create.username": "Username (optional)",
  "platformCompaniesUi.users.create.email": "Email address (optional)",
  "platformCompaniesUi.users.create.phone": "Phone number (optional)",
  "platformCompaniesUi.users.create.role": "Role",
  "platformCompaniesUi.users.create.submit": "Create the account",
  "platformCompaniesUi.users.create.submitting": "Creating…",
  "platformCompaniesUi.users.tempPassword": "Temporary password",
  "platformCompaniesUi.users.tempPasswordWarning":
    "This password will not be shown again. Copy it now and hand it to the account's owner.",
  "platformCompaniesUi.users.cleanupWarning":
    "The password was changed, but some old sessions or reset links may not have been closed. Reset it again if in doubt.",
  "platformCompaniesUi.users.copy": "Copy",
  "platformCompaniesUi.users.copied": "The password was copied.",
  "platformCompaniesUi.users.password.title": "Reset the password",
  "platformCompaniesUi.users.password.body":
    "The account's current sessions are revoked, and its owner must change the password at the first sign-in.",
  "platformCompaniesUi.users.role.admin": "Administrator",
  "platformCompaniesUi.users.role.accountant": "Accountant",
  "platformCompaniesUi.users.role.collector": "Collector",
  "platformCompaniesUi.users.role.readonly": "Read only",
  "platformCompaniesUi.users.makeOwner": "Make primary owner",
  "platformCompaniesUi.users.makeOwner.title": "Set company primary owner",
  "platformCompaniesUi.users.makeOwner.body":
    "Primary owner status will be transferred to this account. Nobody inside the company will be able to delete, deactivate, or change its role.",
  "platformCompaniesUi.users.delete": "Delete",
  "platformCompaniesUi.users.delete.title": "Delete user account",
  "platformCompaniesUi.users.delete.body":
    "This account will be permanently deleted and will no longer be able to sign in.",
  "platformCompaniesUi.users.delete.ownerBody":
    "Warning: this account is the company's primary owner. Deleting it leaves the company without a primary owner until a new one is set.",
  "platformCompaniesUi.users.loadMore": "Load more",
  "platformCompaniesUi.users.loadingMore": "Loading…",
};
