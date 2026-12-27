import React from "react";
import HomePage from "../_home";

// grida.co/home
export const metadata = {
  title: "Edit video with an agent — Grida",
  description:
    "Directed by you. Grida is an agentic video editor, from first sketch to final cut. Open source for macOS, Windows, and Linux.",
  alternates: {
    canonical: "/",
  },
  robots: {
    index: false,
  },
};

export default function WWWCanonicalHome() {
  return <HomePage />;
}
