// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
// Only bundled into the standalone development workspace.
import "../src/preload";
import { exposeChat, exposeNativeNavigation } from "./acp-bridge-preload";
import { exposeAcpSelection } from "./acp-selection-preload";

if (exposeChat("workspace")) exposeAcpSelection();
else exposeNativeNavigation();
