// Dedicated chat renderer. Do not install the workbench's file or browser bridge.
import { exposeAgentPreferences, exposeChat } from "./acp-bridge-preload";

exposeChat("chat");

exposeAgentPreferences();
