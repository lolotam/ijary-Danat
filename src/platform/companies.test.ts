import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callerRpc: vi.fn(),
  getRequest: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  createUser: vi.fn(),
  updateUserById: vi.fn(),
  deleteUser: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mocks.getRequest }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
    auth: {
      admin: {
        createUser: mocks.createUser,
        updateUserById: mocks.updateUserById,
        deleteUser: mocks.deleteUser,
      },
    },
  },
}));

import { platformCreateCompany, platformUpdateCompany } from "./companies";
import { platformListCompanies } from "./companyList";
import { PLATFORM_ADMIN_REQUIRED } from "./requirePlatformAdmin.server";
import { SLUG_IMMUTABLE, SLUG_INVALID, SLUG_RESERVED, SLUG_TAKEN } from "./slug";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

/** نتيجة استعلام واحدة: ما يرد به، وكم صفاً يعود. */
interface QueryOutcome {
  data?: unknown;
  error?: { message: string } | null;
  count?: number | null;
}

/** كتابة واحدة سجّلها الاستعلام الوهمي. */
interface RecordedWrite {
  table: string;
  method: string;
  payload?: unknown;
}

/**
 * يثبّت قاعدة بيانات وهمية: تحفظ كل كتابة وتردّ بما يحدده الاختبار.
 *
 * The responses are keyed by `table:method` — `companies:insert`,
 * `companies:update`, `seed_company_defaults` — because one table is read and
 * written in different shapes inside the same operation.
 */
function installFakeDatabase(responses: Record<string, QueryOutcome> = {}): {
  writes: RecordedWrite[];
} {
  const writes: RecordedWrite[] = [];
  const outcomeFor = (key: string): QueryOutcome => responses[key] ?? { data: null, error: null };

  mocks.from.mockImplementation((table: string) => {
    let writeMethod: string | null = null;

    const chain: Record<string, unknown> = {};
    const methods = [
      "select",
      "insert",
      "upsert",
      "update",
      "delete",
      "eq",
      "neq",
      "ilike",
      "in",
      "or",
      "order",
      "range",
      "limit",
      "offset",
      "is",
      "not",
      "gte",
      "gt",
      "lt",
    ];
    for (const method of methods) {
      chain[method] = vi.fn((...args: unknown[]) => {
        if (
          method === "insert" ||
          method === "upsert" ||
          method === "update" ||
          method === "delete"
        ) {
          writeMethod = method;
          writes.push({ table, method, payload: args[0] });
        }
        return chain;
      });
    }

    const result = () => {
      const outcome = outcomeFor(`${table}:${writeMethod ?? "select"}`);
      return Promise.resolve({
        data: outcome.data ?? null,
        error: outcome.error ?? null,
        count: outcome.count ?? null,
      });
    };

    chain.single = vi.fn(result);
    chain.maybeSingle = vi.fn(result);
    chain.then = (onFulfilled: unknown, onRejected: unknown) =>
      result().then(
        onFulfilled as (value: unknown) => unknown,
        onRejected as (reason: unknown) => unknown,
      );

    return chain;
  });

  // Like PostgREST, a row-returning function answers with an array unless the
  // call asks for one object with `.single()`.
  mocks.rpc.mockImplementation((fn: string) => {
    const outcome = outcomeFor(fn);
    const answer = { data: outcome.data ?? null, error: outcome.error ?? null };
    const single = () => {
      if (answer.error || !Array.isArray(answer.data)) return Promise.resolve(answer);
      return Promise.resolve(
        answer.data.length === 1
          ? { data: answer.data[0], error: null }
          : {
              data: null,
              error: { message: "JSON object requested, multiple (or no) rows returned" },
            },
      );
    };
    return Object.assign(Promise.resolve(answer), { single: vi.fn(single) });
  });

  return { writes };
}

/** يكتب الاختبار على الجدول نفسه أكثر من مرة؛ هذا يختار واحدة بعينها. */
function writeTo(
  writes: RecordedWrite[],
  table: string,
  method: string,
): RecordedWrite | undefined {
  return writes.find((write) => write.table === table && write.method === method);
}

/** صف شركة كما تقرؤه اللوحة. */
const COMPANY_ROW = {
  id: COMPANY_ID,
  slug: "acme",
  name_ar: "أكمي",
  name_en: "Acme",
  status: "active",
  email: "hello@acme.test",
  phone: "51234567",
  whatsapp: null,
  address_ar: null,
  address_en: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00.123456+00:00",
};

/** نسخة الصف التي حمّلتها الصفحة قبل الحفظ. */
const LOADED_VERSION = COMPANY_ROW.updated_at;

