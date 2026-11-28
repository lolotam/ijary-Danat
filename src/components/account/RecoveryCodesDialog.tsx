import { Copy, Download } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";

export interface RecoveryCodesDialogProps {
  /** الرموز الجديدة لهذا الحساب، ولا تُعرض إلا في هذه النافذة مرة واحدة. */
  codes: string[];
  /** يُستدعى بعد تأكيد المستخدم أنه حفظ الرموز. */
  onSaved: () => void;
}

/**
 * نافذة تُظهر رموز الاستعادة مرة واحدة، وتتيح نسخها أو تنزيلها قبل إغلاقها.
 *
 * The server never stores the plain codes, so this dialog is the only chance
 * to keep them. It therefore refuses every dismissal that is not the
 * confirmation button: Escape, a click outside and the close cross would all
 * throw the codes away, and the only way back is a brand new set.
 */
export function RecoveryCodesDialog({ codes, onSaved }: RecoveryCodesDialogProps) {
  const { t, dir } = useI18n();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  /**
   * ينسخ الرموز العشرة إلى الحافظة، ويخبر المستخدم إن منع المتصفح ذلك.
   */
  async function copyAll() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopied(true);
      setCopyFailed(false);
    } catch (cause) {
      console.warn("[account/recovery-codes] clipboard unavailable", cause);
      setCopied(false);
      setCopyFailed(true);
    }
  }

  /**
   * ينزّل الرموز ملف نصوص يمكن الاحتفاظ به في مدير كلمات مرور.
   */
  function download() {
    const file = new Blob([`${codes.join("\n")}\n`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = "ijary-recovery-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Dialog
      open={codes.length > 0}
      // Every dismissal is refused: the codes live only in this window, so
      // the confirmation button is the one way out.
      onOpenChange={() => undefined}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[90vh] overflow-y-auto sm:max-w-md"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t("account.recoveryCodes.title")}</DialogTitle>
          <DialogDescription>{t("account.recoveryCodes.warning")}</DialogDescription>
        </DialogHeader>
        <ol className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/40 p-3">
          {codes.map((code) => (
            <li
              key={code}
              dir="ltr"
              className="rounded-md bg-background px-2 py-2 text-center font-mono text-sm tracking-wider"
            >
              {code}
            </li>
          ))}
        </ol>
        {copyFailed && (
          <p className="text-sm text-destructive" role="alert">
            {t("account.recoveryCodes.copyFailed")}
          </p>
        )}
        <div className="flex flex-wrap gap-2" dir={dir}>
          <Button type="button" variant="outline" onClick={() => void copyAll()}>
            <Copy className="size-4" />
            {copied ? t("account.recoveryCodes.copied") : t("account.recoveryCodes.copy")}
          </Button>
          <Button type="button" variant="outline" onClick={download}>
            <Download className="size-4" />
            {t("account.recoveryCodes.download")}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onSaved}>
            {t("account.recoveryCodes.saved")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
