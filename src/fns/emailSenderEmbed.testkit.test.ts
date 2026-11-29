import { describe, expect, test } from "vitest";
import { PROVIDER_CONFIGS_EMBED, requestsProviderEmbed } from "./emailSenderEmbed.testkit";

describe("requestsProviderEmbed", () => {
  test.each([
    ["a quoted alias holding a parenthesis", `"odd (name":name_en, ${PROVIDER_CONFIGS_EMBED}`],
    ["a quoted alias holding an escaped quote", `"a\\"b":name_en, ${PROVIDER_CONFIGS_EMBED}`],
  ])("finds the embed after %s", (_label, columns) => {
    expect(requestsProviderEmbed(columns)).toBe(true);
  });

  test("an aliased embed does not count", () => {
    expect(requestsProviderEmbed(`name_en, rows:${PROVIDER_CONFIGS_EMBED}`)).toBe(false);
  });
});
