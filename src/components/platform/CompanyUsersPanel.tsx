import { useCallback, useEffect, useRef, useState } from "react";

import { RESET_CLEANUP_FAILED } from "@/auth/passwordWriteCodes";
import {
  CompanyUserDialogs,
  EMPTY_PLATFORM_USER_FORM,
  type PlatformUserForm,
} from "@/components/platform/CompanyUserDialogs";
import { CompanyUsersTable } from "@/components/platform/CompanyUsersTable";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import {
  createPlatformCompanyUser,
  deletePlatformCompanyUser,
  fetchPlatformCompanyUsers,
  platformErrorMessage,
  resetPlatformCompanyUserPassword,
  setPlatformCompanyOwner,
  setPlatformCompanyUserActive,
} from "@/platform/platformFns";
import type { PlatformStaffRole, PlatformUserSummary } from "@/platform/users";

/** ما يعرضه لوحة حسابات الشركة. */
export interface CompanyUsersPanelProps {
  companyId: string;
}

/** حجم الصفحة الواحدة عند سرد حسابات الشركة. */
const PAGE_SIZE = 50;

/**
 * لوحة حسابات الشركة: عرض كل الحسابات، وإنشاؤها، وتعيين المالك الأساسي،
 * وإيقافها أو تفعيلها، وإعادة تعيين كلمة مرورها، وحذفها.
 *
 * The temporary password is shown once, in this panel, and cleared when the
 * panel is left: it is never written to a row, so there is nowhere else to
 * read it from.
 */
