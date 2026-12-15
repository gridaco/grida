import { describe, expect, it, vi } from "vitest";
import type {
  NativeChatMessage,
  NativeChatTranscriptPage,
} from "@grida/desktop-bridge";
import { TranscriptFind } from "./transcript-find";
import { transcript_find_text } from "./transcript-find-text";
import { turn_activity } from "./turn-activity";

function message(
  messageId: string,
  text: string,
  role: NativeChatMessage["role"] = "assistant"
): NativeChatMessage {
  return { messageId, text, role };
}

function blocks(...messages: NativeChatMessage[]) {
  return turn_activity.group(messages, [], null);
}

function page(...messages: NativeChatMessage[]): NativeChatTranscriptPage {
  return { view: 1, older: null, messages };
}

describe("TranscriptFind", () => {
  it("wraps between a user's lowercase match and an assistant's capitalized match", () => {
    const find = new TranscriptFind();
    find.update(
      "find",
      blocks(
        message(
          "question",
          "Our transcription view lacks 'find' (cmd+f)",
          "user"
        ),
        message("comment", "I’ll trace how Find should reach it.")
      ),
      []
    );
    expect(find.total).toBe(2);
    find.select(0);
    expect(find.active).toEqual({ id: "question", occurrence: 0 });
    expect(find.position).toBe(1);
    find.select(-1);
    expect(find.active).toEqual({ id: "comment", occurrence: 0 });
    expect(find.position).toBe(2);
    find.select(2);
    expect(find.position).toBe(1);
  });

  it("treats operator characters literally, matches across formatting, and clears a stale selection", () => {
    const find = new TranscriptFind();
    const transcript = blocks(
      message(
        "code",
        "Use `a.*(b)[0]+` for **빠른** [검색](./notes) and `a.*(b)[0]+`."
      )
    );
    find.update("a.*(b)[0]+", transcript, []);
    expect(find.total).toBe(2);
    find.select(1);
    expect(find.active).toEqual({ id: "code", occurrence: 1 });
    find.update(" 빠른   검색 ", transcript, []);
    expect(find.total).toBe(1);
    expect(find.active).toBeNull();
    find.select(0);
    find.update("\n\t ", transcript, []);
    expect(find.total).toBe(0);
    expect(find.position).toBe(0);
    expect(find.active).toBeNull();
    expect(find.row("code")).toBeUndefined();
  });

  it("follows the display order of steering, collapsed commentary and the final answer on earlier pages", () => {
    const find = new TranscriptFind();
    const turnId = "turn";
    const history: NativeChatTranscriptPage = {
      view: 1,
      older: null,
      turns: [{ turnId, status: "succeeded", startedAtMs: 0 }],
      messages: [
        { ...message("request", "match", "user"), turnId, activityOrder: 1 },
        { ...message("steer", "match", "user"), turnId, activityOrder: 3 },
        {
          ...message("work", "match"),
          turnId,
          phase: "progress",
          activityOrder: 2,
        },
        {
          ...message("answer", "match"),
          turnId,
          phase: "answer",
          activityOrder: 4,
        },
      ],
    };
    find.update("match", [], [history]);
    expect(find.total).toBe(4);
    for (const [index, id] of [
      "request",
      "work",
      "steer",
      "answer",
    ].entries()) {
      find.select(index);
      expect(find.active?.id).toBe(id);
    }
  });

  it("retains the selected occurrence through page overlap, mounting and live growth", () => {
    const find = new TranscriptFind();
    const before = message("before", "old hit");
    const target = message("target", "hit and hit");
    const stream = message("stream", "new");
    const current = blocks(target, stream);
    find.update("hit", current, []);
    find.select(1);
    // The earlier page ends on an older copy of the still-growing target.
    find.update("hit", current, [page(before, { ...target, text: "hit" })]);
    expect(find.needsPage("before")).toBe(true);
    expect(find.needsPage("target")).toBe(false);
    expect(find.total).toBe(3);
    expect(find.position).toBe(3);
    find.update(
      "hit",
      blocks(before, target, { ...stream, text: "new hit" }),
      []
    );
    expect(find.total).toBe(4);
    expect(find.active).toEqual({ id: "target", occurrence: 1 });
    expect(find.position).toBe(3);
    find.update("hit", blocks(before, { ...target, text: "one hit" }), []);
    expect(find.active).toBeNull();
    expect(find.total).toBe(2);
  });

  it("excludes a message during revision, compaction markers and tool activity", () => {
    const find = new TranscriptFind();
    const edited = message("source", "needle", "user");
    const tools: NativeChatMessage = {
      ...message("tool", ""),
      activity: [
        { callId: "call", title: "needle", kind: "read", outcome: "succeeded" },
      ],
    };
    const transcript: turn_activity.Block[] = [
      ...blocks(edited, tools),
      {
        kind: "compaction",
        compactionId: "id",
        turnId: "turn",
        summary: "needle",
      },
    ];
    find.update("needle", transcript, [page(edited)], edited.messageId);
    find.select(0);
    expect(find.total).toBe(0);
    expect(find.active).toBeNull();
    find.update("needle", transcript, []);
    expect(find.total).toBe(1);
  });

  it("reuses projected history for query edits and projects only changed messages during streaming", () => {
    const project = vi.spyOn(transcript_find_text, "of");
    try {
      const find = new TranscriptFind();
      const old = page(
        ...Array.from({ length: 1000 }, (_, id) =>
          message(String(id), "a".repeat(100))
        )
      );
      const first = message("first", "a");
      const transcript = blocks(first);
      Array.from(find.prepare(transcript, [old]));
      expect(project).toHaveBeenCalledTimes(1001);
      find.update("a", transcript, [old]);
      expect(find.total).toBe(100001);
      find.select(99999);
      expect(find.active).toEqual({ id: "999", occurrence: 99 });
      expect(project).toHaveBeenCalledTimes(1001);
      find.update("aa", transcript, [old]);
      expect(find.total).toBe(50000);
      expect(project).toHaveBeenCalledTimes(1001);
      find.update("aa", blocks({ ...first, text: "aa" }), [old]);
      expect(find.total).toBe(50001);
      expect(project).toHaveBeenCalledTimes(1002);
    } finally {
      project.mockRestore();
    }
  });
});
