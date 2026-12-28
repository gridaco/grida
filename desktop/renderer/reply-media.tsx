import type { ReactNode } from "react";
import { AudioWaveformLoader } from "@/kits/audio-player";
import type { AudioWaveform } from "@/kits/audio-player/waveform";
import { ReplyImageSourceProvider } from "@/kits/agent-chat/reply-media";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";

const sources = DesktopImagePolicy.sources([
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  "https://library.grida.co",
  ...(process.env.NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER === "tigris"
    ? [process.env.NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN ?? ""]
    : []),
]);

export function DesktopReplyMedia({ children }: { children: ReactNode }) {
  const { gridaAudioWaveform } = window as Window & {
    gridaAudioWaveform?: AudioWaveform.Loader;
  };
  return (
    <ReplyImageSourceProvider sources={sources}>
      <AudioWaveformLoader value={gridaAudioWaveform}>
        {children}
      </AudioWaveformLoader>
    </ReplyImageSourceProvider>
  );
}
