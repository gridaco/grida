// GRIDA-SEC-004 — composers get no provider key or settings mutation methods.
import { ipcRenderer } from "electron";
import type { DesktopVoice, DesktopVoiceSettings } from "@grida/desktop-bridge";
import { IPC_CHANNELS } from "./contract";

export function composerVoiceBridge(): Pick<
  DesktopVoice,
  "getSettings" | "subscribe" | "transcribe" | "cancel"
> {
  return {
    getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.VOICE_SETTINGS_GET),
    subscribe: (listener) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        settings: DesktopVoiceSettings
      ) => listener(settings);
      ipcRenderer.on(IPC_CHANNELS.VOICE_SETTINGS_CHANGED, receive);
      return () => {
        ipcRenderer.removeListener(
          IPC_CHANNELS.VOICE_SETTINGS_CHANGED,
          receive
        );
      };
    },
    transcribe: (request) =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_TRANSCRIBE, request),
    cancel: (id) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_CANCEL, id),
  };
}