describe("the platform company operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
    vi.stubEnv("PLATFORM_ROOT_HOST", "ijary.app");

    const token = `header.${Buffer.from(
      JSON.stringify({ sub: ADMIN_ID, aal: "aal2" }),
      "utf8",
    ).toString("base64url")}.signature`;

    mocks.getRequest.mockReturnValue({
      headers: {
        get: (name: string) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
      },
    });
    mocks.createClient.mockReturnValue({ rpc: mocks.callerRpc });
    mocks.callerRpc.mockResolvedValue({ data: true, error: null });
    mocks.createUser.mockImplementation(async (attributes: { id: string }) => ({
      data: { user: { id: attributes.id } },
      error: null,
    }));
    mocks.updateUserById.mockResolvedValue({ data: {}, error: null });
    mocks.deleteUser.mockResolvedValue({ data: null, error: null });
  });

  describe("platformCreateCompany", () => {
    const CREATION = {
      nameAr: "أكمي",
      nameEn: "Acme",
      slug: "acme",
      firstAdmin: { fullName: "Amina", username: "amina", email: "amina@acme.test" },
    };

    it("creates the company, its subdomain row and its defaults from the platform catalogue", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
      });

      await platformCreateCompany(CREATION);

      expect(writeTo(writes, "companies", "insert")?.payload).toMatchObject({
        name_ar: "أكمي",
        name_en: "Acme",
        slug: "acme",
      });
      expect(writeTo(writes, "company_domains", "insert")?.payload).toEqual({
        company_id: COMPANY_ID,
        host: "acme.ijary.app",
        kind: "subdomain",
        is_primary: true,
        verification_status: "verified",
      });
      expect(mocks.rpc).toHaveBeenCalledWith("seed_company_defaults", { _company_id: COMPANY_ID });
    });

    it("creates the first administrator with a password that must be changed", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
      });

      const result = await platformCreateCompany(CREATION);

      expect(result.tempPassword).toBeTruthy();
      expect(writeTo(writes, "profiles", "upsert")?.payload).toMatchObject({
        company_id: COMPANY_ID,
        username: "amina",
        display_name: "Amina",
        email: "amina@acme.test",
        is_active: true,
        must_change_password: true,
      });
      expect(writeTo(writes, "user_roles", "insert")?.payload).toMatchObject({
        company_id: COMPANY_ID,
        role: "admin",
        granted_by: ADMIN_ID,
      });
      expect(mocks.rpc).toHaveBeenCalledWith("platform_set_company_owner", {
        p_company_id: COMPANY_ID,
        p_user_id: expect.any(String),
        p_actor_id: ADMIN_ID,
        p_only_if_unowned: true,
      });
    });

    it("writes one audit row and keeps the temporary password out of it", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
      });

      const result = await platformCreateCompany(CREATION);

      const audits = writes.filter((write) => write.table === "platform_audit_log");
      expect(audits).toHaveLength(1);
      expect(audits[0].payload).toMatchObject({
        action: "company.create",
        entity: "company",
        entity_id: COMPANY_ID,
        company_id: COMPANY_ID,
        actor_id: ADMIN_ID,
        after: { slug: "acme", host: "acme.ijary.app" },
      });
      expect(JSON.stringify(audits[0].payload)).not.toContain(result.tempPassword);
    });

    it("returns the company id, its address and the temporary password", async () => {
      installFakeDatabase({ "companies:insert": { data: { id: COMPANY_ID } } });

      await expect(platformCreateCompany(CREATION)).resolves.toMatchObject({
        companyId: COMPANY_ID,
        host: "acme.ijary.app",
      });
    });

    it("refuses a short name the database would refuse", async () => {
      installFakeDatabase();

      await expect(platformCreateCompany({ ...CREATION, slug: "Acm" })).rejects.toThrow(
        SLUG_INVALID,
      );
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("refuses a short name reserved for the platform", async () => {
      const { writes } = installFakeDatabase({
        "reserved_slugs:select": { data: { slug: "admin" } },
      });

      await expect(platformCreateCompany({ ...CREATION, slug: "admin" })).rejects.toThrow(
        SLUG_RESERVED,
      );
      expect(writeTo(writes, "companies", "insert")).toBeUndefined();
    });

    it("refuses a short name another company already uses", async () => {
      installFakeDatabase({ "companies:select": { data: { id: COMPANY_ID } } });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(SLUG_TAKEN);
    });

    it("refuses a caller that is not a platform admin", async () => {
      installFakeDatabase();
      mocks.callerRpc.mockResolvedValue({ data: false, error: null });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(PLATFORM_ADMIN_REQUIRED);
      expect(mocks.from).not.toHaveBeenCalled();
    });

    it("suspends the company and says so when GoTrue refuses the administrator", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
      });
      mocks.createUser.mockResolvedValue({
        data: { user: null },
        error: { message: "email address invalid" },
      });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(
        /company creation failed: auth user creation failed: email address invalid/,
      );

      expect(writeTo(writes, "companies", "update")?.payload).toMatchObject({
        status: "suspended",
        suspended_reason: "creation failed",
        suspended_by: ADMIN_ID,
      });
      const audits = writes.filter((write) => write.table === "platform_audit_log");
      expect(audits).toHaveLength(1);
      expect(audits[0].payload).toMatchObject({ action: "company.create_failed" });
    });

    it("deletes the administrator account and suspends the company when the profile fails", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
        "profiles:upsert": { error: { message: "permission denied" } },
      });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(
        /company creation failed: profile insert failed: permission denied/,
      );

      expect(mocks.deleteUser).toHaveBeenCalledTimes(1);
      expect(writeTo(writes, "companies", "update")?.payload).toMatchObject({
        status: "suspended",
        suspended_reason: "creation failed",
      });
    });

    it("clears the owner flag before deleting the auth user when the company audit write fails", async () => {
      const events: string[] = [];
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
        "platform_audit_log:insert": { error: { message: "audit down" } },
      });

      const origFrom = mocks.from.getMockImplementation();
      mocks.from.mockImplementation((table: string) => {
        const chain = origFrom!(table);
        if (table === "profiles") {
          const origUpdate = chain.update as Mock;
          chain.update = vi.fn((payload: unknown) => {
            events.push(`profiles:update:${JSON.stringify(payload)}`);
            return origUpdate(payload);
          });
        }
        return chain;
      });
      mocks.deleteUser.mockImplementation(async () => {
        events.push("deleteAuthUser");
        return { data: null, error: null };
      });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(
        /company creation failed: Platform audit write failed: audit down/,
      );

      const clearIdx = events.indexOf('profiles:update:{"is_company_owner":false}');
      const deleteIdx = events.indexOf("deleteAuthUser");
      expect(clearIdx).toBeGreaterThan(-1);
      expect(deleteIdx).toBeGreaterThan(clearIdx);
      expect(writeTo(writes, "companies", "update")?.payload).toMatchObject({
        status: "suspended",
        suspended_reason: "creation failed",
      });
    });

    it("never marks the profile as owner when the role insert fails", async () => {
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
        "user_roles:insert": { error: { message: "role insert failed" } },
      });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(
        /company creation failed: user_roles insert failed: role insert failed/,
      );

      expect(writeTo(writes, "profiles", "upsert")?.payload).toMatchObject({
        is_company_owner: false,
      });
      expect(mocks.rpc).not.toHaveBeenCalledWith("platform_set_company_owner", expect.anything());
      expect(mocks.deleteUser).toHaveBeenCalledTimes(1);
    });

    it("clears the owner flag before deleting the auth user when platform_set_company_owner fails, and surfaces cleanup errors", async () => {
      const events: string[] = [];
      const { writes } = installFakeDatabase({
        "companies:insert": { data: { id: COMPANY_ID } },
        platform_set_company_owner: { error: { message: "owner rpc failed" } },
        "profiles:update": { error: { message: "release failed" } },
      });

      const origFrom = mocks.from.getMockImplementation();
      mocks.from.mockImplementation((table: string) => {
        const chain = origFrom!(table);
        if (table === "profiles") {
          const origUpdate = chain.update as Mock;
          chain.update = vi.fn((payload: unknown) => {
            events.push(`profiles:update:${JSON.stringify(payload)}`);
            return origUpdate(payload);
          });
        }
        return chain;
      });
      mocks.deleteUser.mockImplementation(async () => {
        events.push("deleteAuthUser");
        return { data: null, error: { message: "delete failed" } };
      });

      await expect(platformCreateCompany(CREATION)).rejects.toThrow(
        /platform_set_company_owner failed: owner rpc failed \(the primary owner flag could not be cleared: release failed; the administrator account could not be deleted: delete failed\)/,
      );

      const clearIdx = events.indexOf('profiles:update:{"is_company_owner":false}');
      const deleteIdx = events.indexOf("deleteAuthUser");
      expect(clearIdx).toBeGreaterThan(-1);
      expect(deleteIdx).toBeGreaterThan(clearIdx);
      expect(writeTo(writes, "companies", "update")?.payload).toMatchObject({
        status: "suspended",
        suspended_reason: "creation failed",
      });
    });
  });

  describe("platformListCompanies", () => {
    it("returns the companies with the number of accounts each one holds", async () => {
      installFakeDatabase({
        "companies:select": { data: [{ ...COMPANY_ROW, archived_at: null }], count: 1 },
        "profiles:select": { data: [{ company_id: COMPANY_ID }, { company_id: COMPANY_ID }] },
      });

      const result = await platformListCompanies({});

      expect(result.count).toBe(1);
      expect(result.rows[0]).toMatchObject({
        id: COMPANY_ID,
        slug: "acme",
        nameEn: "Acme",
        status: "active",
        userCount: 2,
        archivedAt: null,
      });
    });

    it("hides archived companies by default and shows only them when asked", async () => {
      installFakeDatabase({ "companies:select": { data: [], count: 0 } });

      await platformListCompanies({});
      const liveQuery = mocks.from.mock.results[0]?.value as Record<string, Mock>;
      expect(liveQuery.is).toHaveBeenCalledWith("archived_at", null);
      expect(liveQuery.not).not.toHaveBeenCalled();

      mocks.from.mockClear();
      await platformListCompanies({ archived: true });
      const archivedQuery = mocks.from.mock.results[0]?.value as Record<string, Mock>;
      expect(archivedQuery.not).toHaveBeenCalledWith("archived_at", "is", null);
      expect(archivedQuery.is).not.toHaveBeenCalled();
    });

    it("refuses a caller that is not a platform admin", async () => {
      installFakeDatabase();
      mocks.callerRpc.mockResolvedValue({ data: false, error: null });

      await expect(platformListCompanies({})).rejects.toThrow(PLATFORM_ADMIN_REQUIRED);
    });
  });

  describe("platformUpdateCompany", () => {
    it("sends only the edited fields, the loaded version and the admin to one database call", async () => {
      const { writes } = installFakeDatabase({
        platform_update_company: { data: [{ ...COMPANY_ROW, name_en: "Acme Holding" }] },
      });

      const result = await platformUpdateCompany({
        companyId: COMPANY_ID,
        nameEn: "Acme Holding",
        phone: null,
        expectedUpdatedAt: LOADED_VERSION,
      });

      expect(result.nameEn).toBe("Acme Holding");
      // The row comes back as PostgREST sends it, a one-row array; its version must survive.
      expect(result.updatedAt).toBe(LOADED_VERSION);
      expect(mocks.rpc).toHaveBeenCalledWith("platform_update_company", {
        p_company_id: COMPANY_ID,
        p_expected_updated_at: LOADED_VERSION,
        p_patch: { name_en: "Acme Holding", phone: null },
        p_actor_id: ADMIN_ID,
      });
      // The edit and its audit row are one database transaction, not two writes from here.
      expect(writes).toEqual([]);
    });

    it("still sends a save with nothing to change, so the database checks its version", async () => {
      installFakeDatabase({ platform_update_company: { data: [COMPANY_ROW] } });

      await platformUpdateCompany({ companyId: COMPANY_ID, expectedUpdatedAt: LOADED_VERSION });

      expect(mocks.rpc).toHaveBeenCalledWith(
        "platform_update_company",
        expect.objectContaining({ p_patch: {}, p_expected_updated_at: LOADED_VERSION }),
      );
    });

    it("refuses a short name change, which the database freezes after the insert", async () => {
      installFakeDatabase();

      await expect(
        platformUpdateCompany({
          companyId: COMPANY_ID,
          slug: "another-name",
          expectedUpdatedAt: LOADED_VERSION,
        }),
      ).rejects.toThrow(SLUG_IMMUTABLE);
      expect(mocks.rpc).not.toHaveBeenCalledWith("platform_update_company", expect.anything());
    });

    it.each([
      ["COMPANY_UPDATE_CONFLICT", "COMPANY_UPDATE_CONFLICT"],
      [
        "COMPANY_DELETION_IN_PROGRESS: the company name and link are locked while its deletion runs",
        "COMPANY_DELETION_IN_PROGRESS",
      ],
      ["COMPANY_NOT_FOUND", "COMPANY_NOT_FOUND"],
      ['insert on "platform_audit_log" violates a check', "COMPANY_UPDATE_FAILED"],
    ])("turns the database refusal %j into %s, with no database text", async (raised, code) => {
      installFakeDatabase({ platform_update_company: { error: { message: raised } } });

      await expect(
        platformUpdateCompany({
          companyId: COMPANY_ID,
          nameEn: "Acme Holding",
          expectedUpdatedAt: LOADED_VERSION,
        }),
      ).rejects.toThrow(new Error(code));
    });
  });
});
