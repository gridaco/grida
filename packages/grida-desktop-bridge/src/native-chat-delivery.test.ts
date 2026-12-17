// GRIDA-SEC-004 — only host projections identify a message from another chat.
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  parseNativeChatDelivery,
  parseNativeChatDeliveryAction,
  parseNativeChatMessageContext,
  parseNativeChatReference,
  type DesktopNativeChat,
  type NativeChatApproval,
  type NativeChatApprovalAction,
  type NativeChatDelivery,
  type NativeChatDeliveryAction,
  type NativeChatMessage,
  type NativeChatMessageInput,
  type NativeChatReference,
  type NativeChatReferenceMetadata,
  type NativeChatTextUpdate,
} from "./index";

const origin: NativeChatDelivery = {
  owner: "local:desktop",
  workspace: "/work/Sketches",
  session: "chat-1",
  delivery: "dispatch/2",
  label: "Sketches",
  temporary: false,
};

describe("saved chat references", () => {
  it("accepts only the exact scoped identity, independent of the display label", () => {
    const { workspace, owner, session } = origin;
    const reference: NativeChatReference = { workspace, owner, session };
    expect(parseNativeChatReference(reference)).toEqual(reference);
    for (const invalid of [
      { owner, session },
      { workspace, session },
      { workspace, owner },
      { ...reference, owner: "other owner" },
      { ...reference, workspace: "🌐".repeat(1025) },
      { ...reference, session: "id".repeat(129) },
      { ...reference, title: "Display label" },
      { ...reference, temporary: false },
      { ...reference, path: "/workspace" },
      origin,
    ]) {
      expect(parseNativeChatReference(invalid)).toBeNull();
    }
  });

  it("keeps passive metadata lookup and explicit navigation optional and separate", () => {
    const legacy: Pick<
      DesktopNativeChat,
      "resolveChatReference" | "openChatReference"
    > = {};
    expect(legacy.resolveChatReference).toBeUndefined();
    expect(legacy.openChatReference).toBeUndefined();
    expectTypeOf<
      NonNullable<DesktopNativeChat["resolveChatReference"]>
    >().toEqualTypeOf<
      (
        reference: NativeChatReference
      ) => Promise<NativeChatReferenceMetadata | null>
    >();
    expectTypeOf<{
      workspaceId: string;
      sessionId: string;
      title: string | null;
    }>().toExtend<NativeChatReferenceMetadata>();
    expectTypeOf<
      NonNullable<DesktopNativeChat["openChatReference"]>
    >().toEqualTypeOf<(reference: NativeChatReference) => Promise<boolean>>();
  });
});

describe("parseNativeChatDelivery", () => {
  it("shares the captured origin between live and retained input and permits legacy omission", () => {
    const message: NativeChatMessage = {
      role: "user",
      messageId: "message",
      text: "Here is the draft.",
    };
    const update: NativeChatTextUpdate = {
      ...message,
      kind: "text",
      turnId: "turn",
      offsetBytes: 0,
      replace: true,
    };
    expect(message.delivery).toBeUndefined();
    expect(update.delivery).toBeUndefined();
    expectTypeOf<NativeChatMessage["delivery"]>().toEqualTypeOf<
      NativeChatDelivery | undefined
    >();
    expectTypeOf<NativeChatTextUpdate["delivery"]>().toEqualTypeOf<
      NativeChatMessage["delivery"]
    >();
    for (const delivery of [
      origin,
      { ...origin, temporary: true, label: null },
    ]) {
      const live: NativeChatTextUpdate = { ...update, delivery };
      const replay: NativeChatMessage = { ...message, delivery };
      expect(parseNativeChatDelivery(live.delivery)).toEqual(replay.delivery);
    }
  });

  it("preserves exact scoped identities and enforces UTF-8 bounds before display", () => {
    const atLimit = {
      ...origin,
      owner: "s".repeat(256),
      session: "A_-.0:/@",
      workspace: "🌐".repeat(1024),
      label: "가".repeat(85) + " ",
    };
    expect(parseNativeChatDelivery(atLimit)).toEqual(atLimit);
    for (const key of ["owner", "session", "delivery"]) {
      for (const id of ["", "name space", "#", "x\n", "한", "i".repeat(257)]) {
        expect(parseNativeChatDelivery({ ...origin, [key]: id })).toBeNull();
      }
    }
    for (const field of ["workspace", "label"] as const) {
      for (const value of [
        "",
        "  ",
        "x\u0085",
        "x\u0000",
        "\ud800",
        atLimit[field] + "x",
      ]) {
        expect(
          parseNativeChatDelivery({ ...origin, [field]: value })
        ).toBeNull();
      }
    }
  });

  it("rejects incomplete, inherited and extended origins", () => {
    for (const key of Object.keys(origin)) {
      const incomplete = { ...origin };
      Reflect.deleteProperty(incomplete, key);
      expect(parseNativeChatDelivery(incomplete)).toBeNull();
    }
    for (const invalid of [
      null,
      [],
      Object.create(origin),
      { ...origin, temporary: 1 },
      { ...origin, workspace: null },
      { ...origin, reviewId: "review" },
    ]) {
      expect(parseNativeChatDelivery(invalid)).toBeNull();
    }
  });

  it("keeps authored message context and display parts separate from attribution", () => {
    expectTypeOf<
      Extract<keyof NativeChatMessageInput, "delivery">
    >().toEqualTypeOf<never>();
    const context = { modelText: "From another chat", displayParts: [] };
    expect(
      parseNativeChatMessageContext({ ...context, delivery: origin })
    ).toBeNull();
    expect(
      parseNativeChatMessageContext({
        ...context,
        displayParts: [{ kind: "chat.delivery", version: 1, data: origin }],
      })
    ).toBeNull();
    expect(parseNativeChatMessageContext(context)).toEqual(context);
  });
});

