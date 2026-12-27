import { ChatWindowFrame } from "@/scaffolds/desktop/workbench/chat-window";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@app/ui/components/sonner";
import { ComposerVoice } from "@/scaffolds/desktop/shared/composer-voice";
import { ComposerVoiceHostContext } from "@/scaffolds/desktop/shared/composer-dictation-controls";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { PropsWithChildren } from "react";
import { ChatAgents } from "@/scaffolds/desktop/workbench/chat-agents";
import { useDetachedAgents } from "@/scaffolds/desktop/workbench/use-workspace-agents";
import type { AcpBridge, ChatNavigation } from "../src/acp-contract";
import { AcpVideoInput } from "./acp-video-input";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
const navigation =
  bridge?.window?.role === "chat"
    ? bridge.window.navigation
    : (window as Window & { gridaChatNavigation?: ChatNavigation })
        .gridaChatNavigation;
export function DetachedAgents({ children }: PropsWithChildren) {
  const host = useDetachedAgents(navigation);
  return <ChatAgents value={host}>{children}</ChatAgents>;
}

export function renderLocalChatWindow() {
  if (bridge?.window?.role !== "chat") return;
  const voice = bridge.window.voice;
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing chat window root");
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <ChatWindowFrame testId="acp-chat-window">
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
      </ChatWindowFrame>
      <Toaster />
    </ThemeProvider>
  );
}
