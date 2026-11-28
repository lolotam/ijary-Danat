import { Link } from "@tanstack/react-router";
import { LogOut, UserCog } from "lucide-react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/i18n/provider";
import { accountInitials } from "@/lib/accountInitials";

/** صفحة الحساب لكل لوحة. */
export type AccountPagePath = "/admin/account" | "/portal/account" | "/platform/account";

export interface AccountMenuProps {
  /** الاسم الظاهر للحساب. */
  name: string;
  /** دور الحساب كما يُقرأ للمستخدم (مدير، مستأجر، مشرف المنصة…). */
  roleLabel: string;
  /** صفحة الحساب في اللوحة الحالية. */
  accountPath: AccountPagePath;
  /** معاملات البحث التي تُحمل مع الرابط (معاينة بوابة مستأجر مثلاً). */
  accountSearch?: Record<string, string>;
  onSignOut: () => Promise<void> | void;
}

/**
 * قائمة الحساب في ترويسة اللوحة: الأحرف الأولى، الاسم والدور، رابط الحساب، والخروج.
 *
 * One menu for the three panels, so "my account" and "sign out" are always in
 * the same place. The trigger is a 44px circle on touch screens and never
 * shrinks, since it now carries the sign-out that used to have its own button.
 */
export function AccountMenu({
  name,
  roleLabel,
  accountPath,
  accountSearch,
  onSignOut,
}: AccountMenuProps) {
  const { t, dir } = useI18n();
  return (
    <DropdownMenu dir={dir}>
      <DropdownMenuTrigger
        aria-label={t("account.menu.open")}
        className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Avatar className="size-9 pointer-coarse:size-11">
          <AvatarFallback className="bg-accent/15 text-xs font-semibold text-accent">
            {accountInitials(name)}
          </AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="space-y-0.5">
          <span className="block truncate text-sm font-semibold">{name}</span>
          <span className="block text-xs font-normal text-muted-foreground">{roleLabel}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to={accountPath} search={accountSearch ?? {}}>
            <UserCog className="size-4" />
            {t("account.menu.settings")}
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void onSignOut()}>
          <LogOut className="size-4" />
          {t("account.menu.signOut")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
