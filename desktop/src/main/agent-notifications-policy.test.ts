/**
 * Contract pins for the desktop notification policy (RFC
 * `docs/wg/ai/agent/events.md` §the first consumer): which native chat
 * lifecycle facts notify and the silent cases. Exhaustiveness over the
 * settled statuses is enforced at COMPILE time in the policy itself
 * (`silentOnUnknown`), so these pins own the row semantics and the skew
 * fallback, not the enumeration.
 *
 * Pure — no electron; the wiring (window resolution, focus gate,
 * Notification, click routing) lives in `agent-notifications.ts`.
 */
import { describe, expect, it } from "vitest";
import type { NativeChatLifecycle } from "./native-agent-chat";
import {
  agent_notifications,
  FALLBACK_TITLE,
} from "./agent-notifications-policy";

const settled = (
  status: Extract<NativeChatLifecycle, { kind: "settled" }>["status"]
): NativeChatLifecycle => ({
  kind: "settled",
  session: { id: "chat" },
  sessionId: "chat",
  turnId: "turn",
  status,
});

describe("agent_notifications.decideNative — when to notify (RFC events §when-to-notify)", () => {
  it("notifies an access approval wait", () => {
    expect(
      agent_notifications.decideNative({
        kind: "approval_required",
        sessionId: "chat",
        turnId: "turn",
        waitId: "wait",
      })
    ).toEqual({ title: FALLBACK_TITLE, body: "Waiting for your approval" });
  });

  it.each([
    ["succeeded", "Turn completed"],
    ["failed", "Run failed"],
    ["uncertain", "Turn outcome needs review"],
  ] as const)("notifies a %s turn", (status, body) => {
    expect(agent_notifications.decideNative(settled(status))).toEqual({
      title: FALLBACK_TITLE,
      body,
    });
  });

  it("is silent on a cancelled turn — the user did it themselves", () => {
    expect(agent_notifications.decideNative(settled("cancelled"))).toBeNull();
  });

  it.each(["succeeded", "failed", "uncertain", "cancelled"] as const)(
    "is silent when automatic compaction settles as %s",
    (status) => {
      expect(
        agent_notifications.decideNative({
          ...settled(status),
          kind: "automatic_compaction_settled",
          status,
        })
      ).toBeNull();
    }
  );

  it("shows a completion excerpt with Markdown formatting removed", () => {
    const decision = agent_notifications.decideNative(settled("succeeded"), {
      title: "Draft",
      text: "## Ready\n\n- **Bold** and _italic_\n- [View draft](https://example.test) or open `a*b.md`",
    });
    expect(decision).toEqual({
      title: "Draft",
      body: "Ready Bold and italic View draft or open a*b.md",
    });
  });

  it("shows questions in plain text", () => {
    const decision = agent_notifications.decideNative({
      kind: "question_asked",
      session: { id: "chat" },
      sessionId: "chat",
      turnId: "turn",
      waitId: "wait",
      side: false,
      title: null,
      question: "Use the **current** version?",
    });
    expect(decision?.body).toBe("Use the current version?");
  });

  it("bounds the plain-text excerpt without splitting a Unicode character", () => {
    const text = `**${"🌱".repeat(181)}**`;
    const decision = agent_notifications.decideNative(settled("succeeded"), {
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
      agent_notifications.decideNative(settled("timed_out" as never))
    ).toBeNull();
  });
});
