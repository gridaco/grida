import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { WorkHome } from "./_components/work-home";
import { HomeGate } from "./_components/home-gate";
import { OrgHome } from "./_components/org-home";
import { ConsoleLinks } from "@/lib/platform/console-links";
import { WorkspaceShell } from "./_components/workspace-shell";

export default async function OrganizationHomePage(props: {
  params: Promise<{
    org: string;
  }>;
  searchParams: Promise<{
    layout?: "grid" | "list";
  }>;
}) {
  const [{ org }, searchParams, cookieStore, client] = await Promise.all([
    props.params,
    props.searchParams,
    cookies(),
    createClient(),
  ]);

  // mark last-accessed organization; fire-and-forget
  client.rpc("workspace_mark_org_access", { p_organization_name: org }).then();

  // TODO(org-home-gate): temporary gate — see `_components/home-gate.tsx`.
  // The cookie is scoped to `Path=/<org>`, so it is only present for this org.
  if (OrgHome.isWork(cookieStore.get(OrgHome.COOKIE)?.value)) {
    return (
      <WorkspaceShell org={org}>
        <WorkHome layout={searchParams.layout ?? "list"} />
      </WorkspaceShell>
    );
  }

  return <HomeGate consoleHref={ConsoleLinks.aiGateway(org)} />;
}
