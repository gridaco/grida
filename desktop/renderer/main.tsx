import { renderDesktop } from "./desktop-app";

if (
  import.meta.env.GRIDA_DESKTOP_LOCAL_AGENTS &&
  ("gridaAcpDev" in window || "gridaChatNavigation" in window)
) {
  void import("./acp-entry");
} else {
  renderDesktop();
}
