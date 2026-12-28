/**
 * Contract pins for the desktop notification policy (RFC
 * `docs/wg/ai/agent/events.md` §the first consumer): which chat
 * lifecycle facts notify and the silent cases. Exhaustiveness over the
 * settled statuses is enforced at COMPILE time in the policy itself
 * (`silentOnUnknown`), so these pins own the row semantics and the skew
 * fallback, not the enumeration.
 *
 * Pure — no electron; the wiring (window resolution, focus gate,
 * Notification, click routing) lives in `agent-notifications.ts`.
 */
import { describe, expect, it } from "vitest";
import type { ChatLifecycle } from "./chat-lifecycle";
import {
  agent_notifications,
  FALLBACK_TITLE,
} from "./agent-notifications-policy";

const settled = (status: ChatLifecycle.Status): ChatLifecycle.Event => ({
  kind: "settled",
  session: { id: "chat" },
  sessionId: "chat",
  turnId: "turn",
  status,
});

describe("agent_notifications.decide — when to notify (RFC events §when-to-notify)", () => {
  it("notifies an access approval wait", () => {
    expect(
      agent_notifications
        .decide({
          kind: "approval_required",
          sessionId: "chat",
          turnId: "turn",
          waitId: "wait",
        })
        ?.content()
    ).toEqual({ title: FALLBACK_TITLE, body: "Waiting for your approval" });
  });

  it.each([
    ["succeeded", "Turn completed"],
    ["failed", "Run failed"],
    ["uncertain", "Turn outcome needs review"],
  ] as const)("notifies a %s turn", (status, body) => {
    expect(agent_notifications.decide(settled(status))?.content()).toEqual({
      title: FALLBACK_TITLE,
      body,
    });
  });

  it("is silent on a cancelled turn — the user did it themselves", () => {
    expect(agent_notifications.decide(settled("cancelled"))).toBeNull();
  });

  it.each(["succeeded", "failed", "uncertain", "cancelled"] as const)(
    "is silent when automatic compaction settles as %s",
    (status) => {
      expect(
        agent_notifications.decide({
          ...settled(status),
          kind: "automatic_compaction_settled",
          status,
        })
      ).toBeNull();
    }
  );

  it("shows a completion excerpt with Markdown formatting removed", () => {
    const decision = agent_notifications.decide(settled("succeeded"))?.content({
      title: "Draft",
      text: "## Ready\n\n- **Bold** and _italic_\n- [View draft](https://example.test) or open `a*b.md`",
    });
    expect(decision).toEqual({
      title: "Draft",
      body: "Ready Bold and italic View draft or open a*b.md",
    });
  });

  it.each([
    [
      '::browser-complete{title="Verified *Turn* in Grida Videos"}\n\nApplied **Turn** to the active timeline.',
      "Applied Turn to the active timeline.",
    ],
    ['::browser-complete{title="Done"}', "Turn completed"],
    [
      "Yes, I can make audio.\n\n| Tool | What it does |\n| --- | --- |\n| Sound | Generate music |",
      "Yes, I can make audio.",
    ],
    [
      "| Clip | State |\n| :--- | ---: |\n| **Turn** | [Ready](file:///private/movie.mp4) |",
      "Clip State Turn Ready",
    ],
    [
      "![Play demo](file:///private/demo.png)\n\n[WAV](demo.wav) · [MP3](demo.mp3)\n\nGeneration worked.",
      "Generation worked.",
    ],
    [
      "Run `a | b` with ~~old~~ **new** settings.<br>See [the guide][guide].\n\n[guide]: https://example.test/private",
      "Run a | b with old new settings. See the guide.",
    ],
    [
      'Done. ::browser-complete{title="Checked [output](file:///private/test)"} Next step.',
      "Done. Next step.",
    ],
  ])("extracts the notification from %s", (text, expected) => {
    const result = agent_notifications
      .decide(settled("succeeded"))
      ?.content({ title: null, text });
    expect(result?.body).toBe(expected);
  });

  it("shows questions in plain text", () => {
    const decision = agent_notifications.decide({
      kind: "question_asked",
      session: { id: "chat" },
      sessionId: "chat",
      turnId: "turn",
      waitId: "wait",
      side: false,
      title: null,
      question:
        '::browser-complete{title="Ready"}\nUse the **current** version?',
    });
    expect(decision?.content().body).toBe("Use the current version?");
  });

  it("bounds the plain-text excerpt without splitting a Unicode character", () => {
    const text = `**${"🌱".repeat(181)}**`;
    const decision = agent_notifications.decide(settled("succeeded"))?.content({
      title: "Garden",
      text,
    });
    expect(decision).toEqual({
      title: "Garden",
      body: "🌱".repeat(179) + "…",
    });
  });

  it("is silent on a status this build does not know (skew fail-quiet)", () => {
    expect(
      agent_notifications.decide(settled("timed_out" as never))
    ).toBeNull();
  });
});
