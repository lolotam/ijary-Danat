import { describe, expect, test } from "vitest";

import {
  classifyIdentifier,
  kuwaitE164,
  loginIdentifierToEmail,
  nationalPhoneDigits,
  syntheticAuthEmail,
} from "./loginIdentity";

describe("loginIdentifierToEmail", () => {
  test.each([
    ["admin", "admin@users.local"],
    [" Admin ", "admin@users.local"],
    ["someone@example.com", "someone@example.com"],
    ["  Someone@Example.COM ", "someone@example.com"],
  ])("%s -> %s", (input, expected) => {
    expect(loginIdentifierToEmail(input)).toBe(expected);
  });
});

describe("syntheticAuthEmail", () => {
  /*
   * R3 pins the exact form: derived from the user id, at the reserved
   * non-deliverable `.invalid` TLD. Every sign-in path recomputes this address
   * from the resolved profile id, so the spelling is a cross-module contract.
   */
  test.each([
    [
      "a0000000-0000-4000-8000-000000000001",
      "a0000000-0000-4000-8000-000000000001@auth.ijary.invalid",
    ],
    [
      "b0000000-0000-4000-8000-000000000002",
      "b0000000-0000-4000-8000-000000000002@auth.ijary.invalid",
    ],
  ])("%s -> %s", (userId, expected) => {
    expect(syntheticAuthEmail(userId)).toBe(expected);
  });
});

describe("nationalPhoneDigits", () => {
  /*
   * The whole point of the feature. `profiles.phone` is free text, so the same
   * mobile is stored in whatever shape the person entering it preferred. Exact
   * string matching would make mobile login fail for almost everyone while
   * looking complete, so every one of these must collapse to the same value.
   */
  test.each([
    "51234567",
    "+96551234567",
    "+965 5123 4567",
    "00965-51234567",
    "965 51234567",
    "(965) 5123-4567",
  ])("%s identifies the same subscriber", (input) => {
    expect(nationalPhoneDigits(input)).toBe("51234567");
  });

  test.each([null, undefined, "", "1234567", "abc"])(
    "%s is not enough digits to identify anyone",
    (input) => {
      // Returning null rather than a short string matters: a suffix comparison
      // against "234567" would match unrelated numbers ending in those digits.
      expect(nationalPhoneDigits(input)).toBeNull();
    },
  );
});

describe("classifyIdentifier", () => {
  test.each([
    ["someone@example.com", "email"],
    ["51234567", "phone"],
    ["+965 5123 4567", "phone"],
    ["testtenant0731", "username"],
    // Usernames may contain digits; only an all-digits value is a phone attempt.
    ["user2024", "username"],
    // Too short to be a number, so it falls through to username rather than
    // being classified as a phone that can never match.
    ["12345", "username"],
  ])("%s is a %s", (input, expected) => {
    expect(classifyIdentifier(input)).toBe(expected);
  });
});

describe("kuwaitE164", () => {
  test.each([
    ["51234567", "bare 8 digits"],
    ["+965 5123 4567", "+965 with spaces"],
    ["00965-51234567", "00965 with a dash"],
    ["965 51234567", "965 without +"],
    ["(965) 5123.4567", "parentheses and a dot"],
    ["  +96551234567  ", "surrounding whitespace"],
  ])("normalizes %s (%s) to +96551234567", (input) => {
    expect(kuwaitE164(input)).toBe("+96551234567");
  });

  test.each([
    ["1234567", "too few digits"],
    ["9655123456789", "too many digits"],
    ["+44 7700 900123", "another country"],
    ["+1 234 567 89", "foreign + prefix totalling 8 national digits"],
    ["0044 5123 4567", "foreign 00 prefix"],
    ["+965 5123 456", "+965 with 7 digits"],
    ["abc51234567", "letters before the number"],
    ["5123x4567", "letter inside the number"],
    ["5123/4567", "slash is not a separator"],
    ["51+234567", "+ not at the start"],
    ["5123	4567", "a tab is not a separator"],
    ["", "empty"],
    [null, "null"],
  ])("refuses %s (%s)", (input: string | null, _label: string) => {
    expect(kuwaitE164(input)).toBeNull();
  });
});
