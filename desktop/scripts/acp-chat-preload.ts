// Dedicated chat renderer. Do not install the workbench's file or browser bridge.
import { ipcRenderer } from "electron";
import { exposeWorkspaceAudioPreview } from "../src/bridge/workspace-audio-preview";
import { MediaPlayerMenu } from "../src/bridge/media-player-menu";
import { exposeAgentPreferences, exposeChat } from "./acp-bridge-preload";

if (exposeChat("chat")) {
  MediaPlayerMenu.install(ipcRenderer);
  exposeWorkspaceAudioPreview();
}

exposeAgentPreferences();
