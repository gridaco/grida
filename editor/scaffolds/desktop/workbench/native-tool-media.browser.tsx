import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { NativeChatActivity } from "@grida/desktop-bridge";
import type { turn_activity } from "@/lib/agent-chat/turn-activity";
import { NativeTurnActivity } from "./native-turn-activity";
import "@/app/ui.css";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  ),
  (character) => character.charCodeAt(0)
);
// A looping one-pixel GIF with black and red frames.
const GIF = Uint8Array.from(
  atob(
    "R0lGODlhAQABAIAAAAAAAP8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw=="
  ),
  (character) => character.charCodeAt(0)
);
const PATH = "/fixture/workspace/viewed.png";
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function activity(
  outcome: NativeChatActivity["outcome"] = "succeeded"
): NativeChatActivity {
  return {
    callId: "viewed-image-call",
    title: "view_image",
    kind: "read",
    outcome,
    input: { path: PATH },
    output: {
      text:
        outcome === "succeeded"
          ? "Viewed prepared image"
          : "The source image could not be read.",
      truncated: false,
      images: [
        {
          previewId: "captured-image",
          mimeType: "image/png",
          size: PNG.byteLength,
        },
      ],
    },
  };
}

type ActivityProps = Parameters<typeof NativeTurnActivity>[0];
type LoadMedia = NonNullable<ActivityProps["loadGeneratedMedia"]>;
type OpenResult = NonNullable<ActivityProps["openFxResult"]>;
type CollectResult = NonNullable<ActivityProps["collectFxResult"]>;

async function setup(
  calls: NativeChatActivity | NativeChatActivity[] = activity(),
  loader?: LoadMedia,
  finished = false,
  loadGeneratedMedia?: LoadMedia,
  openFxResult?: OpenResult,
  collectFxResult?: CollectResult
) {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  await page.viewport(860, 800);
  const container = document.createElement("section");
  container.className = "h-[760px] w-[820px] overflow-auto bg-background p-4";
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const block: Extract<turn_activity.Block, { kind: "turn" }> = {
    kind: "turn",
    turnId: "image-turn",
    requests: [],
    finished,
    outcome: finished ? "succeeded" : null,
    durationMs: finished ? 1_000 : null,
    work: [
      {
        kind: "activity",
        key: "media-work",
        calls: Array.isArray(calls) ? calls : [calls],
      },
    ],
    answers: [],
  };
  await act(async () =>
    root.render(
      <NativeTurnActivity
        block={block}
        renderMessage={() => null}
        loadToolImage={loader}
        loadGeneratedMedia={loadGeneratedMedia}
        openFxResult={openFxResult}
        collectFxResult={collectFxResult}
      />
    )
  );
  return { container, root };
}

async function imageIn(container: Element) {
  await expect
    .poll(() => container.querySelector<HTMLImageElement>("img")?.naturalWidth)
    .toBe(1);
  return container.querySelector<HTMLImageElement>("img")!;
}

