// Dedicated chat renderer. Do not install the workbench's file or browser bridge.
import { exposeChat } from "./acp-bridge-preload";

exposeChat("chat");
