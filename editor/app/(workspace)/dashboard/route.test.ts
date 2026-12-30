import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const getUser =
  vi.fn<() => Promise<{ data: { user: { id: string } | null } }>>();
const stateSingle = vi.fn<() => Promise<{ data: unknown }>>();
const membershipEq = vi.fn<
  () => Promise<{
    data: Array<{ organization: { name: string } }> | null;
    error: unknown;
  }>
>();

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser },
    from: (table: string) => {
      if (table === "user_project_access_state") {
        return { select: () => ({ single: stateSingle }) };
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
    membershipEq.mockReset();
  });

  it("redirects unauthenticated users to /sign-in", async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    const res = await GET(req());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://grida.co/sign-in");
  });

  it("redirects to last project when state.project is present", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({
      data: {
        document_id: "doc-1",
        project: { name: "proj-a", organization: { name: "org-a" } },
        organization: { name: "org-a" },
      },
    });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-a/proj-a");
  });

  it("redirects to last organization when state.project is null and state.organization is present", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({
      data: {
        document_id: null,
        project: null,
        organization: { name: "org-b" },
      },
    });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-b");
  });

  it("falls back to first membership when no access state exists", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({ data: null });
    membershipEq.mockResolvedValue({
      data: [{ organization: { name: "org-first" } }],
      error: null,
    });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://grida.co/org-first");
  });

  it("redirects to /organizations/new when user has no memberships", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    stateSingle.mockResolvedValue({ data: null });
    membershipEq.mockResolvedValue({ data: [], error: null });
    const res = await GET(req());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://grida.co/organizations/new"
    );
  });
});
