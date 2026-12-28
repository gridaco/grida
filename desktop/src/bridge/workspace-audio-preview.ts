// GRIDA-SEC-004 — the isolated preload decodes a bounded workspace clip.
// Only the waveform crosses into the page. Missing previews keep the slider.
import { contextBridge, ipcRenderer } from "electron";
import { AudioWaveform } from "../../../editor/kits/audio-player/waveform";
import { isBundledRendererUrl } from "../main/bundled-renderer-origin";
import { AUDIO_PREVIEW_CHANNEL } from "./workspace-media";

export function exposeWorkspaceAudioPreview() {
  if (
    !process.isMainFrame ||
    location.pathname !== "/desktop/workspace" ||
    !isBundledRendererUrl(new URL(location.href))
  )
    return;
  const page = location.href;
  let busy = false;
  const load: AudioWaveform.Loader = async (url) => {
    if (
      busy ||
      location.href !== page ||
      typeof url !== "string" ||
      !url.startsWith("grida-workspace://") ||
      url.length > 16384
    )
      return [];
    const track = Array.from(
      document.querySelectorAll<HTMLAudioElement>(
        '[data-media-player="audio"] audio[src]'
      )
    ).find(
      (element) =>
        element.currentSrc === url &&
        element.duration > 0 &&
        element.duration <= AudioWaveform.PREVIEW_SECONDS
    );
    if (!track) return [];
    const current = () =>
      location.href === page && track.isConnected && track.currentSrc === url;
    busy = true;
    try {
      const bytes: unknown = await ipcRenderer.invoke(
        AUDIO_PREVIEW_CHANNEL,
        url
      );
      if (!current() || !(bytes instanceof ArrayBuffer)) return [];
      const peaks = await AudioWaveform.previewPeaks(bytes);
      return current() ? peaks : [];
    } catch {
      return [];
    } finally {
      busy = false;
    }
  };
  contextBridge.exposeInMainWorld("gridaAudioWaveform", load);
}
