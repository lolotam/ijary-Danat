import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useI18n } from "@/i18n/provider";
import type { PlatformUserSummary } from "@/platform/users";

/** خصائص جدول حسابات الشركة في لوحة المنصة. */
export interface CompanyUsersTableProps {
  rows: PlatformUserSummary[];
  busy: boolean;
  onToggleActive: (user: PlatformUserSummary) => void;
  onRequestResetPassword: (user: PlatformUserSummary) => void;
  onRequestMakeOwner: (user: PlatformUserSummary) => void;
  onRequestDelete: (user: PlatformUserSummary) => void;
}

/**
 * جدول حسابات الشركة: يعرض المالك الأساسي وأدوار كل حساب وحالته وإجراءات الإدارة.
 */
export function CompanyUsersTable({
  rows,
  busy,
  onToggleActive,
  onRequestResetPassword,
  onRequestMakeOwner,
  onRequestDelete,
}: CompanyUsersTableProps) {
  const { t } = useI18n();

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("common.name")}</TableHead>
            <TableHead>{t("platformCompaniesUi.users.role")}</TableHead>
            <TableHead>{t("common.status")}</TableHead>
            <TableHead>{t("platformCompaniesUi.column.created")}</TableHead>
            <TableHead>{t("common.actions")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const canMakeOwner = !row.isCompanyOwner && row.isActive && row.roles.includes("admin");
            return (
              <TableRow key={row.id}>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{row.displayName ?? row.username ?? "—"}</span>
                    {row.isCompanyOwner ? (
                      <Badge variant="secondary">
                        {t("platformCompaniesUi.users.primaryOwner")}
                      </Badge>
                    ) : null}
                  </div>
                  {row.mustChangePassword ? (
                    <span className="block text-xs text-muted-foreground">
                      {t("platformCompaniesUi.users.mustChange")}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-xs">
                  {row.roles.map((role) => t(`platformCompaniesUi.users.role.${role}`)).join("، ")}
                </TableCell>
                <TableCell>
                  <Badge variant={row.isActive ? "success" : "warning"}>
                    {row.isActive
                      ? t("platformCompaniesUi.users.active")
                      : t("platformCompaniesUi.users.inactive")}
                  </Badge>
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs tabular-nums">
                  <time dateTime={row.createdAt}>{row.createdAt.slice(0, 10)}</time>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onToggleActive(row)}
                    >
                      {row.isActive
                        ? t("platformCompaniesUi.users.deactivate")
                        : t("platformCompaniesUi.users.activate")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => onRequestResetPassword(row)}
                    >
                      {t("platformCompaniesUi.users.resetPassword")}
                    </Button>
                    {canMakeOwner ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onRequestMakeOwner(row)}
                      >
                        {t("platformCompaniesUi.users.makeOwner")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => onRequestDelete(row)}
                    >
                      {t("platformCompaniesUi.users.delete")}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
