import { createRoot } from "react-dom/client";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@app/ui/components/sonner";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import { TabsContent } from "@app/ui/components/tabs";
import { ChatModelSettings } from "@/scaffolds/desktop/settings/settings-page";
import { SettingsTabs } from "@/scaffolds/desktop/settings/settings-layout";
import { PersonalizationSettings } from "@/scaffolds/desktop/settings/personalization-settings";
import { VoiceSettings } from "@/scaffolds/desktop/settings/voice-settings";
import { ComposerVoice } from "@/scaffolds/desktop/shared/composer-voice";
import { ComposerVoiceHostContext } from "@/scaffolds/desktop/shared/composer-dictation-controls";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { PropsWithChildren } from "react";
import { ChatAgents } from "@/scaffolds/desktop/workbench/chat-agents";
import { useDetachedAgents } from "@/scaffolds/desktop/workbench/use-workspace-agents";
import type { AcpBridge, ChatNavigation } from "../src/acp-contract";
import { AcpVideoInput } from "./acp-video-input";
import "./app.css";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
const navigation =
  bridge?.window?.role === "chat"
    ? bridge.window.navigation
    : (window as Window & { gridaChatNavigation?: ChatNavigation })
        .gridaChatNavigation;
function DetachedAgents({ children }: PropsWithChildren) {
  const host = useDetachedAgents(navigation);
  return <ChatAgents value={host}>{children}</ChatAgents>;
}
if (
  location.pathname === "/desktop/settings" &&
  ["#voice", "#personalization", "#models"].includes(location.hash)
) {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing settings window root");
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="desktop-drag-area h-11 shrink-0" />
        <SettingsTabs sections={["personalization", "models", "voice"]}>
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
  const voice = bridge.window.voice;
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing chat window root");
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <main
        className="flex h-full min-h-0 flex-col bg-background"
        aria-label="Chat window"
        data-testid="acp-chat-window"
      >
        <ComposerVoiceHostContext
          value={voice ? ComposerVoice.fromTransport(voice) : null}
        >
          <DetachedAgents>
            <AcpChatPane
              bridge={bridge}
              bindController={AcpVideoInput.popup(bridge)}
            />
          </DetachedAgents>
        </ComposerVoiceHostContext>
      </main>
      <Toaster />
    </ThemeProvider>
  );
} else {
  void import("./desktop-app").then(async ({ renderDesktop }) => {
    if (bridge?.window?.role !== "workspace")
      return renderDesktop(null, navigation ? DetachedAgents : undefined);
    const { WorkspaceAgentPane } = await import("./acp-workspace-pane");
    renderDesktop({ Pane: WorkspaceAgentPane, placement: bridge.window });
  });
}
