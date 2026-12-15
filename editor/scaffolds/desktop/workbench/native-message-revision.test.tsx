import { prerender } from "react-dom/static";
import { describe, expect, it } from "vitest";
import { NativeMessageRevision } from "./native-message-revision";

const draft = {
  messageId: "earlier-request",
  text: "A replacement\nwith two lines",
  subsequentMessages: 2,
  unverified: false,
};

async function render(
  changes: Partial<Parameters<typeof NativeMessageRevision>[0]> = {}
) {
  const { prelude } = await prerender(
    <NativeMessageRevision
      draft={draft}
      submitting={false}
      effortAvailable={true}
      disconnected={false}
      onChange={() => {}}
      onCancel={() => {}}
      onSubmit={() => {}}
      {...changes}
    />
  );
  return new Response(prelude).text();
}

describe("Native message revision presentation", () => {
  it("replaces the bubble with one multiline editor and explains the edit's effect", async () => {
    const html = await render();
    expect(html.match(/<form\b/g)).toHaveLength(1);
    expect(html.match(/data-transcript-request="[^"]*"/g)).toEqual([
      `data-transcript-request="${draft.messageId}"`,
    ]);
    expect(html).toContain('aria-label="Replacement message"');
    expect(html).toContain(draft.text);
    expect(html).toContain("and 2 later messages");
    expect(html).toContain("Completed work isn’t undone.");
    expect(html).toContain(">Send</button>");
    expect(html).not.toContain('aria-label="Message text"');
    expect(html).not.toContain("Edit and resubmit");
  });

  it("locks text and Cancel while submission is pending and shows progress", async () => {
    const html = await render({ submitting: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('readOnly=""');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toContain("Sending…");
    expect(html).toContain("animate-spin");
  });

  it("keeps an unconfirmed edit frozen while allowing the same request to be retried", async () => {
    const html = await render({ draft: { ...draft, unverified: true } });
    expect(html).toContain('readOnly=""');
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    expect(html).toContain(">Retry edit</button>");
  });

  it("keeps the text available when an unconfirmed edit loses its review", async () => {
    const html = await render({
      draft: { ...draft, unverified: true, reviewExpired: true },
    });
    expect(html).toContain(draft.text);
    expect(html).toContain("This edit needs a fresh review.");
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    expect(html).not.toContain('readOnly=""');
  });

  it("blocks original Ultra resubmission while its connection is unavailable", async () => {
    const html = await render({
      draft: { ...draft, effort: "ultra" },
      effortAvailable: false,
    });
    expect(html).toContain("Ultra effort, which is unavailable");
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    expect(html).not.toContain('readOnly=""');
  });

  it("keeps empty text editable but refuses empty sends", async () => {
    const html = await render({ draft: { ...draft, text: "\n  " } });
    expect(html.match(/disabled=""/g)).toHaveLength(1);
    expect(html).not.toContain('readOnly=""');
  });
});
