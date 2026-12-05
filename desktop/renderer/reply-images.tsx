import type { ReactNode } from "react";
import { ReplyImageSourceProvider } from "@/kits/agent-chat/reply-images";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";

const sources = DesktopImagePolicy.sources([
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  "https://library.grida.co",
  ...(process.env.NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER === "tigris"
    ? [process.env.NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN ?? ""]
    : []),
]);

export function DesktopReplyImages({ children }: { children: ReactNode }) {
  return (
    <ReplyImageSourceProvider sources={sources}>
      {children}
    </ReplyImageSourceProvider>
  );
}
