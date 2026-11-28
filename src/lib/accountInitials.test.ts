/**
 * أحرف دائرة الحساب ودور الموظف الظاهر في قائمة الحساب.
 */
import { describe, expect, it } from "vitest";

import { accountInitials } from "@/lib/accountInitials";
import { primaryStaffRole } from "@/lib/primaryStaffRole";

describe("accountInitials", () => {
  it.each([
    ["Waleed Mohamed", "WM"],
    ["وليد محمد علي", "وم"],
    ["collector", "C"],
    ["beta.collector@auth.ijary.invalid", "BC"],
    ["  ", "?"],
    [null, "?"],
  ])("gives %j the initials %j", (name, expected) => {
    expect(accountInitials(name)).toBe(expected);
  });
});

describe("primaryStaffRole", () => {
  it("shows the widest staff role a person holds", () => {
    expect(primaryStaffRole(["readonly", "accountant"])).toBe("accountant");
    expect(primaryStaffRole(["collector", "admin"])).toBe("admin");
  });

  it("ignores the renter role", () => {
    expect(primaryStaffRole(["tenant", "collector"])).toBe("collector");
    expect(primaryStaffRole(["tenant"])).toBeNull();
  });
});