export function CompanyUsersPanel({ companyId }: CompanyUsersPanelProps) {
  const { t } = useI18n();
  const [rows, setRows] = useState<PlatformUserSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<PlatformUserSummary | null>(null);
  const [ownerTarget, setOwnerTarget] = useState<PlatformUserSummary | null>(null);
  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PlatformUserSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [tempPassword, setTempPassword] = useState<string | null>(null);
  // Set when the reset went through but a cleanup step after it failed.
  const [cleanupWarning, setCleanupWarning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<PlatformUserForm>(EMPTY_PLATFORM_USER_FORM);
  const listGenerationRef = useRef(0);

  /** يقرأ الصفحة الأولى من حسابات الشركة ويعرضها. */
  const loadUsers = useCallback(async () => {
    const generation = ++listGenerationRef.current;
    setLoading(true);
    setLoadingMore(false);
    try {
      const result = await fetchPlatformCompanyUsers({ companyId, limit: PAGE_SIZE, offset: 0 });
      if (generation !== listGenerationRef.current) return;
      setRows(result.rows);
      setTotal(result.count);
      setError(null);
    } catch (cause) {
      if (generation !== listGenerationRef.current) return;
      setError(platformErrorMessage(t, cause));
    } finally {
      if (generation === listGenerationRef.current) {
        setLoading(false);
      }
    }
  }, [companyId, t]);

  /** يقرأ الصفحة التالية من حسابات الشركة ويلحقها بالقائمة المعروضة. */
  async function loadMore() {
    const generation = listGenerationRef.current;
    setActionError(null);
    setLoadingMore(true);
    try {
      const result = await fetchPlatformCompanyUsers({
        companyId,
        limit: PAGE_SIZE,
        offset: rows.length,
      });
      if (generation !== listGenerationRef.current) return;
      setRows((current) => [...current, ...result.rows]);
      setTotal(result.count);
    } catch (cause) {
      if (generation !== listGenerationRef.current) return;
      setActionError(platformErrorMessage(t, cause));
    } finally {
      if (generation === listGenerationRef.current) {
        setLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  /** يضع قيمة حقل نصي من نموذج الإنشاء. */
  function setTextField(field: "fullName" | "username" | "email" | "phone", value: string) {
    setForm((current) => ({ ...current, [field]: value }));
  }

  /** يضع دور الحساب الجديد، من الأدوار التي يعرضها النموذج وحدها. */
  function setRole(role: PlatformStaffRole) {
    setForm((current) => ({ ...current, role }));
  }

  /** يوقّف حساباً أو يعيد تفعيله. */
  async function toggleActive(user: PlatformUserSummary) {
    setActionError(null);
    try {
      await setPlatformCompanyUserActive({
        companyId,
        userId: user.id,
        isActive: !user.isActive,
      });
      await loadUsers();
    } catch (cause) {
      setActionError(platformErrorMessage(t, cause));
    }
  }

  /** ينشئ حساباً جديداً ويعرض كلمة المرور المؤقتة مرة واحدة. */
  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    setCreateError(null);
    setBusy(true);
    try {
      const result = await createPlatformCompanyUser({
        companyId,
        fullName: form.fullName,
        username: form.username || null,
        email: form.email || null,
        phone: form.phone || null,
        role: form.role,
      });
      setTempPassword(result.tempPassword);
      setCleanupWarning(false);
      setCopied(false);
      setForm(EMPTY_PLATFORM_USER_FORM);
      setCreateOpen(false);
      await loadUsers();
    } catch (cause) {
      setCreateError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  /** يعيد تعيين كلمة مرور الحساب ويعرض الكلمة المؤقتة مرة واحدة. */
  async function confirmResetPassword() {
    if (!resetTarget) return;
    setActionError(null);
    setBusy(true);
    try {
      const result = await resetPlatformCompanyUserPassword({
        companyId,
        userId: resetTarget.id,
      });
      setTempPassword(result.tempPassword);
      setCleanupWarning(result.warning === RESET_CLEANUP_FAILED);
      setCopied(false);
      setResetTarget(null);
      await loadUsers();
    } catch (cause) {
      setActionError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  /** ينقل علامة المالك الأساسي للشركة إلى الحساب المحدد. */
  async function confirmMakeOwner() {
    if (!ownerTarget) return;
    setOwnerError(null);
    setBusy(true);
    try {
      await setPlatformCompanyOwner({
        companyId,
        userId: ownerTarget.id,
      });
      setOwnerTarget(null);
      setOwnerError(null);
      await loadUsers();
    } catch (cause) {
      setOwnerError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  /** يحذف حساب المستخدم المحدد من الشركة نهائياً. */
  async function confirmDeleteUser() {
    if (!deleteTarget) return;
    setDeleteError(null);
    setBusy(true);
    try {
      await deletePlatformCompanyUser({
        companyId,
        userId: deleteTarget.id,
      });
      setDeleteTarget(null);
      setDeleteError(null);
      await loadUsers();
    } catch (cause) {
      setDeleteError(platformErrorMessage(t, cause));
    } finally {
      setBusy(false);
    }
  }

  /** ينسخ كلمة المرور المؤقتة إلى حافظة المتصفح. */
  async function copyTempPassword(password: string) {
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
    } catch (cause) {
      setActionError(platformErrorMessage(t, cause));
    }
  }

  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t("platformCompaniesUi.users.title")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" disabled={loading} onClick={() => void loadUsers()}>
            {t("platformCompaniesUi.users.refresh")}
          </Button>
          <Button type="button" variant="outline" onClick={() => setCreateOpen(true)}>
            {t("platformCompaniesUi.users.create")}
          </Button>
        </div>
      </header>

      {tempPassword ? (
        <div className="space-y-2 rounded-xl border border-warning/40 bg-warning/10 p-4">
          <p className="text-sm font-medium">{t("platformCompaniesUi.users.tempPassword")}</p>
          <code
            dir="ltr"
            className="block select-all rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm"
          >
            {tempPassword}
          </code>
          <p className="text-xs text-muted-foreground">
            {t("platformCompaniesUi.users.tempPasswordWarning")}
          </p>
          {cleanupWarning ? (
            <p className="text-xs text-warning">{t("platformCompaniesUi.users.cleanupWarning")}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copyTempPassword(tempPassword)}
            >
              {t("platformCompaniesUi.users.copy")}
            </Button>
            {copied ? (
              <span role="status" className="text-xs text-muted-foreground">
                {t("platformCompaniesUi.users.copied")}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {actionError ? (
        <p className="text-sm text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}

      {loading ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t("common.loading")}
        </p>
      ) : error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t("platformCompaniesUi.users.empty")}
        </p>
      ) : (
        <>
          <CompanyUsersTable
            rows={rows}
            busy={busy}
            onToggleActive={(user) => void toggleActive(user)}
            onRequestResetPassword={setResetTarget}
            onRequestMakeOwner={(user) => {
              setOwnerError(null);
              setOwnerTarget(user);
            }}
            onRequestDelete={(user) => {
              setDeleteError(null);
              setDeleteTarget(user);
            }}
          />
          {rows.length < total ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                disabled={loadingMore || busy}
                onClick={() => void loadMore()}
              >
                {loadingMore
                  ? t("platformCompaniesUi.users.loadingMore")
                  : t("platformCompaniesUi.users.loadMore")}
              </Button>
            </div>
          ) : null}
        </>
      )}

      <CompanyUserDialogs
        createOpen={createOpen}
        onCreateOpenChange={(next) => {
          setCreateOpen(next);
          if (!next) {
            setCreateError(null);
            setForm(EMPTY_PLATFORM_USER_FORM);
          }
        }}
        form={form}
        onSetTextField={setTextField}
        onSetRole={setRole}
        onCreateSubmit={handleCreate}
        createError={createError}
        resetTarget={resetTarget}
        onCloseReset={() => setResetTarget(null)}
        onConfirmReset={() => void confirmResetPassword()}
        ownerTarget={ownerTarget}
        onCloseOwner={() => {
          setOwnerTarget(null);
          setOwnerError(null);
        }}
        onConfirmOwner={() => void confirmMakeOwner()}
        ownerError={ownerError}
        deleteTarget={deleteTarget}
        onCloseDelete={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirmDelete={() => void confirmDeleteUser()}
        deleteError={deleteError}
        busy={busy}
      />
    </section>
  );
}
