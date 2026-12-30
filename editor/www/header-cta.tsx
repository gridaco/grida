"use client";

import React from "react";
import { sitemap } from "./data/sitemap";
import { Button } from "@app/ui/components/button";
import useSession from "@/lib/supabase/use-session";
import Link from "./site-link";

export default function HeaderCTA() {
  const session = useSession();

  return (
    <div className="flex gap-2">
      {!session && (
        <Link href={sitemap.links.signin} className="hidden md:block">
          <Button variant="ghost" className="rounded-full font-normal">
            Log in
          </Button>
        </Link>
      )}
      <CTA isSignedIn={!!session} />
    </div>
  );
}

function CTA({ isSignedIn }: { isSignedIn: boolean }) {
  if (isSignedIn) {
    return (
      <Link href={sitemap.links.dashboard}>
        <Button className="rounded-full font-normal">Dashboard</Button>
      </Link>
    );
  }

  return (
    // Temporarily hidden during the marketing site renewal.
    <Link href={sitemap.links.cta} className="hidden">
      <Button className="rounded-full font-normal">Get Started</Button>
    </Link>
  );
}
