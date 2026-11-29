/**
 * يستخرج حرفين من اسم الحساب لدائرة الصورة الرمزية في الترويسة.
 *
 * The first letter of the first two words, so "Waleed Mohamed" gives "WM" and
 * "وليد محمد" gives "وم". A single word gives its first letter; an email gives
 * the first letter of the part before "@". Letters are taken as whole code
 * points, so a name in any script keeps its first character intact.
 */
export function accountInitials(name: string | null | undefined): string {
  const base = (name ?? "").trim().split("@")[0] ?? "";
  const words = base.split(/[\s._-]+/).filter(Boolean);
  const initials = words
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? "")
    .join("");
  return initials.toLocaleUpperCase() || "?";
}
