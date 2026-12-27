import { renderDesktop } from "./desktop-app";
import { DetachedAgents, renderLocalChatWindow } from "./local-chat-window";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@app/ui/components/sonner";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import { TabsContent } from "@app/ui/components/tabs";
import { ChatModelSettings } from "@/scaffolds/desktop/settings/settings-page";
import { AgentSettings } from "@/scaffolds/desktop/settings/agent-settings";
import { SettingsTabs } from "@/scaffolds/desktop/settings/settings-layout";
import { PersonalizationSettings } from "@/scaffolds/desktop/settings/personalization-settings";
import { VoiceSettings } from "@/scaffolds/desktop/settings/voice-settings";
import type { AcpBridge, ChatNavigation } from "../src/acp-contract";
import "./app.css";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
const navigation =
  bridge?.window?.role === "chat"
    ? bridge.window.navigation
    : (window as Window & { gridaChatNavigation?: ChatNavigation })
        .gridaChatNavigation;
if (
  !("gridaLocalAgents" in window) &&
  location.pathname === "/desktop/settings" &&
  ["#voice", "#personalization", "#models", "#agents"].includes(location.hash)
) {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing settings window root");
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="desktop-drag-area h-11 shrink-0" />
        <SettingsTabs
          sections={["personalization", "agents", "models", "voice"]}
        >
          <TabsContent value="agents" className="m-0">
            <AgentSettings />
          </TabsContent>
          <TabsContent value="models" className="m-0">
            <ChatModelSettings hosted={false} />
          </TabsContent>
          <TabsContent value="personalization" className="m-0">
            <PersonalizationSettings
              api={getDesktopBridge()?.personalization}
              followUpOnly
            />
          </TabsContent>
          <TabsContent value="voice" className="m-0">
            <VoiceSettings />
          </TabsContent>
        </SettingsTabs>
      </div>
      <Toaster />
    </ThemeProvider>
  );
} else if (bridge?.window?.role === "chat") {
  renderLocalChatWindow();
} else if (bridge?.window?.role === "workspace") {
  const placement = bridge.window;
  void import("./acp-workspace-pane").then(({ WorkspaceAgentPane }) => {
    renderDesktop({ Pane: WorkspaceAgentPane, placement });
  });
} else {
  renderDesktop(null, navigation ? DetachedAgents : undefined);
}
