import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/company/requireIntegration", () => ({
  requireIntegrationVisible: vi.fn().mockResolvedValue(undefined),
  loadHiddenIntegrations: vi.fn().mockResolvedValue(new Set()),
  loadVisibleIntegrations: vi.fn().mockResolvedValue([]),
}));

const { state, sendWithResendMock, recordSentResendMessageMock } = vi.hoisted(() => ({
  sendWithResendMock: vi.fn(),
  recordSentResendMessageMock: vi.fn(),
  state: {
    resolvedSender: {
      option: "resend" as "platform" | "resend" | "smtp",
      mode: "own" as "own" | "platform" | "none",
      providers: [
        {
          provider: "resend" as "resend" | "smtp",
          config: { __decrypted_secret: "re_own_decrypted" } as Record<string, unknown>,
          from: "no-reply@danat-future.com",
        },
      ],
      from: "no-reply@danat-future.com",
      replyTo: "info@danat-future.com" as string | null,
    },
  },
}));

vi.mock("@tanstack/react-start", () => {
  const fn: any = (input: { context?: unknown; data: unknown }) =>
    fn._handler({
      data: input.data,
      context: input.context ?? { userId: "user-1", supabase: {} },
    });
  fn.middleware = vi.fn().mockReturnValue(fn);
  // `gmailSend` is pulled in transitively (for `plainTextFrom`) and builds
  // itself with `.inputValidator`, so the double needs both spellings.
  fn.inputValidator = vi.fn().mockReturnValue(fn);
  fn.validator = vi.fn().mockReturnValue(fn);
  fn.handler = vi.fn().mockImplementation((h: any) => {
    fn._handler = h;
    return fn;
  });
  return {
    createServerFn: vi.fn().mockReturnValue(fn),
    createMiddleware: vi.fn().mockReturnValue({
      server: vi.fn().mockImplementation((middlewareFn: any) => middlewareFn),
    }),
  };
});

vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/fns/requirePermission", () => ({ requirePermission: vi.fn() }));
vi.mock("@/company/requestCompany.server", () => ({
  requireRequestCompany: () => ({
    id: "00000000-0000-4000-8000-000000000001",
    slug: "danat",
    status: "active",
    host: "danat.ijary.app",
  }),
}));

vi.mock("@/company/companyClient.server", () => ({
  companyClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () =>
          Promise.resolve({
            data: table === "option_lists" ? { id: "list-1" } : null,
            error: null,
          }),
        then: (onFulfilled: (value: unknown) => unknown) =>
          Promise.resolve({
            data: table === "option_list_items" ? [{ value: "no-reply@danat-future.com" }] : [],
            error: null,
          }).then(onFulfilled),
      };
      return chain;
    },
  }),
}));

vi.mock("@/fns/emailSender.server", () => ({
  resolveEmailSender: vi.fn(async () => state.resolvedSender),
}));
vi.mock("@/fns/publicBranding.server", () => ({
  readPublicBranding: vi.fn(async () => ({})),
}));
vi.mock("@/lib/providers/resend", () => ({ sendWithResend: sendWithResendMock }));
vi.mock("@/lib/recordSentResendMessage", () => ({
  recordSentResendMessage: recordSentResendMessageMock,
}));

const { resendMailboxSend, resendMailboxSendSchema } = await import("@/fns/resendMailboxSend");

/**
 * المخطّط يُختبر مباشرة لا عبر المعالج.
 *
 * The shared `createServerFn` test double skips `.validator()`, so a schema
 * asserted only through the handler never actually runs and every one of these
 * cases would pass vacuously.
 */
