// Only bundled into the standalone development workspace.
import "../src/preload";
import { exposeChat } from "./acp-bridge-preload";
import { exposeAcpSelection } from "./acp-selection-preload";

if (exposeChat("workspace")) exposeAcpSelection();