describe("Retained viewed-image preview", () => {
  it("shows captured tool pixels inline and reuses their read for fullscreen, including a reopened completed turn", async () => {
    const blob = new Blob([PNG], { type: "image/png" });
    const loader = vi.fn<(previewId: string) => Promise<Blob>>(
      async () => blob
    );
    const fetch = vi.spyOn(globalThis, "fetch");
    const first = await setup(activity(), loader);
    const inline = await imageIn(first.container);
    expect(await (await globalThis.fetch(inline.src)).arrayBuffer()).toEqual(
      PNG.buffer
    );
    expect(loader).toHaveBeenCalledExactlyOnceWith("captured-image");
    // The retained fixture is one pixel. Keyboard activation exercises the
    // fullscreen interaction without inventing a larger pointer target.
    await act(async () => {
      inline.closest<HTMLButtonElement>("button")!.focus();
      await userEvent.keyboard("{Enter}");
    });
    const dialog = page.getByRole("dialog", {
      name: `Preview ${PATH}`,
      exact: true,
    });
    await expect.element(dialog).toBeVisible();
    await expect
      .poll(
        () =>
          document.querySelector<HTMLImageElement>(
            '[data-testid="dialog-image-preview"] img'
          )?.naturalWidth
      )
      .toBe(1);
    await expect
      .element(
        dialog.getByRole("button", { name: "Download image", exact: true })
      )
      .toBeEnabled();
    expect(loader).toHaveBeenCalledTimes(1);
    await act(async () =>
      dialog.getByRole("button", { name: "Close", exact: true }).click()
    );
    await expect.element(dialog).not.toBeInTheDocument();
    act(() => first.root.unmount());
    roots.splice(roots.indexOf(first.root), 1);
    first.container.remove();

    const replayed = structuredClone(activity());
    const reopened = await setup(replayed, loader, true);
    expect(reopened.container.querySelector("img")).toBeNull();
    await act(async () =>
      page.getByRole("button", { name: /Worked for/ }).click()
    );
    const restored = await imageIn(reopened.container);
    expect(await (await globalThis.fetch(restored.src)).arrayBuffer()).toEqual(
      PNG.buffer
    );
    expect(loader.mock.calls).toEqual([["captured-image"], ["captured-image"]]);
    expect(fetch.mock.calls.some(([url]) => String(url).includes(PATH))).toBe(
      false
    );
  });

  it("shows an unavailable state when captured bytes cannot be read", async () => {
    const loader = vi.fn<(previewId: string) => Promise<Blob>>(async () => {
      throw new Error("native_chat_tool_image_unavailable");
    });
    const f = await setup(activity(), loader);
    await act(async () => {
      await expect.poll(() => loader.mock.calls.length).toBe(1);
    });
    await expect
      .element(page.getByRole("button", { name: /Preview unavailable/ }))
      .toBeVisible();
    expect(f.container.querySelector("img")).toBeNull();
    expect(loader).toHaveBeenCalledExactlyOnceWith("captured-image");
  });

  it("keeps missing capability results visible without trying the original path", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const f = await setup(activity());
    await expect
      .element(page.getByText("Preview unavailable", { exact: true }))
      .toBeVisible();
    expect(f.container.textContent).toContain(PATH);
    expect(f.container.querySelector("img")).toBeNull();
    expect(fetch.mock.calls.some(([url]) => String(url).includes(PATH))).toBe(
      false
    );
  });

  it("shows the failure text and never retrieves pixels for a failed tool call", async () => {
    const loader = vi.fn<(previewId: string) => Promise<Blob>>();
    const f = await setup(activity("failed"), loader);
    await expect
      .element(
        page.getByText("The source image could not be read.", { exact: true })
      )
      .toBeVisible();
    expect(f.container.querySelector("img")).toBeNull();
    expect(loader).not.toHaveBeenCalled();
  });
});

describe("Retained generated-image preview", () => {
  it.each([
    { type: "image/png", bytes: PNG },
    { type: "image/gif", bytes: GIF },
  ])(
    "shows the original $type in a reopened, collapsed turn",
    async ({ type, bytes }) => {
      const call: NativeChatActivity = {
        callId: "generated-image-call",
        title: "exec_command",
        kind: "execute",
        outcome: "succeeded",
        fxOperations: [
          {
            id: "image-operation",
            kind: "call",
            status: "ok",
            capability: "image.generate",
            prompt: "A blue compass",
            outputs: [
              {
                name: "Generated image",
                path:
                  type === "image/gif"
                    ? "/chat/compass.gif"
                    : "/chat/compass.png",
                mediaType: type,
                previewId: "retained-image",
              },
            ],
          },
        ],
      };
      const load = vi.fn<(previewId: string) => Promise<Blob>>(
        async () => new Blob([bytes], { type })
      );
      const { container } = await setup(call, undefined, true, load);
      await act(async () => {
        await expect.poll(() => load.mock.calls.length).toBe(1);
      });
      const image = await imageIn(container);
      const preview = await fetch(image.src);
      expect(preview.headers.get("content-type")).toBe(type);
      expect(await preview.arrayBuffer()).toEqual(bytes.buffer);
      expect(image.alt).toBe("Generated image");
      expect(container.textContent).not.toContain("A blue compass");
      expect(container.textContent).not.toContain("ChatGPT Subscription");
      expect(
        container.querySelector('[data-state="collapsed"]')
      ).not.toBeNull();
      expect(load).toHaveBeenCalledExactlyOnceWith("retained-image");
    }
  );
});

