import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useI18n } from "@/i18n/provider";
import type { PlatformStaffRole, PlatformUserSummary } from "@/platform/users";

/** الأدوار التي يمنحها المشرف العام، مع مفتاح ترجمة كل منها. */
const STAFF_ROLES: ReadonlyArray<{ role: PlatformStaffRole; labelKey: string }> = [
  { role: "admin", labelKey: "platformCompaniesUi.users.role.admin" },
  { role: "accountant", labelKey: "platformCompaniesUi.users.role.accountant" },
  { role: "collector", labelKey: "platformCompaniesUi.users.role.collector" },
  { role: "readonly", labelKey: "platformCompaniesUi.users.role.readonly" },
];

/** حقول نموذج إنشاء حساب. */
export interface PlatformUserForm {
  fullName: string;
  username: string;
  email: string;
  phone: string;
  role: PlatformStaffRole;
}

/** نموذج فارغ، حتى لا تتسرّب قيمة حقل إلى الحساب التالي. */
export const EMPTY_PLATFORM_USER_FORM: PlatformUserForm = {
  fullName: "",
  username: "",
  email: "",
  phone: "",
  role: "readonly",
};

/** خصائص حوارات لوحة حسابات الشركة. */
export interface CompanyUserDialogsProps {
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
  form: PlatformUserForm;
  onSetTextField: (field: "fullName" | "username" | "email" | "phone", value: string) => void;
  onSetRole: (role: PlatformStaffRole) => void;
  onCreateSubmit: (event: React.FormEvent) => void;
  createError: string | null;
  resetTarget: PlatformUserSummary | null;
  onCloseReset: () => void;
  onConfirmReset: () => void;
  ownerTarget: PlatformUserSummary | null;
  onCloseOwner: () => void;
  onConfirmOwner: () => void;
  ownerError: string | null;
  deleteTarget: PlatformUserSummary | null;
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
  deleteError: string | null;
  busy: boolean;
}

/**
 * حوارات إنشاء حساب الشركة وتأكيد إعادة تعيين كلمة المرور ونقل الملكية والحذف.
 */
export function CompanyUserDialogs({
  createOpen,
  onCreateOpenChange,
  form,
  onSetTextField,
  onSetRole,
  onCreateSubmit,
  createError,
  resetTarget,
  onCloseReset,
  onConfirmReset,
  ownerTarget,
  onCloseOwner,
  onConfirmOwner,
  ownerError,
  deleteTarget,
  onCloseDelete,
  onConfirmDelete,
  deleteError,
  busy,
}: CompanyUserDialogsProps) {
  const { t } = useI18n();

  return (
    <>
      <Dialog open={createOpen} onOpenChange={onCreateOpenChange}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("platformCompaniesUi.users.create.title")}</DialogTitle>
            <DialogDescription>
              {t("platformCompaniesUi.users.tempPasswordWarning")}
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={onCreateSubmit}>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-user-full-name" required>
                {t("platformCompaniesUi.users.create.fullName")}
              </Label>
              <Input
                id="platform-user-full-name"
                value={form.fullName}
                onChange={(event) => onSetTextField("fullName", event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid gap-1.5">
                <Label htmlFor="platform-user-username">
                  {t("platformCompaniesUi.users.create.username")}
                </Label>
                <Input
                  id="platform-user-username"
                  dir="ltr"
                  value={form.username}
                  onChange={(event) => onSetTextField("username", event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="platform-user-email">
                  {t("platformCompaniesUi.users.create.email")}
                </Label>
                <Input
                  id="platform-user-email"
                  type="email"
                  value={form.email}
                  onChange={(event) => onSetTextField("email", event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="platform-user-phone">
                  {t("platformCompaniesUi.users.create.phone")}
                </Label>
                <Input
                  id="platform-user-phone"
                  type="tel"
                  value={form.phone}
                  onChange={(event) => onSetTextField("phone", event.target.value)}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="platform-user-role" required>
                {t("platformCompaniesUi.users.create.role")}
              </Label>
              <Select
                value={form.role}
                onValueChange={(value) => {
                  const match = STAFF_ROLES.find((entry) => entry.role === value);
                  if (match) onSetRole(match.role);
                }}
              >
                <SelectTrigger id="platform-user-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STAFF_ROLES.map((entry) => (
                    <SelectItem key={entry.role} value={entry.role}>
                      {t(entry.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {createError ? (
              <p className="text-sm text-destructive" role="alert">
                {createError}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onCreateOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy
                  ? t("platformCompaniesUi.users.create.submitting")
                  : t("platformCompaniesUi.users.create.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={resetTarget !== null}
        onOpenChange={(next) => {
          if (!next) onCloseReset();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("platformCompaniesUi.users.password.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("platformCompaniesUi.users.password.body")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </AlertDialogCancel>
            <Button onClick={onConfirmReset} disabled={busy || resetTarget === null}>
              {t("common.confirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={ownerTarget !== null}
        onOpenChange={(next) => {
          if (!next) onCloseOwner();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("platformCompaniesUi.users.makeOwner.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("platformCompaniesUi.users.makeOwner.body")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {ownerError ? (
            <p className="text-sm text-destructive" role="alert">
              {ownerError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </AlertDialogCancel>
            <Button onClick={onConfirmOwner} disabled={busy || ownerTarget === null}>
              {t("common.confirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) onCloseDelete();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("platformCompaniesUi.users.delete.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.isCompanyOwner
                ? t("platformCompaniesUi.users.delete.ownerBody")
                : t("platformCompaniesUi.users.delete.body")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <p className="text-sm text-destructive" role="alert">
              {deleteError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={onConfirmDelete}
              disabled={busy || deleteTarget === null}
            >
              {t("common.confirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