describe("parseNativeChatDeliveryAction", () => {
  const create = {
    tool: "create_thread",
    cwd: "/work/Sketches",
    message: "  Please review.\nKeep this line.  ",
  } as const;
  const send = {
    ...create,
    tool: "send_message_to_thread",
    threadId: "review",
  } as const;

  it("requires a separate opt-in to receive chat delivery review tokens", () => {
    type Request = Parameters<NonNullable<DesktopNativeChat["approvals"]>>;
    expectTypeOf<Request>().toEqualTypeOf<
      [
        attachmentId: string,
        observationId: string,
        acceptsCommandRetries?: true,
        acceptsManagedOutbound?: true,
        acceptsCommandSessions?: true,
        acceptsChatDelivery?: true,
        acceptsChatLifecycle?: true,
      ]
    >();
    const commands: Request = ["attachment", "observation", true, true, true];
    const delivery: Request = [
      "attachment",
      "observation",
      undefined,
      undefined,
      undefined,
      true,
    ];
    expect(commands[5]).toBeUndefined();
    expect(delivery[5]).toBe(true);
    expect(delivery[6]).toBeUndefined();
  });

  it("keeps the exact destination, message and explicit settings for a single decision", () => {
    const settings = {
      model: "example/model",
      reasoningEffort: "xhigh",
    } as const;
    const actions: NativeChatDeliveryAction[] = [
      create,
      send,
      { ...create, ...settings, title: "Review", speed: "fast" },
      { ...create, reasoningEffort: "ultra" },
      { ...create, reasoningEffort: "low", speed: "ultrafast" },
      { ...send, reasoningEffort: "ultra" },
      { ...send, ...settings, ownerId: "local:desktop" },
    ];
    for (const action of actions) {
      const pending: NativeChatApproval = {
        ...action,
        root: "workspace",
        reviewId: "review",
      };
      expect(parseNativeChatDeliveryAction(action)).toEqual(action);
      expect(parseNativeChatDeliveryAction(pending)).toBeNull();
    }
    expectTypeOf<NativeChatDeliveryAction>().toExtend<NativeChatApprovalAction>();
    expectTypeOf<NativeChatDeliveryAction>().not.toExtend<NativeChatApproval>();
    expectTypeOf<
      typeof create & { threadId: string }
    >().not.toExtend<NativeChatApprovalAction>();
    expectTypeOf<
      typeof send & { speed: "fast" }
    >().not.toExtend<NativeChatApprovalAction>();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["answerApproval"]>>
    >().toEqualTypeOf<[string, string, "approve_once" | "decline"]>();
  });

  it("refuses partial or ambiguous destinations, unsupported settings and embedded decisions", () => {
    for (const invalid of [
      { ...create, cwd: "" },
      { ...create, title: "a\nb" },
      { ...create, title: "x".repeat(257) },
      { ...create, message: "  \n" },
      { ...create, speed: "turbo" },
      { ...create, speed: "ultra" },
      { ...create, reasoningEffort: "standard" },
      { ...create, threadId: "other" },
      { ...send, threadId: undefined },
      { ...send, threadId: "two ids" },
      { ...send, ownerId: "" },
      { ...send, title: "Other" },
      { ...send, speed: "fast" },
      { ...send, model: "invalid model" },
      { ...send, reasoningEffort: "ultrafast" },
      { ...send, tool: "read_thread" },
      { ...send, approved: true },
      { ...send, delivery: origin },
    ]) {
      expect(parseNativeChatDeliveryAction(invalid)).toBeNull();
    }
  });

  it("rejects an oversized message instead of truncating the reviewed text", () => {
    const message = "🌐".repeat(8192);
    expect(parseNativeChatDeliveryAction({ ...send, message })?.message).toBe(
      message
    );
    expect(
      parseNativeChatDeliveryAction({ ...send, message: message + "x" })
    ).toBeNull();
  });
});
