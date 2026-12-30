import { createClient } from "@/lib/supabase/server";
import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const origin = req.nextUrl.origin;
  const client = await createClient();
  const { data: auth } = await client.auth.getUser();

  if (!auth.user) {
    return NextResponse.redirect(origin + "/sign-in", { status: 302 });
  }

  const { data: state } = await client
    .from("user_project_access_state")
    .select("project(name, organization(name))")
    .eq("user_id", auth.user.id)
    .maybeSingle();

  const project = state?.project;
  if (project?.organization) {
    return NextResponse.redirect(
      `${origin}/${project.organization.name}/${project.name}`,
      { status: 307 }
    );
  }

  const { data: memberships, error } = await client
    .from("organization_member")
    .select("organization(name)")
    .eq("user_id", auth.user.id)
    .limit(1);

  if (error) console.error(error);
  const organization = memberships?.[0]?.organization;
  return NextResponse.redirect(
    organization
      ? `${origin}/${organization.name}`
      : origin + "/organizations/new",
    { status: 307 }
  );
}