describe("Retained generated-video preview", () => {
  it("plays the chat-owned video after route discovery in a reopened, collapsed turn", async () => {
    const fixture = await fetch("/dummy/video/mp4/mp4-30s-5mb.mp4");
    expect(fixture.ok).toBe(true);
    const bytes = await fixture.arrayBuffer();
    const call: NativeChatActivity = {
      callId: "generated-video-call",
      title: "generate_video",
      kind: "generate",
      outcome: "succeeded",
      input: { prompt: "A blue compass in motion" },
      output: {
        text: "Generated one video",
        truncated: false,
        generatedVideo: { previewId: "retained-video" },
      },
    };
    const routes: NativeChatActivity = {
      callId: "list-media-routes-call",
      title: "list_media_routes",
      kind: "read",
      outcome: "succeeded",
      input: { capability: "video.generate" },
      output: { text: "Available Desktop media routes", truncated: false },
    };
    const verify: NativeChatActivity = {
      callId: "verify-video-call",
      title: "exec_command",
      kind: "execute",
      outcome: "succeeded",
      input: { cmd: "file video.mp4" },
      output: { text: "MP4 video", truncated: false },
    };
    const load = vi.fn<(previewId: string) => Promise<Blob>>(
      async () => new Blob([bytes], { type: "video/mp4" })
    );
    const { container } = await setup(
      [routes, call, verify],
      undefined,
      true,
      load
    );
    await act(async () => {
      await expect.poll(() => load.mock.calls.length).toBe(1);
    });
    await expect
      .poll(() => container.querySelector("video")?.readyState ?? 0)
      .toBeGreaterThanOrEqual(2);
    const video = container.querySelector("video")!;
    expect(video.controls).toBe(false);
    expect(video.src).toMatch(/^blob:/);
    expect(video.getAttribute("aria-label")).toBe("Generated video");
    expect(load).toHaveBeenCalledExactlyOnceWith("retained-video");
    expect(container.querySelector('[data-state="collapsed"]')).not.toBeNull();
    const clickControl = (name: string) =>
      act(() => page.getByRole("button", { name, exact: true }).click());
    await clickControl("Mute");
    await expect.poll(() => video.muted).toBe(true);
    const speed = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Playback speed"]'
    )!;
    speed.value = "1.5";
    speed.dispatchEvent(new Event("change", { bubbles: true }));
    expect(video.playbackRate).toBe(1.5);
    try {
      await clickControl("Play");
      await expect.poll(() => video.currentTime).toBeGreaterThan(0);
      await clickControl("Pause");
      await expect.poll(() => video.paused).toBe(true);
    } finally {
      video.pause();
    }
  });
});

