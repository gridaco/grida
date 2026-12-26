import { createRoot } from "react-dom/client";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@app/ui/components/sonner";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { AcpBridge } from "../src/acp-contract";
import { AcpVideoInput } from "./acp-video-input";
import "./app.css";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
if (bridge?.window?.role === "chat") {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing chat window root");
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <main
        className="flex h-full min-h-0 flex-col bg-background"
        aria-label="Chat window"
        data-testid="acp-chat-window"
      >
        <AcpChatPane
          bridge={bridge}
          bindController={AcpVideoInput.popup(bridge)}
        />
      </main>
      <Toaster />
    </ThemeProvider>
  );
} else {
  void import("./main");
}
