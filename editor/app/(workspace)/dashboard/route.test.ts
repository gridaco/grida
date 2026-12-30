import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const getUser =
  vi.fn<() => Promise<{ data: { user: { id: string } | null } }>>();
const stateSingle = vi.fn<
  () => Promise<{
    data: {
      project: { name: string; organization: { name: string } } | null;
    } | null;
  }>
>();
const stateEq = vi.fn<
  (column: string, userId: string) => { maybeSingle: typeof stateSingle }
>(() => ({ maybeSingle: stateSingle }));
const membershipLimit = vi.fn<
  (count: number) => Promise<{
    data: Array<{ organization: { name: string } }> | null;
    error: unknown;
  }>
>();
const membershipEq = vi.fn<
  (column: string, userId: string) => { limit: typeof membershipLimit }
>(() => ({ limit: membershipLimit }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser },
    from: (table: string) => {
      if (table === "user_project_access_state") {
        return { select: () => ({ eq: stateEq }) };
      }
      if (table === "organization_member") {
        return { select: () => ({ eq: membershipEq }) };
      }
      throw new Error(`unexpected table: ${table}`);
    },
  }),
}));

import { GET } from "./route";

const req = () => new NextRequest("https://grida.co/dashboard");

describe("GET /dashboard", () => {
  beforeEach(() => {
    getUser.mockReset();
    stateSingle.mockReset();
    stateEq.mockClear();
    membershipLimit.mockReset();
    membershipEq.mockClear();
  });

  it("redirects unauthenticated users to /sign-in", async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    const res = await GET(req());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://grida.co/sign-in");
    expect(stateEq).not.toHaveBeenCalled();
    expect(membershipEq).not.toHaveBeenCalled();
  });

  it("redirects to the last project without loading memberships", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({
      data: {
        project: { name: "proj-a", organization: { name: "org-a" } },
      },
    });
    const res = await GET(req());
    expect(stateEq).toHaveBeenCalledWith("user_id", "u1");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-a/proj-a");
    expect(membershipEq).not.toHaveBeenCalled();
  });

  it("falls back to a current membership when the saved project is unavailable", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({ data: { project: null } });
    membershipLimit.mockResolvedValue({
      data: [{ organization: { name: "org-b" } }],
      error: null,
    });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-b");
  });

  it("loads only the first membership when no access state exists", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({ data: null });
    membershipLimit.mockResolvedValue({
      data: [{ organization: { name: "org-first" } }],
      error: null,
    });
    const res = await GET(req());
    expect(membershipEq).toHaveBeenCalledWith("user_id", "u1");
    expect(membershipLimit).toHaveBeenCalledWith(1);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-first");
  });

  it("redirects to /organizations/new when user has no memberships", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({ data: null });
    membershipLimit.mockResolvedValue({ data: [], error: null });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://grida.co/organizations/new"
    );
  });
});
