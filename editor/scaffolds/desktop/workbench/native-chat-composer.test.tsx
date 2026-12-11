import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "@app/ui/components/tooltip";
import type { DesktopNativeChat } from "@grida/desktop-bridge";
import { expect, it, vi } from "vitest";
import { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import { NativeChatComposerPane } from "./native-chat-composer";

vi.mock("../shared/agent-composer", () => ({
  AgentComposer: ({ modelLeading }: { modelLeading?: ReactNode }) => (
    <>{modelLeading}</>
  ),
}));

vi.mock("@app/ui/components/popover", () => {
  const Container = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Popover: Container,
    PopoverContent: Container,
    PopoverTrigger: Container,
  };
});

it("estimates native tool activity in the composer alongside the provider total", () => {
  const bridge = {} as DesktopNativeChat;
  const controller = new NativeChatController(bridge);
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <NativeChatComposerPane
        controller={controller}
        bridge={bridge}
        state={{
          ...controller.read(),
          messages: [
            { messageId: "request", role: "user", text: "look" },
            {
              messageId: "work",
              role: "assistant",
              text: "",
              activity: [
                {
                  callId: "inspect",
                  title: "view_image",
                  kind: "read",
                  outcome: "succeeded",
                  input: { path: "scene.png" },
                  output: {
                    text: "Image ready",
                    truncated: false,
                    structured: { width: 1, height: 1 },
                    images: [
                      {
                        previewId: "retained-preview",
                        mimeType: "image/png",
                        size: 400_000,
                      },
                    ],
                  },
                },
              ],
            },
            { messageId: "answer", role: "assistant", text: "done" },
          ],
          turnRecords: [
            {
              turnId: "turn",
              status: "succeeded",
              startedAtMs: 0,
              contextWindowTokens: 1_000,
              contextTokens: 200,
            },
          ],
        }}
        presented={false}
        draftRef={null}
        autofocus={false}
        homeInput={false}
        turn={null}
        running={false}
        pausing={false}
        onAttachmentTransfer={() => {}}
        libraryRequest={null}
        onDismissLibraryRequest={() => {}}
        renderOutgoingStatus={() => null}
      />
    </TooltipProvider>
  );

  expect(html).toContain("Reported by provider");
  expect(html).toContain("Context · 20%");
  expect(html).toContain("200 / 1K");
  // Tool name, arguments and result total 112 characters. The image
  // descriptor contributes no tokens, leaving 170 after tool and chat text.
  expect(html).toMatch(/>Tools<\/span><span[^>]*>28<\/span>/);
  expect(html).toMatch(/>Other<\/span><span[^>]*>170<\/span>/);
  expect(html).toContain("Estimated breakdown");
});