it("shows the captured image provider and keeps the exact prompt and file actions in a keyboard-accessible menu", async () => {
  const command = {
    callId: "shell",
    title: "exec_command",
    kind: "execute",
    input: { cmd: "grida-fx call image.generate" },
  } as const;
  const operation = {
    id: "direct",
    kind: "call",
    capability: "image.generate",
    provider: "chatgpt-subscription",
    prompt:
      "A cobalt compass.\n\n  Keep the edges square and use high contrast. ".repeat(
        4
      ),
  } as const;
  const load = vi.fn<LoadMedia>(
    async () => new Blob([PNG], { type: "image/png" })
  );
  const active = await setup(
    {
      ...command,
      outcome: "succeeded",
      output: {
        text: "Process running with session ID 7\nOutput:\n",
        truncated: false,
      },
      fxOperations: [{ ...operation, status: "accepted" }],
    },
    undefined,
    false,
    load,
    undefined,
    vi.fn<CollectResult>()
  );
  expect(active.container.textContent).toContain("Generating image");
  expect(active.container.textContent).toContain("ChatGPT Subscription");
  expect(active.container.textContent).not.toContain("A cobalt compass");
  expect(active.container.querySelector("svg.lucide-image")).not.toBeNull();
  expect(active.container.querySelector("svg.lucide-sparkles")).toBeNull();
  expect(active.container.textContent).not.toContain("Collect result");
  expect(load).not.toHaveBeenCalled();
  act(() => active.root.unmount());
  roots.splice(roots.indexOf(active.root), 1);
  active.container.remove();
  const reveal = vi.fn<OpenResult>();
  const reopened = await setup(
    {
      ...command,
      outcome: "succeeded",
      fxOperations: [
        {
          ...operation,
          status: "ok",
          outputs: [
            {
              name: "compass",
              path: "/chat/compass.png",
              mediaType: "image/png",
              previewId: "compass-preview",
            },
          ],
        },
      ],
    },
    undefined,
    true,
    load,
    reveal
  );
  expect((await imageIn(reopened.container)).alt).toBe("compass");
  expect(reopened.container.textContent).toContain("Generated image");
  expect(reopened.container.textContent).toContain("ChatGPT Subscription");
  expect(reopened.container.textContent).not.toContain("A cobalt compass");
  expect(reopened.container.textContent).not.toContain("/chat/compass.png");
  expect(reopened.container.textContent).not.toContain("Show all");
  expect(load).toHaveBeenCalledExactlyOnceWith("compass-preview");

  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const row = page.getByRole("button", {
    name: "Generated image · ChatGPT Subscription",
  });
  const actions = page.getByRole("button", { name: "Image actions" });
  const open = page.getByRole("menuitem", { name: "Open image" });
  const copyPrompt = page.getByRole("menuitem", { name: "Copy prompt" });
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  expect(
    row.element().querySelector("svg.lucide-chevron-right")
  ).not.toBeNull();
  await act(async () => {
    (row.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  });
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await expect.element(actions).not.toBeInTheDocument();
  expect(reopened.container.querySelector("img")).toBeNull();
  expect(reopened.container.textContent).not.toContain("A cobalt compass");
  expect(reopened.container.textContent).not.toContain("/chat/compass.png");
  await act(() => userEvent.keyboard("{Enter}"));
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await imageIn(reopened.container);

  await act(async () => {
    (actions.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  });
  await expect.element(open).toHaveFocus();
  await act(() => userEvent.keyboard("{ArrowDown}"));
  await expect.element(copyPrompt).toHaveFocus();
  await act(() => userEvent.keyboard("{Enter}"));
  expect(copy).toHaveBeenCalledExactlyOnceWith(operation.prompt);
  await expect.element(actions).toHaveFocus();

  await act(() => userEvent.keyboard("{Enter}"));
  await expect.element(open).toHaveFocus();
  await act(() => userEvent.keyboard("{Enter}"));
  await expect
    .element(page.getByRole("dialog", { name: "Preview compass" }))
    .toBeVisible();
  expect(load.mock.calls).toEqual([["compass-preview"], ["compass-preview"]]);
  await act(() => userEvent.keyboard("{Escape}"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await act(() =>
    page.getByTestId("generated-image-activity").click({ button: "right" })
  );
  await expect.element(open).toBeVisible();
  await expect.element(copyPrompt).toBeVisible();
  await act(() =>
    page.getByRole("menuitem", { name: "Show in file manager" }).click()
  );
  expect(reveal).toHaveBeenCalledExactlyOnceWith(
    "image-turn",
    "shell",
    "direct",
    "compass"
  );
});

it.each([
  ["failed", "Failed to generate image"],
  ["uncertain", "Unconfirmed image generation"],
] as const)(
  "keeps a %s image status and its captured provider without offering a new image",
  async (status, title) => {
    const collect = vi.fn<CollectResult>();
    const { container } = await setup(
      {
        callId: "shell",
        title: "exec_command",
        kind: "execute",
        outcome: "failed",
        fxOperations: [
          {
            id: "original-image",
            kind: "call",
            status,
            provider: "vercel",
            capability: "image.generate",
          },
        ],
      },
      undefined,
      true,
      undefined,
      undefined,
      collect
    );
    expect(container.textContent).toContain(title);
    expect(container.textContent).toContain("Vercel AI Gateway");
    await expect
      .element(page.getByRole("button", { name: "Image actions" }))
      .not.toBeInTheDocument();
    expect(collect).not.toHaveBeenCalled();
  }
);

it("opens an older FX image receipt that has no operation capability or prompt", async () => {
  const load = vi.fn<LoadMedia>(
    async () => new Blob([PNG], { type: "image/png" })
  );
  const { container } = await setup(
    {
      callId: "shell",
      title: "exec_command",
      kind: "execute",
      outcome: "succeeded",
      fxOperations: [
        {
          id: "original-image",
          kind: "call",
          status: "ok",
          provider: "openrouter",
          outputs: [
            {
              name: "older-image",
              path: "/chat/old.png",
              mediaType: "image/png",
              previewId: "older-preview",
            },
          ],
        },
      ],
    },
    undefined,
    true,
    load
  );
  expect((await imageIn(container)).alt).toBe("older-image");
  expect(container.textContent).toContain("OpenRouter");
  expect(container.textContent).not.toContain("/chat/old.png");
  await act(() => page.getByRole("button", { name: "Image actions" }).click());
  await expect
    .element(page.getByRole("menuitem", { name: "Copy prompt" }))
    .not.toBeInTheDocument();
  await act(() => page.getByRole("menuitem", { name: "Open image" }).click());
  await expect
    .element(page.getByRole("dialog", { name: "Preview older-image" }))
    .toBeVisible();
  expect(load).toHaveBeenCalledExactlyOnceWith("older-preview");
});

it("presents a subscription edit receipt as a collapsible image with its captured provider", async () => {
  const load = vi.fn<LoadMedia>(
    async () => new Blob([PNG], { type: "image/png" })
  );
  const { container } = await setup(
    {
      callId: "edit-tool",
      title: "exec_command",
      kind: "generate",
      outcome: "succeeded",
      input: {
        fx: {
          workflow: "image-reference",
          prompt: "Make only the circle magenta",
          attached_image: true,
        },
      },
      fxOperations: [
        {
          id: "edit-operation",
          kind: "workflow",
          capability: "image.edit",
          provider: "chatgpt-subscription",
          status: "ok",
          prompt: "Make only the circle magenta",
          outputs: [
            {
              name: "edited",
              path: "/chat/edited.png",
              mediaType: "image/png",
              previewId: "edit-preview",
            },
          ],
        },
      ],
    },
    undefined,
    true,
    load
  );
  const row = page.getByRole("button", {
    name: "Edited image · ChatGPT Subscription",
  });
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  expect((await imageIn(container)).alt).toBe("edited");
  expect(container.textContent).not.toContain("Open workflow");
  expect(container.textContent).not.toContain("/chat/edited.png");
  expect(container.textContent).not.toContain("Make only the circle magenta");
  await act(() => row.click());
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(page.getByRole("img", { name: "edited" }))
    .not.toBeInTheDocument();
});

it("reopens a reference FX command in the image row with its provider and prompt", async () => {
  const prompt = "Keep the composition and change the sky";
  const load = vi.fn<LoadMedia>(
    async () => new Blob([PNG], { type: "image/png" })
  );
  const { container } = await setup(
    {
      callId: "reference-command",
      title: "exec_command",
      kind: "generate",
      outcome: "succeeded",
      input: {
        fx: { workflow: "image-reference", prompt, attached_image: true },
      },
      fxOperations: [
        {
          id: "reference-operation",
          kind: "call",
          capability: "image.generate",
          provider: "openrouter",
          status: "ok",
          prompt,
          outputs: [
            {
              name: "edited",
              path: "/chat/edited.png",
              mediaType: "image/png",
              previewId: "reference-preview",
            },
          ],
        },
      ],
    },
    undefined,
    true,
    load
  );
  const row = page.getByRole("button", {
    name: "Generated image · OpenRouter",
  });
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  expect((await imageIn(container)).alt).toBe("edited");
  expect(load).toHaveBeenCalledExactlyOnceWith("reference-preview");
  expect(container.textContent).not.toContain("Open workflow");
  expect(container.textContent).not.toContain("/chat/edited.png");
  expect(container.textContent).not.toContain(prompt);
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await act(() => page.getByRole("button", { name: "Image actions" }).click());
  await act(() => page.getByRole("menuitem", { name: "Copy prompt" }).click());
  expect(copy).toHaveBeenCalledExactlyOnceWith(prompt);
  await act(() => row.click());
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
});

it.each([true, false])(
  "renders a retained reference image only with a preview grant (%s)",
  async (granted) => {
    const load = vi.fn<LoadMedia>(
      async () => new Blob([PNG], { type: "image/png" })
    );
    const { container } = await setup(
      {
        callId: "reference-receipt",
        title: "exec_command",
        kind: "generate",
        outcome: "succeeded",
        input: {
          fx: {
            workflow: "image-reference",
            prompt: "Make the sky blue",
            attached_image: true,
          },
        },
        output: {
          text: "Saved image",
          truncated: false,
          structured: { status: "retained" },
          ...(granted && {
            generatedImage: { previewId: "reference-preview" },
          }),
        },
      },
      undefined,
      true,
      load
    );

    if (granted) {
      expect((await imageIn(container)).alt).toBe("Generated image");
      expect(load).toHaveBeenCalledExactlyOnceWith("reference-preview");
    } else {
      await act(() =>
        page.getByRole("button", { name: "Worked for 1s" }).click()
      );
      await expect
        .element(page.getByText("Preview unavailable"))
        .toBeInTheDocument();
      expect(load).not.toHaveBeenCalled();
    }
  }
);

it.each(["recoverable", "accepted"] as const)(
  "collects the original %s job from a reopened, finished turn without resuming its chat",
  async (status) => {
    const reply = Promise.withResolvers<void>();
    const collect = vi.fn<CollectResult>(() => reply.promise);
    const { container } = await setup(
      {
        callId: "shell",
        title: "exec_command",
        kind: "execute",
        outcome: "succeeded",
        fxOperations: [
          {
            id: "original",
            kind: "call",
            status,
            ...(status === "accepted" && {
              capability: "video.generate" as const,
              prompt: "Slow pan across the lake",
            }),
          },
        ],
      },
      undefined,
      true,
      undefined,
      undefined,
      collect
    );
    if (status === "accepted") {
      expect(container.textContent).toContain("Pending video generation");
      expect(container.textContent).toContain("Slow pan across the lake");
      expect(container.querySelector("p.shimmer")).toBeNull();
    }
    const button = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Collect result"
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(button!.disabled).toBe(true);
    expect(collect).toHaveBeenCalledExactlyOnceWith(
      "image-turn",
      "shell",
      "original"
    );
    await act(async () => reply.resolve());
    expect(button!.disabled).toBe(false);
  }
);

it.each(["pending", "unavailable"] as const)(
  "shows the saved media when workspace placement is %s",
  async (placement) => {
    const collect = vi.fn<CollectResult>(async () => {});
    const { container } = await setup(
      {
        callId: "shell",
        title: "exec_command",
        kind: "execute",
        outcome: "succeeded",
        fxOperations: [
          {
            id: "saved",
            kind: "call",
            capability: "video.generate",
            status: "recoverable",
            provider: "openrouter",
            placement,
            outputs: [
              { name: "video", path: "/chat/reel.mp4", mediaType: "video/mp4" },
            ],
          },
        ],
      },
      undefined,
      true,
      undefined,
      undefined,
      collect
    );
    expect(container.textContent).toContain("Generated video · OpenRouter");
    expect(container.textContent).toContain("Saved in this chat.");
    expect(container.textContent).not.toContain("Collect result");
    expect(container.textContent?.includes("Retry workspace copy")).toBe(
      placement === "pending"
    );
  }
);

it("shows named command outputs after completion and opens the originating workflow", async () => {
  const load = vi.fn<LoadMedia>(
    async () => new Blob([PNG], { type: "image/png" })
  );
  const open = vi.fn<OpenResult>();
  const { container } = await setup(
    {
      callId: "shell",
      title: "exec_command",
      kind: "execute",
      outcome: "succeeded",
      fxOperations: [
        {
          id: "original",
          kind: "workflow",
          status: "ok",
          outputs: [
            {
              name: "cover",
              path: "/chat/cover.png",
              mediaType: "image/png",
              previewId: "cover-preview",
            },
            {
              name: "manifest",
              path: "/chat/data.bin",
              mediaType: "application/octet-stream",
            },
          ],
        },
      ],
    },
    undefined,
    true,
    load,
    open
  );
  expect((await imageIn(container)).alt).toBe("cover");
  expect(load).toHaveBeenCalledExactlyOnceWith("cover-preview");
  expect(container.textContent).toContain("/chat/data.bin");
  const button = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Open workflow"
  );
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    "image-turn",
    "shell",
    "original",
    undefined
  );
  const file = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Show manifest in file manager"]'
  );
  expect(file?.textContent).toContain("/chat/data.bin");
  await act(async () => file!.click());
  expect(open).toHaveBeenLastCalledWith(
    "image-turn",
    "shell",
    "original",
    "manifest"
  );
});
