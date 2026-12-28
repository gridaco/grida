import React from "react";
import HomePage from "./_home";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import type { Metadata } from "next";

// grida.co/
export const metadata: Metadata = {
  title: "Edit video with an agent — Grida",
  description:
    "Directed by you. Grida is an agentic video editor, from first sketch to final cut. Open source for macOS, Windows, and Linux.",
};

export default async function WWWIndex() {
  const client = await createClient();

  const { data } = await client.auth.getUser();

  const isLoggedIn = !!data?.user;

  if (isLoggedIn) {
    redirect("/dashboard");
  }

  return <HomePage />;
}