describe("resendMailboxSendSchema", () => {
  const base = {
    from: "no-reply@danat-future.com",
    to: ["tenant@example.com"],
    subject: "Rent invoice",
    body: "Body",
  };

  it("accepts a Bcc-only message", () => {
    // Exactly the shape "send to all tenants" produces. Requiring a visible
    // recipient would reject a legitimate send.
    const parsed = resendMailboxSendSchema.parse({
      from: base.from,
      bcc: ["a@example.com", "b@example.com"],
      subject: "Notice",
    });
    expect(parsed.bcc).toHaveLength(2);
    expect(parsed.to).toEqual([]);
  });

  it("rejects a message with no recipient of any kind", () => {
    expect(() =>
      resendMailboxSendSchema.parse({ from: base.from, subject: "Notice" }),
    ).toThrowError();
  });

  it("rejects a message with neither subject nor body", () => {
    expect(() =>
      resendMailboxSendSchema.parse({ from: base.from, to: ["a@example.com"] }),
    ).toThrowError();
  });

  it("rejects a malformed sender address", () => {
    expect(() => resendMailboxSendSchema.parse({ ...base, from: "not-an-address" })).toThrowError();
  });

  it("rejects a malformed recipient address", () => {
    expect(() => resendMailboxSendSchema.parse({ ...base, to: ["nope"] })).toThrowError();
  });

  it("defaults the optional collections rather than leaving them undefined", () => {
    const parsed = resendMailboxSendSchema.parse(base);
    expect(parsed.cc).toEqual([]);
    expect(parsed.bcc).toEqual([]);
    expect(parsed.attachments).toEqual([]);
  });

  it("accepts a subject with no body when html carries the content", () => {
    const parsed = resendMailboxSendSchema.parse({
      from: base.from,
      to: base.to,
      subject: "",
      html: "<p>Hello</p>",
    });
    expect(parsed.html).toBe("<p>Hello</p>");
  });
});

describe("resendMailboxSend (D13)", () => {
  const validInput = {
    from: "no-reply@danat-future.com",
    to: ["renter@example.com"],
    cc: [],
    bcc: [],
    subject: "Test",
    body: "Hello",
    attachments: [],
  };

  beforeEach(() => {
    sendWithResendMock.mockReset().mockResolvedValue({ messageId: "resend-msg-1" });
    recordSentResendMessageMock.mockReset().mockResolvedValue(undefined);
    state.resolvedSender = {
      option: "resend",
      mode: "own",
      providers: [
        {
          provider: "resend",
          config: { __decrypted_secret: "re_own_decrypted" },
          from: "no-reply@danat-future.com",
        },
      ],
      from: "no-reply@danat-future.com",
      replyTo: "info@danat-future.com",
    };
  });

  it("sends using the resolver's decrypted key when option is resend", async () => {
    const res = await resendMailboxSend({ data: validInput });
    expect(res).toEqual({ id: "resend-msg-1" });
    expect(sendWithResendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { __decrypted_secret: "re_own_decrypted" },
        from: "no-reply@danat-future.com",
      }),
    );
  });

  it.each([
    {
      option: "platform" as const,
      mode: "platform" as const,
      providers: [
        { provider: "resend", config: { secret_env: "RESEND_API_KEY" }, from: "p@ijary.app" },
      ],
      from: "p@ijary.app",
      replyTo: null,
    },
    {
      option: "smtp" as const,
      mode: "own" as const,
      providers: [{ provider: "smtp", config: { host: "smtp.test" }, from: "m@danat.test" }],
      from: "m@danat.test",
      replyTo: null,
    },
  ])("refuses with MAILBOX_NEEDS_OWN_RESEND when option is $option", async (sender) => {
    // Platform credentials (or the company's SMTP) must never carry mailbox mail.
    state.resolvedSender = sender as typeof state.resolvedSender;

    await expect(resendMailboxSend({ data: validInput })).rejects.toThrow(
      "MAILBOX_NEEDS_OWN_RESEND",
    );
    expect(sendWithResendMock).not.toHaveBeenCalled();
  });

  it("asks the resolver for the own Resend option, so another option is refused before any decrypt", async () => {
    const { resolveEmailSender } = await import("@/fns/emailSender.server");
    await resendMailboxSend({ data: validInput }).catch(() => undefined);
    expect(resolveEmailSender).toHaveBeenCalledWith(
      expect.objectContaining({ requiredOption: "resend" }),
    );
  });
});
