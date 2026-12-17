import { createRoot } from "react-dom/client";
import type { DesktopBridge } from "@grida/desktop-bridge";
import DesktopSettingsPage from "../settings/settings-page";
import "@/app/ui.css";

// Loaded in a separate document so Settings and chat have independent
// renderer caches, even though their synthetic preload calls one authority.
const { fixtureBridge } = window.frameElement as HTMLIFrameElement & {
  fixtureBridge: DesktopBridge;
};
Object.defineProperty(globalThis, "grida", {
  value: fixtureBridge,
  configurable: true,
});
createRoot(document.getElementById("settings")!).render(
  <DesktopSettingsPage />
);
