// GRIDA-SEC-004 — scoped native chat IPC and observation fixtures.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { NATIVE_CHAT_MAX_SESSION_ATTACHMENTS } from "@grida/desktop-bridge";
import type {
  DesktopNativeChat,
  NativeChatPermissionMode,
  NativeChatReadiness,
  NativeChatSnapshot,
  NativeChatProfileSelection,
  NativeChatStreamUpdate,
} from "@grida/desktop-bridge";
import { describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../bridge/contract";
import {
  NativeChatIpc,
  type ActiveNativeChat,
  type NativeChatProfileOwner,
  type NativeChatWindowTarget,
  type NativeWelcomeWorkspace,
} from "./native-chat-ipc";
import { NativeChatOutputs } from "./native-chat-outputs";
import { NativeChatSelections } from "./native-chat-selections";
import { NativeAgentChat, type NativeChatSession } from "./native-agent-chat";
import { DesktopPersonalization } from "./desktop-personalization";
import { NativeAgentConfig } from "./native-agent-config";
import { NativeAgentProcess } from "./native-agent-process";
import { NativeWorkspaceAgents } from "./native-workspace-agents";
import type { NativeSavedChatDeletionPreview } from "./native-agent-deletion";
import { NativeEditorSurfaceEndpoints } from "./native-editor-surfaces";
import { NativeDocumentIdentityBusy } from "./native-document-files";
import type { DesktopMediaHost } from "./media-host";
import {
  DesktopAccountSession,
  DesktopGatewayGrantUnavailable,
} from "./account-session";
import type { NativeNestedDeckGrant } from "./native-workspace-catalog";

type FxResultActions = Parameters<NativeChatIpc["openFxResult"]>[5];

const ORIGIN = "https://fixture.invalid";
const WORKSPACE = "workspace";
const WORKSPACE_URL = `${ORIGIN}/desktop/workspace?id=${WORKSPACE}`;
const UPDATE = {
  kind: "text",
  role: "assistant",
  messageId: "message",
  turnId: "turn",
  text: "Visible text",
  offsetBytes: 0,
  replace: true,
} as const;

it("reopens an admitted attachment at the frame limit without admitting a new chat", async () => {
  const { ipc, first, second } = setup();
  const retained = await ipc.load(first.event, "retained-session");
  const other = await ipc.load(second.event, retained.sessionId);
  expect(other.attachmentId).not.toBe(retained.attachmentId);
  const remaining = await Promise.all(
    Array.from(
      { length: NATIVE_CHAT_MAX_SESSION_ATTACHMENTS - 1 },
      (_, index) => ipc.load(first.event, `pending-session-${index}`)
    )
  );
  await expect(ipc.load(first.event, "new-session")).rejects.toThrow(
    "native_chat_attachment_limit"
  );
  await expect(ipc.load(first.event, retained.sessionId)).resolves.toEqual(
    retained
  );
  ipc.detach(first.event, remaining[0].attachmentId);
  await expect(ipc.load(first.event, "new-session")).resolves.toMatchObject({
    sessionId: "new-session",
  });
});

const HOOK = {
  id: "inspect",
  source: "user-selected:check.json",
  event: "before_tool",
  tool: "read_file",
  enabled: true,
  mode: "required",
  executable: "/usr/bin/printf",
  arguments: ["%s", '{"decision":"allow"}'],
  timeoutMs: 1000,
  revision: "a".repeat(64),
} as const;
const HOOKS = {
  supportedEvents: ["before_tool"],
  active: [],
  saved: [HOOK],
  activation: "current",
  results: [],
} as const;

it("reads pre-chat skills only for the current composer and admitted workspace", async () => {
  const pending = Promise.withResolvers<[]>();
  const list = vi.fn<(workspaceId?: string) => Promise<[]>>(
    async () => pending.promise
  );
  const { ipc } = setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    list
  );
  const home = windowAt(`${ORIGIN}/desktop/welcome`);
  const workbench = windowAt();
  const personal = ipc.skills(home.event, undefined);
  const selected = ipc.skills(home.event, "selected");
  const inferred = ipc.skills(workbench.event, undefined);
  await expect(ipc.skills(home.event, "/private")).rejects.toThrow(
    "native_chat_skills_invalid"
  );
  await expect(ipc.skills(workbench.event, "another")).rejects.toThrow(
    "native_chat_scope_changed"
  );
  await expect(
    ipc.skills(windowAt(`${ORIGIN}/desktop/settings`).event, undefined)
  ).rejects.toThrow("native_chat_scope_changed");
  expect(list.mock.calls).toEqual([[undefined], ["selected"], [WORKSPACE]]);
  home.contents.emit("did-start-navigation", { isMainFrame: true });
  pending.resolve([]);
  await expect(personal).rejects.toThrow("native_chat_scope_changed");
  await expect(selected).rejects.toThrow("native_chat_scope_changed");
  await expect(inferred).resolves.toEqual([]);
});

it("keeps the captured editor observation on its exact workbench, chat and input", async () => {
  const sample = {
    kind: "selection",
    surface: "workflow-viewer",
    sampledAt: 123,
    payload: { selection: "original" },
  };
  const browserTools = {
    captureEditorObservation: vi.fn<() => Promise<typeof sample>>(
      async () => sample
    ),
  } as unknown as NonNullable<ConstructorParameters<typeof NativeChatIpc>[12]>;
  const { ipc, first, second, chat } = setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    browserTools
  );
  expect(await ipc.captureEditorContext(first.event)).toBeNull();
  Object.defineProperty(chat, "acceptsEditorContext", { value: true });
  const { attachmentId } = await ipc.create(first.event);
  const other = await ipc.create(second.event);
  const captureId = await ipc.captureEditorContext(first.event);
  expect(captureId).toMatch(/^[a-f0-9-]{36}$/);
  sample.payload.selection = "new";
  const enqueue = vi.spyOn(chat, "enqueue");
  const send = (event: IpcMainInvokeEvent, attachment: string, input: string) =>
    ipc.enqueue(
      event,
      attachment,
      input,
      "Explain.",
      "act",
      undefined,
      undefined,
      undefined,
      captureId
    );
  await expect(send(second.event, other.attachmentId, "input")).rejects.toThrow(
    "native_chat_editor_context_unavailable"
  );
  await send(first.event, attachmentId, "input");
  await send(first.event, attachmentId, "input");
  expect(enqueue.mock.calls.map((call) => call.at(-1))).toEqual([
    { ...sample, payload: { selection: "original" } },
    { ...sample, payload: { selection: "original" } },
  ]);
  await expect(send(first.event, attachmentId, "different")).rejects.toThrow(
    "native_chat_editor_context_unavailable"
  );
});

it("reports desired-binding image eligibility without borrowing another active model or activating it", async () => {
  const text = "a".repeat(64),
    image = "b".repeat(64);
  let state = {
    target: { sessionId: "saved" },
    revision: 1,
    selection: {
      profileId: text,
      modelId: "text-model",
      effort: "high" as const,
    },
    available: true,
  };
  const list = vi.fn<NativeChatProfileOwner["list"]>(async () => ({
    choices: [
      { id: text, model: "Text", connection: "A" },
      { id: image, model: "Image", connection: "B", imageInput: true as const },
    ],
    saved: [],
    modelChanges: true as const,
  }));
  const select = vi.fn<NativeChatProfileOwner["select"]>(async () => {});
  const selections = {
    read: async () => state,
    prepareInput: async (
      ...args: Parameters<NativeChatSelections["prepareInput"]>
    ) => preparedTestSelection(state, args[2], args[3]),
    readDefaults: () => null,
  } as unknown as NonNullable<ConstructorParameters<typeof NativeChatIpc>[11]>;
  const { ipc, first, chat } = setup(
    undefined,
    undefined,
    undefined,
    { list, select },
    selections
  );
  Object.defineProperties(chat, {
    acceptsPng: { value: true, configurable: true },
    acceptsSelectedImage: { value: true, configurable: true },
    supportsSelectedImage: { value: true },
    acceptsInputRoutes: { value: true },
  });
  const session = await ipc.load(first.event, "saved");
  chat.inputReceipt = vi.fn<typeof chat.inputReceipt>(async () => {
    throw new Error("input_unavailable");
  });
  const submit = (chat.submitSelectedImage =
    vi.fn<NonNullable<typeof chat.submitSelectedImage>>());
  const send = () =>
    ipc.submitSelectedImage(first.event, session.attachmentId, {
      inputId: "image",
      selectionRevision: state.revision,
    });
  await ipc.selection(first.event, { sessionId: "saved" });
  expect(await ipc.acceptsPng(first.event, session.attachmentId)).toBe(false);
  expect(await ipc.acceptsSelectedImage(first.event)).toBe(false);
  await expect(send()).rejects.toThrow("image_input_unavailable");
  expect(submit).not.toHaveBeenCalled();
  state = {
    ...state,
    revision: 2,
    selection: { ...state.selection, profileId: image, modelId: "image-model" },
  };
  Object.defineProperties(chat, {
    acceptsPng: { value: false },
    acceptsSelectedImage: { value: false },
  });
  await ipc.selection(first.event, { sessionId: "saved" });
  expect(await ipc.acceptsPng(first.event, session.attachmentId)).toBe(true);
  expect(await ipc.acceptsSelectedImage(first.event)).toBe(true);
  await send();
  expect(submit).toHaveBeenCalledTimes(1);
  const openSide = chat.openSideChat.bind(chat);
  vi.spyOn(chat, "openSideChat").mockImplementation(async (parent) => {
    const opened = await openSide(parent);
    return {
      ...opened,
      session: { ...opened.session, sideImageInput: true },
    };
  });
  const side = await ipc.openSideChat(first.event, session.attachmentId);
  state = { ...state, available: false };
  await ipc.selection(first.event, { sessionId: "saved" });
  expect(await ipc.acceptsPng(first.event, session.attachmentId)).toBe(false);
  expect(await ipc.acceptsSelectedImage(first.event)).toBe(false);
  expect(await ipc.acceptsPng(first.event, side.attachmentId)).toBe(true);
  expect(await ipc.acceptsSelectedImage(first.event, side.attachmentId)).toBe(
    true
  );
  await ipc.submitSelectedImage(first.event, side.attachmentId, {
    inputId: "side-image",
  });
  expect(submit).toHaveBeenCalledTimes(2);
  expect(select).not.toHaveBeenCalled();
});

it("binds selected-image custody to its admitted attachment and refuses late delivery", async () => {
  const { ipc, first, second, chat } = setup();
  chat.inputReceipt = vi.fn<typeof chat.inputReceipt>(async () => {
    throw new Error("input_unavailable");
  });
  const reply =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<typeof chat.submitSelectedImage>>>
    >();
  const submit = vi.fn<NonNullable<typeof chat.submitSelectedImage>>(
    () => reply.promise
  );
  Object.defineProperty(chat, "acceptsSelectedImage", { value: true });
  chat.submitSelectedImage = submit;
  const opened = await ipc.create(first.event);
  const input = {
    action: "submit",
    inputId: "selected-input",
    text: "Inspect",
    name: "original.jpg",
    bytes: new ArrayBuffer(12),
    operatingRegime: "act",
  };
  await expect(
    ipc.submitSelectedImage(second.event, opened.attachmentId, input)
  ).rejects.toThrow("attachment_unavailable");
  expect(submit).not.toHaveBeenCalled();
  const pending = ipc.submitSelectedImage(
    first.event,
    opened.attachmentId,
    input
  );
  await vi.waitFor(() =>
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      input
    )
  );
  first.contents.emit("did-start-navigation", { isMainFrame: true });
  reply.resolve({
    sessionId: opened.sessionId,
    inputId: input.inputId,
    inputPosition: 1,
    turnId: null,
    disposition: "queued",
  });
  await expect(pending).rejects.toThrow("attachment_unavailable");
});

it("reuses an accepted image receipt without revisions or current model support and preserves an unknown lookup", async () => {
  const { ipc, first, chat } = setup();
  const opened = await ipc.create(first.event);
  const receipt = {
    sessionId: opened.sessionId,
    inputId: "original-input",
    inputPosition: 1,
    turnId: null,
    disposition: "queued" as const,
  };
  const read = vi.fn<typeof chat.inputReceipt>();
  read
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(new Error("native_agent_request_timeout"))
    .mockRejectedValueOnce(new Error("input_unavailable"));
  chat.inputReceipt = read;
  const submit = vi.fn<NonNullable<typeof chat.submitSelectedImage>>();
  chat.submitSelectedImage = submit;
  const request = { inputId: receipt.inputId };
  await expect(
    ipc.submitSelectedImage(first.event, opened.attachmentId, request)
  ).resolves.toEqual(receipt);
  await expect(
    ipc.submitSelectedImage(first.event, opened.attachmentId, request)
  ).rejects.toThrow("timeout");
  await expect(
    ipc.submitSelectedImage(first.event, opened.attachmentId, request)
  ).rejects.toThrow("image_input_unavailable");
  expect(submit).not.toHaveBeenCalled();
});

it("checks search permission before returning a selected-image receipt after its custody is retired", async () => {
  const { ipc, first, chat } = setup();
  const opened = await ipc.create(first.event);
  const read = vi.fn<typeof chat.inputReceipt>(
    async (session, inputId, expected) => {
      if (expected !== undefined && expected !== (inputId === "search"))
        throw new Error("submission_web_search_changed");
      return {
        sessionId: session.id,
        inputId,
        inputPosition: 1,
        turnId: null,
        disposition: "queued",
      };
    }
  );
  chat.inputReceipt = read;
  const submit = (chat.submitSelectedImage =
    vi.fn<NonNullable<typeof chat.submitSelectedImage>>());
  for (const inputId of ["search", "plain"]) {
    const on = { inputId, webSearch: true };
    const off = { inputId };
    await expect(
      ipc.submitSelectedImage(
        first.event,
        opened.attachmentId,
        inputId === "search" ? off : on
      )
    ).rejects.toThrow("submission_web_search_changed");
    const receipt = await ipc.inputReceipt(
      first.event,
      opened.attachmentId,
      inputId
    );
    await expect(
      ipc.submitSelectedImage(
        first.event,
        opened.attachmentId,
        inputId === "search" ? on : off
      )
    ).resolves.toEqual(receipt);
  }
  expect(submit).not.toHaveBeenCalled();
});

it("inspects hook results only for an attachment owned by the current frame", async () => {
  const f = setup();
  const inspect = vi.fn<NonNullable<typeof f.chat.inspectHooks>>(
    async () => HOOKS
  );
  f.chat.inspectHooks = inspect;
  const attachment = await f.ipc.create(f.first.event);
  await expect(
    f.ipc.inspectHooks(f.second.event, attachment.attachmentId)
  ).rejects.toThrow("native_chat_attachment_unavailable");
  expect(inspect).not.toHaveBeenCalled();
  expect(
    await f.ipc.inspectHooks(f.first.event, attachment.attachmentId)
  ).toEqual(HOOKS);
  expect(inspect).toHaveBeenCalledWith(attachment.sessionId);
});

it("requires native selection and exact trust before saving a hook", async () => {
  const choose = vi.fn<() => Promise<string | null>>(
    async () => "/fixture/check.json"
  );
  const confirm = vi.fn<() => Promise<boolean>>(async () => false);
  const f = setup(undefined, undefined, { choose, confirm });
  const review = { definition: HOOK, workspace: "/fixture/workspace" };
  f.chat.reviewHook = vi.fn<NonNullable<typeof f.chat.reviewHook>>(
    async () => review
  );
  const install = vi.fn<NonNullable<typeof f.chat.installHook>>(async () => {});
  f.chat.installHook = install;
  f.chat.inspectHooks = vi.fn<NonNullable<typeof f.chat.inspectHooks>>(
    async () => HOOKS
  );
  expect(await f.ipc.importHook(f.first.event)).toBeNull();
  expect(install).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(
    f.first.contents,
    HOOK,
    review.workspace,
    "install"
  );
  confirm.mockResolvedValue(true);
  expect(await f.ipc.importHook(f.first.event)).toEqual(HOOKS);
  expect(install).toHaveBeenCalledWith(review);
});

it("revokes hook trust review when its window navigates", async () => {
  const decision = Promise.withResolvers<boolean>();
  const confirm = vi.fn<() => Promise<boolean>>(async () => decision.promise);
  const f = setup(undefined, undefined, {
    choose: async () => "/fixture/check.json",
    confirm,
  });
  f.chat.reviewHook = vi.fn<NonNullable<typeof f.chat.reviewHook>>(
    async () => ({
      definition: HOOK,
      workspace: "/fixture/workspace",
    })
  );
  const install = vi.fn<NonNullable<typeof f.chat.installHook>>(async () => {});
  f.chat.installHook = install;
  f.chat.inspectHooks = vi.fn<NonNullable<typeof f.chat.inspectHooks>>(
    async () => HOOKS
  );
  const pending = f.ipc.importHook(f.first.event);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  await expect(f.ipc.importHook(f.first.event)).rejects.toThrow(
    "native_hook_review_busy"
  );
  f.first.contents.emit("did-start-navigation", { isMainFrame: true });
  decision.resolve(true);
  await expect(pending).rejects.toThrow(
    /native_chat_(?:scope_changed|attachment_unavailable|unavailable)/
  );
  expect(install).not.toHaveBeenCalled();
});

it("requires current saved revision and native confirmation before removing a hook", async () => {
  const confirm = vi.fn<() => Promise<boolean>>(async () => false);
  const f = setup(undefined, undefined, {
    choose: async () => null,
    confirm,
  });
  f.chat.inspectHooks = vi.fn<NonNullable<typeof f.chat.inspectHooks>>(
    async () => HOOKS
  );
  const remove = vi.fn<NonNullable<typeof f.chat.removeHook>>(async () => {});
  f.chat.removeHook = remove;
  await expect(
    f.ipc.removeHook(f.first.event, HOOK.id, "stale")
  ).rejects.toThrow("native_hook_revision_changed");
  expect(confirm).not.toHaveBeenCalled();
  await f.ipc.removeHook(f.first.event, HOOK.id, HOOK.revision);
  expect(remove).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await f.ipc.removeHook(f.first.event, HOOK.id, HOOK.revision);
  expect(remove).toHaveBeenCalledWith(HOOK.id, HOOK.revision);
});

it("binds requested Library selection and its answer to the observed chat frame", async () => {
  const { ipc, chat, first, second } = setup();
  expect(ipc.acceptsLibrarySelection(first.event)).toBe(false);
  Object.assign(chat, { acceptsLibrarySelection: true });
  chat.submitWithLibrarySelection = vi.fn<
    NonNullable<typeof chat.submitWithLibrarySelection>
  >(async (session, inputId) => chat.submit(session, inputId, "Fixture"));
  const selections = vi.fn<NonNullable<typeof chat.librarySelections>>(
    async (session, observed) => [
      {
        initialSearchQuery: "geometric print",
        waitId: "library-selection/fixture",
        references: true,
        task: {
          sessionId: session.id,
          turnId: observed.current!.turnId,
          requestId: "desktop-library-selection-fixture",
          expectedSessionRevision: observed.sessionRevision,
          expectedControlRevision: observed.current!.controlRevision,
        },
      },
    ]
  );
  chat.librarySelections = selections;
  const answer = vi.fn<NonNullable<typeof chat.answerLibrarySelection>>();
  chat.answerLibrarySelection = answer;
  const attached = await ipc.create(first.event);
  const other = await ipc.create(second.event);
  expect(ipc.acceptsLibrarySelection(first.event)).toBe(true);
  await expect(
    ipc.submitWithLibrarySelection(
      second.event,
      attached.attachmentId,
      "foreign",
      "Find a reference."
    )
  ).rejects.toThrow("native_chat_attachment_unavailable");
  await expect(
    ipc.submitWithLibrarySelection(
      first.event,
      attached.attachmentId,
      "own",
      "Find a reference.",
      "act",
      "standard"
    )
  ).resolves.toMatchObject({ inputId: "own" });
  expect(chat.submitWithLibrarySelection).toHaveBeenCalledOnce();
  const { observationId } = await ipc.observe(
    first.event,
    attached.attachmentId
  );
  const [selection] = await ipc.librarySelections(
    first.event,
    attached.attachmentId,
    observationId
  );
  expect(selection).toEqual({
    selectionId: JSON.stringify(["turn", "library-selection/fixture"]),
    reviewId: expect.any(String),
    initialSearchQuery: "geometric print",
    references: true,
  });
  expect(
    await ipc.librarySelections(
      first.event,
      attached.attachmentId,
      observationId
    )
  ).toEqual([selection]);
  await expect(
    ipc.librarySelections(second.event, other.attachmentId, observationId)
  ).rejects.toThrow("native_chat_observation_unavailable");
  await expect(
    ipc.answerLibrarySelection(
      second.event,
      other.attachmentId,
      selection.reviewId,
      { kind: "skipped" }
    )
  ).rejects.toThrow("native_chat_library_selection_unavailable");
  expect(answer).not.toHaveBeenCalled();
  const id = "2869f043-e4ee-41bd-8965-1d5b739e0542";
  const response = {
    kind: "references",
    references: [
      {
        id,
        title: "Geometric print",
        mime: "image/svg+xml",
        href: `${ORIGIN}/library/o/${id}`,
      },
    ],
  } as const;
  answer.mockRejectedValueOnce(new Error("native_agent_request_timeout"));
  await expect(
    ipc.answerLibrarySelection(
      first.event,
      attached.attachmentId,
      selection.reviewId,
      response
    )
  ).rejects.toThrow("native_agent_request_timeout");
  const firstReview = answer.mock.calls[0][1];
  const refresh = await ipc.observe(first.event, attached.attachmentId);
  await expect(
    ipc.librarySelections(
      first.event,
      attached.attachmentId,
      refresh.observationId
    )
  ).resolves.toEqual([selection]);
  expect(await selections.mock.results.at(-1)?.value).not.toContain(
    firstReview
  );
  answer.mockImplementationOnce(async (session, review) => {
    expect(review).toBe(firstReview);
    first.frame.url = `${ORIGIN}/desktop/welcome`;
    return {
      sessionId: session.id,
      turnId: review.task.turnId,
      requestId: review.task.requestId,
      sessionRevision: 2,
      journalPosition: 2,
    };
  });
  await expect(
    ipc.answerLibrarySelection(
      first.event,
      attached.attachmentId,
      selection.reviewId,
      response
    )
  ).rejects.toThrow("native_chat_scope_changed");
  expect(answer).toHaveBeenCalledTimes(2);
  await expect(
    ipc.answerLibrarySelection(
      first.event,
      attached.attachmentId,
      selection.reviewId,
      { kind: "skipped" }
    )
  ).rejects.toThrow("native_chat_attachment_unavailable");
});

it("binds editor observations only to an exact Act text attachment", async () => {
  const { ipc, chat, first, second } = setup();
  const endpoints = new NativeEditorSurfaceEndpoints();
  chat.registerEditorSurfaces = (
    session,
    snapshot,
    current,
    deliver,
    revision
  ) => endpoints.register(session.id, snapshot, current, deliver, revision);
  const submit = vi.spyOn(chat, "submit");
  const enqueue = vi.spyOn(chat, "enqueue");
  const attachment = await ipc.create(first.event);
  const id = attachment.attachmentId;
  const empty = { active: null, open: [], truncated: false };
  expect(() => ipc.publishEditorSurfaces(second.event, id, empty)).toThrow(
    "native_chat_attachment_unavailable"
  );
  expect(() =>
    ipc.publishEditorSurfaces(first.event, id, { ...empty, open: ["/../x"] })
  ).toThrow("native_chat_editor_surfaces_invalid");
  await ipc.submit(first.event, id, "without-snapshot", "Text", "act");
  expect(submit.mock.calls.at(-1)).toHaveLength(4);
  ipc.publishEditorSurfaces(first.event, id, empty);
  await ipc.submit(first.event, id, "act", "Text", "act");
  const selection = submit.mock.calls.at(-1)?.[4];
  const endpointId = selection?.editorEndpointId;
  expect(endpointId).toMatch(/^[a-f0-9-]{36}$/);
  expect(selection).not.toHaveProperty("editorPresentation");
  const read = { sessionId: attachment.sessionId, endpointId };
  expect(endpoints.read(read)).toEqual({ ...read, available: true, ...empty });
  expect(endpoints.read({ ...read, sessionId: "other" })).toMatchObject({
    available: false,
  });
  await ipc.submit(first.event, id, "plan", "Text", "plan");
  expect(submit.mock.calls.at(-1)).toHaveLength(4);
  // A queued Act request keeps the same editor binding a sent one has.
  await ipc.enqueue(first.event, id, "queue", "Text", "act");
  expect(enqueue.mock.calls.at(-1)?.[4]).toEqual({
    editorEndpointId: endpointId,
  });
  await ipc.enqueue(first.event, id, "queue-plan", "Text", "plan");
  expect(enqueue.mock.calls.at(-1)).toHaveLength(4);
  await expect(
    ipc.enqueue(first.event, id, "queue-target", "Text", "plan", undefined, "x")
  ).rejects.toThrow("native_chat_svg_text_target_invalid");
  const unsubscribed = { ...read, callId: randomUUID(), path: "/result.svg" };
  expect(endpoints.open(unsubscribed)).toMatchObject({ requested: false });
  ipc.publishEditorSurfaces(first.event, id, empty, 1);
  await ipc.submit(first.event, id, "act-present", "Text", "act");
  expect(submit.mock.calls.at(-1)?.[4]).toEqual({
    editorEndpointId: endpointId,
    editorPresentation: true,
  });
  expect(endpoints.open(unsubscribed)).toMatchObject({ requested: false });
  const call = { ...read, callId: randomUUID(), path: "/result.svg" };
  const reply = { ...read, callId: call.callId };
  expect(endpoints.open(call)).toEqual({ ...reply, requested: true });
  expect(endpoints.open(call)).toEqual({ ...reply, requested: true });
  expect(endpoints.open({ ...call, path: "/different.svg" })).toEqual({
    ...reply,
    requested: false,
  });
  expect(endpoints.open({ ...call, path: "/../escape" })).toBeNull();
  expect(first.frame.send).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN,
    {
      attachmentId: id,
      path: "/result.svg",
      revision: 1,
      expiresAtMs: expect.any(Number),
    }
  );
  expect(second.frame.send).not.toHaveBeenCalled();
  ipc.detach(first.event, id);
  expect(endpoints.read(read)).toEqual({ ...read, available: false, ...empty });
  expect(endpoints.open(call)).toEqual({ ...reply, requested: false });
});

it("keeps an edit review on the current frame and latest observed revision", async () => {
  const { ipc, chat, first, second } = setup();
  const a = await ipc.load(first.event, "chat-a");
  const b = await ipc.load(second.event, "chat-a");
  const observe = chat.observe.bind(chat);
  let revision = 4;
  chat.observe = async (session) => ({
    ...(await observe(session)),
    current: null,
    sessionRevision: revision,
  });
  const release = Promise.withResolvers<void>();
  chat.prepareRevision = async (
    _attachment,
    _session,
    snapshot,
    messageId,
    check
  ) => {
    check(snapshot.sessionRevision);
    await release.promise;
    check(snapshot.sessionRevision);
    return {
      reviewId: randomUUID(),
      messageId,
      text: "Original",
      subsequentMessages: 1,
    };
  };
  const observed = await ipc.observe(first.event, a.attachmentId);
  expect(() =>
    ipc.prepareRevision(
      second.event,
      b.attachmentId,
      observed.observationId,
      "message"
    )
  ).toThrow("native_chat_observation_unavailable");
  const waiting = ipc.prepareRevision(
    first.event,
    a.attachmentId,
    observed.observationId,
    "message"
  );
  revision = 5;
  await ipc.observe(first.event, a.attachmentId);
  release.resolve();
  await expect(waiting).rejects.toThrow("stale_session_revision");
});

it("allows a paused revision review while requiring a fresh idle review to apply it", async () => {
  const { ipc, chat, first } = setup();
  const { attachmentId } = await ipc.load(first.event, "chat-a");
  const observe = chat.observe.bind(chat);
  let paused = true;
  let checkout = false;
  chat.observe = async (session) => {
    const snapshot = await observe(session);
    return {
      ...snapshot,
      current:
        paused && snapshot.current
          ? { ...snapshot.current, disposition: "suspended", paused: true }
          : null,
      sessionRevision: paused ? 4 : 6,
      admissionPaused: !paused,
      ...(checkout && {
        queueCheckout: { checkoutId: "checkout", inputId: "waiting" },
      }),
    };
  };
  const reviews = new Map<string, number>();
  chat.prepareRevision = async (
    _attachment,
    _session,
    snapshot,
    messageId,
    check
  ) => {
    check(snapshot.sessionRevision);
    const reviewId = randomUUID();
    reviews.set(reviewId, snapshot.sessionRevision);
    return {
      reviewId,
      messageId,
      text: "Original",
      subsequentMessages: 1,
      historyView: 1,
    };
  };
  const accepted = vi.fn<() => void>();
  chat.revise = async (_attachment, session, input, check) => {
    check(reviews.get(input.reviewId));
    accepted();
    return {
      sessionId: session.id,
      view: 7,
      inputId: "replacement",
      inputPosition: 1,
    };
  };
  const review = async () => {
    const { observationId } = await ipc.observe(first.event, attachmentId);
    return ipc.prepareRevision(
      first.event,
      attachmentId,
      observationId,
      "message"
    );
  };
  const apply = (reviewId: string) =>
    ipc.revise(first.event, attachmentId, {
      reviewId,
      text: "Edited",
      operatingRegime: "act",
    });

  const firstReview = await review();
  await expect(apply(firstReview.reviewId)).rejects.toThrow(
    "history_revision_requires_idle"
  );
  paused = false;
  const latestReview = await review();
  expect(latestReview.historyView).toBe(firstReview.historyView);
  await expect(apply(firstReview.reviewId)).rejects.toThrow(
    "stale_session_revision"
  );
  checkout = true;
  await expect(review()).rejects.toThrow("history_revision_requires_idle");
  await expect(apply(latestReview.reviewId)).rejects.toThrow(
    "history_revision_requires_idle"
  );
  expect(accepted).not.toHaveBeenCalled();
  checkout = false;
  const ready = await review();
  await expect(apply(ready.reviewId)).resolves.toMatchObject({
    inputId: "replacement",
  });
  expect(accepted).toHaveBeenCalledTimes(1);
});

function windowAt(url = WORKSPACE_URL) {
  let loading = false;
  const frame = {
    url,
    send: vi.fn<(channel: string, payload: unknown) => void>(),
  };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => loading,
  });
  const sender = contents as unknown as WebContents;
  return {
    frame,
    contents,
    sender,
    setLoading: (value: boolean) => {
      loading = value;
    },
    event: { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent,
  };
}

function setup(
  confirmDeletion?: ConstructorParameters<typeof NativeChatIpc>[3],
  selectArtifactDestination?: (sender: WebContents) => Promise<string | null>,
  hookReview?: ConstructorParameters<typeof NativeChatIpc>[10],
  profiles?: ConstructorParameters<typeof NativeChatIpc>[5],
  selections?: ConstructorParameters<typeof NativeChatIpc>[11],
  browserTools?: ConstructorParameters<typeof NativeChatIpc>[12],
  predictions?: ConstructorParameters<typeof NativeChatIpc>[14],
  skillCatalog?: ConstructorParameters<typeof NativeChatIpc>[15],
  resolveChatExtension?: ConstructorParameters<typeof NativeChatIpc>[16]
) {
  const first = windowAt();
  const second = windowAt();
  const scopes = new Map<WebContents, ActiveNativeChat>();
  const routes = new Map<string, ActiveNativeChat>();
  const listeners = new Map<
    string,
    Set<(update: NativeChatStreamUpdate) => void>
  >();
  const sessions = new Map<string, NativeChatSession>();
  const load = (id: string): NativeChatSession => {
    const session = sessions.get(id) ?? { id };
    sessions.set(id, session);
    return session;
  };
  let position = 1;
  const snapshot = (id: string): NativeChatSnapshot => ({
    sessionId: id,
    sessionRevision: position,
    queuedInputs: 0,
    admissionPaused: false,
    current: {
      turnId: "turn",
      epoch: 1,
      controlRevision: position,
      journalPosition: position,
      historyPosition: 1,
      paused: false,
      cancelled: false,
      disposition: "running",
      status: null,
    },
    latest: null,
  });
  const chat: ActiveNativeChat["chat"] = {
    async list() {
      return { sessionIds: [], nextCursor: null };
    },
    async catalogEntry(session) {
      return {
        sessionId: session.id,
        revision: 0,
        title: null,
        archived: false,
      };
    },
    async organize(session) {
      return {
        sessionId: session.id,
        revision: 1,
        title: "Fixture",
        archived: false,
      };
    },
    async create() {
      return load(`session-${sessions.size}`);
    },
    async load(id) {
      return load(id);
    },
    async openSideChat(parent) {
      const id = `side/${parent.id}/${sessions.size}`;
      return {
        session: load(id),
        side: { id, parent: parent.id, compacted: false, omitted: false },
      };
    },
    async closeSideChat() {},
    async submit(session, inputId) {
      return {
        sessionId: session.id,
        inputId,
        inputPosition: 1,
        turnId: "turn",
        disposition: "claimed",
      };
    },
    async enqueue(session, inputId) {
      return {
        sessionId: session.id,
        inputId,
        inputPosition: 2,
        turnId: null,
        disposition: "queued",
      };
    },
    acceptsPng: false,
    acceptsFile: false,
    async submitImage(session) {
      return this.submit(session, "image-input", "Describe image.");
    },
    async submitFile(session) {
      return this.submit(session, "file-input", "Inspect file.");
    },
    acceptsFileReference: false,
    async submitFileReference(session) {
      return this.submit(session, "reference-input", "Inspect file.");
    },
    async inputReceipt(session, inputId) {
      return this.submit(session, inputId, "Fixture");
    },
    async observe(session) {
      return snapshot(session.id);
    },
    async turnSummary(_session, observed) {
      return {
        turnId: observed.latest!.turnId,
        status: observed.latest!.status!,
        text: "Retained result",
        textTruncated: false,
        steps: 2,
        unresolvedOperations: 1,
        toolActivity: null,
        checks: [],
      };
    },
    async queue(_session, _snapshot, offset) {
      return { items: [], offset, previousOffset: null, nextOffset: null };
    },
    async queuedText() {
      return "Fixture";
    },
    async editQueue(session, observed, change) {
      return {
        sessionId: session.id,
        requestId: change.requestId,
        sessionRevision: observed.sessionRevision + 1,
      };
    },
    async goal(session, observed) {
      return {
        sessionId: session.id,
        sessionRevision: observed.sessionRevision,
        stateRevision: 0,
        basis: null,
        goal: null,
      };
    },
    async startGoal(session, inputId) {
      return this.enqueue(session, inputId, "fixture goal");
    },
    async controlGoal(session, observed, change) {
      return {
        sessionId: session.id,
        requestId: change.requestId,
        sessionRevision: observed.sessionRevision + 1,
        stateRevision: observed.stateRevision + 1,
        turnId: null,
        journalPosition: null,
      };
    },
    async approvals() {
      return [];
    },
    async answerApproval(session, review) {
      return {
        sessionId: session.id,
        turnId: review.turnId,
        requestId: "native-review",
        sessionRevision: review.sessionRevision + 1,
        journalPosition: review.controlRevision + 1,
      };
    },
    async questions() {
      return [];
    },
    async answerQuestion(session, review) {
      return {
        sessionId: session.id,
        turnId: review.task.turnId,
        requestId: review.task.requestId,
        sessionRevision: review.task.expectedSessionRevision + 1,
        journalPosition: review.expectedHistoryPosition + 1,
      };
    },
    async transcript() {
      return [];
    },
    async transcriptPage() {
      return { view: 0, messages: [], older: null };
    },
    async transcriptOutline() {
      return { view: 0, entries: [], older: null };
    },
    async stop(session, observed, requestId) {
      return this.pause(session, observed, requestId);
    },
    async pause(session, observed, requestId) {
      return {
        sessionId: session.id,
        turnId: observed.current!.turnId,
        requestId,
        sessionRevision: observed.sessionRevision,
        journalPosition: observed.current!.journalPosition,
      };
    },
    async resume(_session, observed) {
      return observed.current!;
    },
    subscribe(session, listener) {
      const active = listeners.get(session.id) ?? new Set();
      listeners.set(session.id, active);
      active.add(listener);
      return () => {
        active.delete(listener);
      };
    },
  };
  scopes.set(first.sender, { workspaceId: WORKSPACE, chat });
  scopes.set(second.sender, { workspaceId: WORKSPACE, chat });
  return {
    first,
    second,
    chat,
    scopes,
    routes,
    listeners,
    advance: () => {
      position += 1;
    },
    ipc: new NativeChatIpc(
      ORIGIN,
      (sender, _workspace, profileId) =>
        (profileId && routes.get(profileId)) || scopes.get(sender) || null,
      undefined,
      confirmDeletion,
      selectArtifactDestination,
      profiles,
      undefined,
      false,
      undefined,
      undefined,
      hookReview,
      selections,
      browserTools,
      undefined,
      predictions,
      skillCatalog,
      resolveChatExtension
    ),
    emit: (sessionId: string, update: NativeChatStreamUpdate) => {
      for (const listener of listeners.get(sessionId) ?? []) listener(update);
    },
  };
}

describe("native chat IPC", () => {
  it("rechecks the trusted extension launch before attaching a newly created chat", async () => {
    const extensionId = "example-extension";
    let admitted: string | undefined = extensionId;
    const f = setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => admitted
    );
    const reply = Promise.withResolvers<NativeChatSession>();
    const create = vi
      .spyOn(f.chat, "create")
      .mockReturnValueOnce(reply.promise);
    const opening = f.ipc.create(f.first.event);
    expect(create).toHaveBeenCalledWith(extensionId);
    admitted = undefined;
    reply.resolve({ id: "new-chat" });
    await expect(opening).rejects.toThrow(
      "native_chat_extension_scope_changed"
    );
    await expect(f.ipc.create(f.second.event)).resolves.toBeDefined();
    expect(create).toHaveBeenLastCalledWith(undefined);
  });

  it("opens only the current top-level attachment owned by the requesting workspace frame", async () => {
    const { first, second, chat, ipc } = setup();
    const opened = await ipc.load(first.event, "saved-chat");
    const side = await ipc.openSideChat(first.event, opened.attachmentId);
    const file = windowAt(`${ORIGIN}/desktop/file?id=eac20941e6a410aa`);
    const open = vi.fn<
      (workspaceId: string, target: NativeChatWindowTarget) => boolean
    >(() => true);

    await expect(ipc.openWindow(first.event, open)).rejects.toThrow(
      "native_chat_window_request_invalid"
    );
    await expect(
      ipc.openWindow(first.event, open, opened.attachmentId, "other-workspace")
    ).rejects.toThrow("native_chat_window_request_invalid");
    await expect(
      ipc.openWindow(first.event, open, opened.sessionId)
    ).rejects.toThrow("native_chat_window_request_invalid");
    await expect(
      ipc.openWindow(second.event, open, opened.attachmentId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    await expect(
      ipc.openWindow(first.event, open, side.attachmentId)
    ).rejects.toThrow("native_chat_window_unavailable");
    await expect(
      ipc.openWindow(file.event, open, opened.attachmentId)
    ).rejects.toThrow("native_chat_window_unavailable");
    expect(open).not.toHaveBeenCalled();

    await expect(
      ipc.openWindow(first.event, open, opened.attachmentId)
    ).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      { session: { id: opened.sessionId } },
      expect.any(Function)
    );
    chat.ownsSession = () => false;
    await expect(
      ipc.openWindow(first.event, open, opened.attachmentId)
    ).rejects.toThrow("native_chat_session_deleted");
    expect(open).toHaveBeenCalledOnce();
  });

  it("delivers compaction updates to the attached frame within its byte budget", async () => {
    const { ipc, first, second, emit } = setup();
    const attached = await ipc.create(first.event);
    const peer = await ipc.create(second.event);
    const legacy = await ipc.load(second.event, attached.sessionId);
    const subscriptionId = randomUUID();
    ipc.subscribe(
      first.event,
      attached.attachmentId,
      subscriptionId,
      undefined,
      true
    );
    ipc.subscribe(
      second.event,
      peer.attachmentId,
      randomUUID(),
      undefined,
      true
    );
    ipc.subscribe(second.event, legacy.attachmentId, randomUUID());
    const update = {
      kind: "compaction",
      turnId: "turn",
      item: {
        id: "compact",
        status: "succeeded",
        automatic: true,
        summary: "x".repeat(32 * 1024),
      },
    } as const;
    for (let index = 0; index < 33; index++) emit(attached.sessionId, update);
    expect(first.frame.send).toHaveBeenNthCalledWith(
      1,
      IPC_CHANNELS.NATIVE_CHAT_UPDATE,
      { subscriptionId, attachmentId: attached.attachmentId, update }
    );
    expect(first.frame.send).toHaveBeenNthCalledWith(
      33,
      IPC_CHANNELS.NATIVE_CHAT_UPDATE,
      {
        subscriptionId,
        attachmentId: attached.attachmentId,
        update: { kind: "closed", reason: "delivery_limit" },
      }
    );
    expect(second.frame.send).not.toHaveBeenCalled();
  });

  it("scopes richer child reads to the exact parent attachment and rejects late navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const activity = vi.fn<NonNullable<typeof chat.subagentActivity>>(
      async (_parent, _after, check) => {
        check();
        return {
          children: [],
          nextAfterChildId: null,
          counts: { active: 0, done: 0, complete: true },
          events: [],
          eventsComplete: true,
          observedAtMs: 1,
        };
      }
    );
    const reply =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<typeof chat.subagentConversation>>>
      >();
    const conversation = vi.fn<NonNullable<typeof chat.subagentConversation>>(
      async (_attachment, _parent, _child, _before, check) => {
        check();
        return reply.promise;
      }
    );
    chat.subagentActivity = activity;
    chat.subagentConversation = conversation;
    await expect(
      ipc.subagentActivity(second.event, opened.attachmentId, undefined)
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.subagentConversation(
        second.event,
        opened.attachmentId,
        "child",
        undefined
      )
    ).rejects.toThrow("attachment_unavailable");
    expect(activity).not.toHaveBeenCalled();
    expect(conversation).not.toHaveBeenCalled();
    await ipc.subagentActivity(first.event, opened.attachmentId, "page-anchor");
    expect(activity).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      "page-anchor",
      expect.any(Function)
    );
    const pending = ipc.subagentConversation(
      first.event,
      opened.attachmentId,
      "child",
      "opaque-page"
    );
    expect(conversation).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      { id: opened.sessionId },
      "child",
      "opaque-page",
      expect.any(Function)
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve({
      childId: "child",
      name: "Child",
      kind: "named",
      view: 1,
      messages: [],
      turns: [],
      execution: null,
      older: null,
      live: { available: false, truncated: false },
      observedAtMs: 1,
    });
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("keeps old-host child reads unavailable and refuses non-string selectors", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    await expect(
      ipc.subagentActivity(first.event, opened.attachmentId, undefined)
    ).rejects.toThrow("activity_unavailable");
    await expect(
      ipc.subagentConversation(
        first.event,
        opened.attachmentId,
        "child",
        undefined
      )
    ).rejects.toThrow("activity_unavailable");
    const activity = vi.fn<NonNullable<typeof chat.subagentActivity>>();
    const conversation = vi.fn<NonNullable<typeof chat.subagentConversation>>();
    chat.subagentActivity = activity;
    chat.subagentConversation = conversation;
    await expect(
      ipc.subagentActivity(first.event, opened.attachmentId, {})
    ).rejects.toThrow("activity_unavailable");
    await expect(
      ipc.subagentConversation(first.event, opened.attachmentId, {}, undefined)
    ).rejects.toThrow("activity_unavailable");
    await expect(
      ipc.subagentConversation(first.event, opened.attachmentId, "child", {})
    ).rejects.toThrow("activity_unavailable");
    expect(activity).not.toHaveBeenCalled();
    expect(conversation).not.toHaveBeenCalled();
  });

  it("scopes queued display and preview reads to the exact frame and observed queue", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const other = await ipc.load(second.event, opened.sessionId);
    const basis = await ipc.observe(first.event, opened.attachmentId);
    const previewId = randomUUID();
    const message = {
      inputId: "queued",
      text: "Full\nmultiline text",
      attachments: [{ name: "image.webp", mimeType: "image/webp", previewId }],
    };
    const inspect = vi
      .fn<NonNullable<typeof chat.queuedMessage>>()
      .mockResolvedValue(message);
    const read = vi
      .fn<NonNullable<typeof chat.readQueuedAttachmentPreview>>()
      .mockResolvedValue(new ArrayBuffer(3));
    chat.queuedMessage = inspect;
    chat.readQueuedAttachmentPreview = read;
    await expect(
      ipc.queuedMessage(
        second.event,
        opened.attachmentId,
        basis.observationId,
        "queued"
      )
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.queuedMessage(
        second.event,
        other.attachmentId,
        basis.observationId,
        "queued"
      )
    ).rejects.toThrow("observation_unavailable");
    await expect(
      ipc.readQueuedAttachmentPreview(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued",
        "/private/image.webp"
      )
    ).rejects.toThrow("queued_message_unavailable");
    expect(read).not.toHaveBeenCalled();
    await expect(
      ipc.queuedMessage(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued"
      )
    ).resolves.toEqual(message);
    await expect(
      ipc.readQueuedAttachmentPreview(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued",
        previewId
      )
    ).resolves.toHaveProperty("byteLength", 3);
    expect(inspect).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      basis.snapshot,
      "queued"
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      basis.snapshot,
      "queued",
      previewId
    );
    vi.spyOn(chat, "observe").mockResolvedValueOnce({
      ...basis.snapshot,
      sessionRevision: basis.snapshot.sessionRevision + 1,
    });
    await ipc.observe(first.event, opened.attachmentId);
    await expect(
      ipc.queuedMessage(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued"
      )
    ).rejects.toThrow("queue_changed");
    await expect(
      ipc.readQueuedAttachmentPreview(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued",
        previewId
      )
    ).rejects.toThrow("queue_changed");
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps a fresh observation when queue action eligibility changes at the same revision", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    const initial = await ipc.observe(first.event, opened.attachmentId);
    const observe = vi.spyOn(chat, "observe");
    observe.mockResolvedValueOnce({
      ...initial.snapshot,
      queueActionRevision: "actions-available",
    });
    const available = await ipc.observe(first.event, opened.attachmentId);
    observe.mockResolvedValueOnce({
      ...initial.snapshot,
      queueActionRevision: "actions-refused",
    });
    const refused = await ipc.observe(first.event, opened.attachmentId);
    expect(available.snapshot.sessionRevision).toBe(
      refused.snapshot.sessionRevision
    );
    expect(available.observationId).not.toBe(refused.observationId);
  });

  it("normalizes optional reinsertion text for the authorized attachment", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const session = { id: opened.sessionId };
    const restore = { checkoutId: randomUUID(), requestId: randomUUID() };
    const replace = { ...restore, requestId: randomUUID(), text: "" };
    const reinsert = vi.fn<NonNullable<typeof chat.reinsertQueued>>(
      async (session, input) => ({
        outcome: "reinserted",
        receipt: {
          sessionId: session.id,
          requestId: input.requestId,
          sessionRevision: 2,
        },
      })
    );
    chat.reinsertQueued = reinsert;

    await expect(
      ipc.reinsertQueued(second.event, opened.attachmentId, restore)
    ).rejects.toThrow("attachment_unavailable");
    const submit = (value: unknown) =>
      ipc.reinsertQueued(
        first.event,
        opened.attachmentId,
        structuredClone(value)
      );
    await expect(submit({ ...restore, unexpected: undefined })).rejects.toThrow(
      "native_chat_queue_change_invalid"
    );
    await expect(submit({ ...restore, text: null })).rejects.toThrow(
      "native_chat_queue_change_invalid"
    );
    expect(reinsert).not.toHaveBeenCalled();

    await expect(submit(restore)).resolves.toHaveProperty(
      "outcome",
      "reinserted"
    );
    await expect(
      submit({ ...restore, text: undefined })
    ).resolves.toHaveProperty("outcome", "reinserted");
    await expect(submit(replace)).resolves.toHaveProperty(
      "outcome",
      "reinserted"
    );
    expect(reinsert.mock.calls).toStrictEqual([
      [session, restore],
      [session, restore],
      [session, replace],
    ]);
  });

  it("revokes batch admission when its attached frame navigates during preparation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const waiting = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const dispatch = vi.fn<() => void>();
    Object.defineProperty(chat, "acceptsAttachments", { value: true });
    const submit = vi.fn<NonNullable<typeof chat.submitAttachments>>(
      async (session, _input, requireCurrent) => {
        entered.resolve();
        await waiting.promise;
        requireCurrent?.();
        dispatch();
        return chat.enqueue(session, "batch", "Inspect these files.");
      }
    );
    chat.submitAttachments = submit;
    const input = {
      action: "enqueue",
      inputId: "batch",
      text: "Inspect these files.",
      operatingRegime: "act",
      attachments: [
        { kind: "file", name: "notes.txt", bytes: new ArrayBuffer(1) },
      ],
    };
    await expect(
      ipc.submitAttachments(second.event, opened.attachmentId, input)
    ).rejects.toThrow("attachment_unavailable");
    expect(submit).not.toHaveBeenCalled();
    expect(ipc.acceptsAttachments(first.event)).toBe(true);
    const pending = ipc.submitAttachments(
      first.event,
      opened.attachmentId,
      input
    );
    await entered.promise;
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    waiting.resolve();
    await expect(pending).rejects.toThrow("attachment_unavailable");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("passes an explicit empty attachment edit through the authorized checkout", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    const reinsert = vi.fn<NonNullable<typeof chat.reinsertQueued>>(
      async (session, input, requireCurrent) => {
        requireCurrent?.();
        return {
          outcome: "reinserted",
          receipt: {
            sessionId: session.id,
            requestId: input.requestId,
            sessionRevision: 2,
          },
        };
      }
    );
    chat.reinsertQueued = reinsert;
    const input = {
      checkoutId: randomUUID(),
      requestId: randomUUID(),
      attachments: [],
    };
    await expect(
      ipc.reinsertQueued(
        first.event,
        opened.attachmentId,
        structuredClone(input)
      )
    ).resolves.toHaveProperty("outcome", "reinserted");
    expect(reinsert).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      input,
      expect.any(Function)
    );
    await expect(
      ipc.reinsertQueued(first.event, opened.attachmentId, {
        ...input,
        attachments: null,
      })
    ).rejects.toThrow("queue_change_invalid");
  });

  it("reconciles queue actions on a fresh attachment and revokes checkout preview delivery on navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const basis = await ipc.observe(first.event, opened.attachmentId);
    const reattached = await ipc.load(second.event, opened.sessionId);
    const checkoutId = randomUUID();
    const inputId = "queued";
    const receipt = {
      sessionId: opened.sessionId,
      requestId: checkoutId,
      sessionRevision: 2,
      action: "checkout" as const,
      checkoutId,
      inputId,
    };
    const find = vi
      .fn<NonNullable<typeof chat.queueActionReceipt>>()
      .mockResolvedValue(receipt);
    const checkout = vi.fn<NonNullable<typeof chat.checkoutQueued>>();
    const read = vi.fn<NonNullable<typeof chat.readQueueCheckout>>();
    const preview = Promise.withResolvers<ArrayBuffer>();
    const readPreview = vi
      .fn<NonNullable<typeof chat.readQueueCheckoutPreview>>()
      .mockReturnValue(preview.promise);
    chat.checkoutQueued = checkout;
    chat.queueActionReceipt = find;
    chat.readQueueCheckout = read;
    chat.readQueueCheckoutPreview = readPreview;

    await expect(
      ipc.checkoutQueued(second.event, reattached.attachmentId, {
        observationId: basis.observationId,
        requestId: checkoutId,
        inputId,
      })
    ).rejects.toThrow("observation_unavailable");
    expect(checkout).not.toHaveBeenCalled();
    await expect(
      ipc.queueActionReceipt(second.event, opened.attachmentId, checkoutId)
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.queueActionReceipt(second.event, reattached.attachmentId, checkoutId)
    ).resolves.toEqual(receipt);
    expect(find).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      checkoutId
    );
    await expect(
      ipc.readQueueCheckout(
        first.event,
        reattached.attachmentId,
        checkoutId,
        inputId
      )
    ).rejects.toThrow("attachment_unavailable");
    expect(read).not.toHaveBeenCalled();

    await expect(
      ipc.readQueueCheckoutPreview(
        second.event,
        reattached.attachmentId,
        checkoutId,
        "/private/still.png"
      )
    ).rejects.toThrow("queue_checkout_unavailable");
    expect(readPreview).not.toHaveBeenCalled();
    const previewId = randomUUID();
    const pending = ipc.readQueueCheckoutPreview(
      second.event,
      reattached.attachmentId,
      checkoutId,
      previewId
    );
    expect(readPreview).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      checkoutId,
      previewId
    );
    second.contents.emit("did-start-navigation", { isMainFrame: true });
    preview.resolve(new ArrayBuffer(12));
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("rejects late queued preview delivery after navigation and supports absent optional readers", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    const basis = await ipc.observe(first.event, opened.attachmentId);
    const previewId = randomUUID();
    await expect(
      ipc.queuedMessage(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued"
      )
    ).rejects.toThrow("queued_message_unavailable");
    await expect(
      ipc.readQueuedAttachmentPreview(
        first.event,
        opened.attachmentId,
        basis.observationId,
        "queued",
        previewId
      )
    ).rejects.toThrow("queued_message_unavailable");
    const reply = Promise.withResolvers<ArrayBuffer>();
    const read = vi
      .fn<NonNullable<typeof chat.readQueuedAttachmentPreview>>()
      .mockReturnValue(reply.promise);
    chat.readQueuedAttachmentPreview = read;
    const pending = ipc.readQueuedAttachmentPreview(
      first.event,
      opened.attachmentId,
      basis.observationId,
      "queued",
      previewId
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve(new ArrayBuffer(3));
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("reads prompt previews only for the owning attachment and drops them after navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const reply =
      Promise.withResolvers<
        Awaited<ReturnType<typeof chat.transcriptOutline>>
      >();
    const read = vi
      .spyOn(chat, "transcriptOutline")
      .mockReturnValueOnce(reply.promise);
    await expect(
      ipc.transcriptOutline(second.event, opened.attachmentId)
    ).rejects.toThrow("attachment_unavailable");
    expect(read).not.toHaveBeenCalled();
    const pending = ipc.transcriptOutline(
      first.event,
      opened.attachmentId,
      '{"prior":1}'
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      '{"prior":1}'
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve({ view: 1, older: null, entries: [] });
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("reads a captured tool image only through its owning frame and rechecks navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    const bytes = new ArrayBuffer(67);
    const read = vi
      .fn<NonNullable<typeof chat.readToolImage>>()
      .mockResolvedValue(bytes);
    chat.readToolImage = read;
    await expect(
      ipc.readToolImage(second.event, opened.attachmentId, previewId)
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, {
        path: "/source.png",
      })
    ).rejects.toThrow("tool_image_unavailable");
    expect(read).not.toHaveBeenCalled();
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).resolves.toBe(bytes);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      previewId
    );
    const reply = Promise.withResolvers<ArrayBuffer>();
    read.mockReturnValueOnce(reply.promise);
    const pending = ipc.readToolImage(
      first.event,
      opened.attachmentId,
      previewId
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve(bytes);
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("bounds tool-image reads and rejects unavailable, malformed or oversized readbacks", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("tool_image_unavailable");
    const reply = Promise.withResolvers<ArrayBuffer>();
    const read = vi
      .fn<NonNullable<typeof chat.readToolImage>>()
      .mockReturnValue(reply.promise);
    chat.readToolImage = read;
    const reads = Array.from({ length: 8 }, () =>
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    );
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("tool_image_busy");
    reply.resolve(new ArrayBuffer(67));
    await Promise.all(reads);
    read.mockResolvedValueOnce(new ArrayBuffer(384 * 1024 + 1));
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("tool_image_unavailable");
    read.mockResolvedValueOnce(new ArrayBuffer(1));
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("tool_image_unavailable");
    await ipc.detach(first.event, opened.attachmentId);
    await expect(
      ipc.readToolImage(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("attachment_unavailable");
  });

  it("reads a retained generated image only through the current owning frame and token", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    const receipt = {
      id: randomUUID(),
      mimeType: "image/png",
      bytes: 67,
    } as const;
    const result = {
      bytes: new ArrayBuffer(receipt.bytes),
      mimeType: receipt.mimeType,
    };
    const media = {
      readGeneratedImage: vi.fn<DesktopMediaHost["readGeneratedImage"]>(
        async () => result
      ),
    };
    const require = vi.fn<NonNullable<typeof chat.requireGeneratedImage>>(
      (session, token) => {
        if (session.id !== opened.sessionId || token !== previewId)
          throw new Error("native_chat_generated_image_unavailable");
        return receipt;
      }
    );
    chat.requireGeneratedImage = require;
    await expect(
      ipc.readGeneratedImage(
        second.event,
        opened.attachmentId,
        previewId,
        media
      )
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.readGeneratedImage(
        first.event,
        opened.attachmentId,
        receipt.id,
        media
      )
    ).rejects.toThrow("generated_image_unavailable");
    expect(media.readGeneratedImage).not.toHaveBeenCalled();

    await expect(
      ipc.readGeneratedImage(first.event, opened.attachmentId, previewId, media)
    ).resolves.toBe(result);
    expect(require).toHaveBeenLastCalledWith(
      { id: opened.sessionId },
      previewId
    );
    expect(media.readGeneratedImage).toHaveBeenCalledExactlyOnceWith(receipt);

    const sha256 = "a".repeat(64);
    const owned = { ...receipt, sha256 };
    const chatOutputs = {
      read: vi.fn<
        NonNullable<Parameters<typeof ipc.readGeneratedImage>[4]>["read"]
      >(async () => ({
        bytes: Buffer.alloc(receipt.bytes),
        path: "/private/image.png",
        fileName: "image.png",
      })),
    };
    require.mockReturnValue(owned);
    await expect(
      ipc.readGeneratedImage(
        first.event,
        opened.attachmentId,
        previewId,
        media,
        chatOutputs
      )
    ).resolves.toEqual(result);
    expect(chatOutputs.read).toHaveBeenCalledExactlyOnceWith(opened.sessionId, {
      id: receipt.id,
      mediaType: receipt.mimeType,
      bytes: receipt.bytes,
      sha256,
    });
    expect(media.readGeneratedImage).toHaveBeenCalledTimes(1);
    require.mockReturnValue(receipt);

    const reply = Promise.withResolvers<typeof result>();
    media.readGeneratedImage.mockReturnValueOnce(reply.promise);
    const pending = ipc.readGeneratedImage(
      first.event,
      opened.attachmentId,
      previewId,
      media
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve(result);
    await expect(pending).rejects.toThrow("attachment_unavailable");
  });

  it("collects a saved call from its attached chat and cancels collection on navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const id = "1".repeat(32);
    const done = Promise.withResolvers<void>();
    const result = { id, kind: "call", status: "recoverable" } as const;
    let signal: AbortSignal | undefined;
    chat.collectFxResult = async (session, turn, call, op, abort) => {
      expect([session.id, turn, call, op]).toEqual([
        opened.sessionId,
        "turn",
        "command",
        id,
      ]);
      signal = abort;
      await done.promise;
      return result;
    };
    await expect(
      ipc.collectFxResult(
        second.event,
        opened.attachmentId,
        "turn",
        "command",
        id
      )
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.collectFxResult(
        first.event,
        opened.attachmentId,
        "turn",
        "command",
        "../x"
      )
    ).rejects.toThrow("collection_unavailable");
    const collect = () =>
      ipc.collectFxResult(
        first.event,
        opened.attachmentId,
        "turn",
        "command",
        id
      );
    const firstRead = collect();
    await expect(collect()).rejects.toThrow("collection_unavailable");
    expect(signal!.aborted).toBe(false);
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    expect(signal!.aborted).toBe(true);
    done.resolve();
    await expect(firstRead).rejects.toThrow("attachment_unavailable");
  });

  it("opens only a workflow of the attached chat and revokes its viewer when replaced", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const operation = "1".repeat(32);
    const url = "http://127.0.0.1:8787/r/" + "a".repeat(64) + "/";
    const signals: AbortSignal[] = [];
    chat.openFxWorkflow = async (session, turn, call, id, signal) => {
      expect([session.id, turn, call, id]).toEqual([
        opened.sessionId,
        "turn",
        "command",
        operation,
      ]);
      signals.push(signal);
      return { url, close: async () => {} };
    };
    const open = vi
      .fn<FxResultActions["openWorkflow"]>()
      .mockResolvedValue(undefined);
    const actions = {
      openWorkflow: open,
      showFile: vi.fn<FxResultActions["showFile"]>(),
    };
    await expect(
      ipc.openFxResult(
        second.event,
        opened.attachmentId,
        "turn",
        "command",
        operation,
        actions
      )
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.openFxResult(
        first.event,
        opened.attachmentId,
        "turn",
        "command",
        url,
        actions
      )
    ).rejects.toThrow("viewer_unavailable");
    expect(open).not.toHaveBeenCalled();
    await ipc.openFxResult(
      first.event,
      opened.attachmentId,
      "turn",
      "command",
      operation,
      actions
    );
    await ipc.openFxResult(
      first.event,
      opened.attachmentId,
      "turn",
      "command",
      operation,
      actions
    );
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(open.mock.calls).toEqual([[url], [url]]);
  });

  it.skipIf(process.platform === "win32")(
    "reveals only the attached command’s verified output in the file manager",
    async () => {
      const { ipc, first, second, chat } = setup();
      const opened = await ipc.create(first.event);
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), "grida-verified-output-")
      );
      const operation = "2".repeat(32);
      const outputs = new NativeChatOutputs(path.join(root, "outputs"));
      const actions = {
        outputs,
        showFile: vi.fn<FxResultActions["showFile"]>(),
        openWorkflow: vi.fn<FxResultActions["openWorkflow"]>(),
      };
      try {
        const saved = await outputs.publish(
          await outputs.prepare(opened.sessionId),
          operation,
          "application/octet-stream",
          Buffer.from("abc")
        );
        chat.fxActivity = (session, turn, call) =>
          session.id === opened.sessionId && turn === "turn" && call === "call"
            ? [
                {
                  id: operation,
                  kind: "call",
                  status: "ok",
                  outputs: [{ ...saved, name: "report" }],
                },
              ]
            : [];
        const show = (
          event = first.event,
          turn = "turn",
          call = "call",
          id = operation,
          name: unknown = "report"
        ) =>
          ipc.openFxResult(
            event,
            opened.attachmentId,
            turn,
            call,
            id,
            actions,
            name
          );
        await expect(show(second.event)).rejects.toThrow(
          "attachment_unavailable"
        );
        await expect(show(first.event, "other")).rejects.toThrow(
          "output_unavailable"
        );
        await expect(show(first.event, "turn", "elsewhere")).rejects.toThrow(
          "output_unavailable"
        );
        await expect(
          show(first.event, "turn", "call", "3".repeat(32))
        ).rejects.toThrow("output_unavailable");
        await expect(
          show(first.event, "turn", "call", operation, saved.path)
        ).rejects.toThrow("output_unavailable");
        expect(actions.showFile).not.toHaveBeenCalled();
        await show();
        expect(actions.showFile).toHaveBeenCalledExactlyOnceWith(saved.path);
        fs.writeFileSync(saved.path, "xyz");
        await expect(show()).rejects.toThrow("output_unavailable");
        expect(actions.showFile).toHaveBeenCalledTimes(1);
        expect(actions.openWorkflow).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("reads generated video only from the attached chat through an opaque preview", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    const bytes = Buffer.from("000000186674797069736f6d", "hex");
    const video = {
      id: randomUUID(),
      mimeType: "video/mp4",
      bytes: bytes.length,
      sha256: "a".repeat(64),
    } as const;
    chat.requireGeneratedVideo = (session, token) => {
      if (session.id !== opened.sessionId || token !== previewId)
        throw new Error("native_chat_generated_video_unavailable");
      return video;
    };
    const chatOutputs = {
      read: vi.fn<
        NonNullable<Parameters<typeof ipc.readGeneratedVideo>[3]>["read"]
      >(async () => ({
        bytes,
        path: "/private/video.mp4",
        fileName: "video.mp4",
      })),
    };
    await expect(
      ipc.readGeneratedVideo(
        second.event,
        opened.attachmentId,
        previewId,
        chatOutputs
      )
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.readGeneratedVideo(
        first.event,
        opened.attachmentId,
        video.id,
        chatOutputs
      )
    ).rejects.toThrow("generated_video_unavailable");
    expect(chatOutputs.read).not.toHaveBeenCalled();
    await expect(
      ipc.readGeneratedVideo(
        first.event,
        opened.attachmentId,
        previewId,
        chatOutputs
      )
    ).resolves.toEqual({
      bytes: Uint8Array.from(bytes).buffer,
      mimeType: video.mimeType,
    });
    expect(chatOutputs.read).toHaveBeenCalledExactlyOnceWith(opened.sessionId, {
      id: video.id,
      mediaType: video.mimeType,
      bytes: video.bytes,
      sha256: video.sha256,
    });
  });

  it("reads an input preview only through its attached frame and rechecks navigation", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    const bytes = new ArrayBuffer(67);
    const read = vi
      .fn<NonNullable<typeof chat.readAttachmentPreview>>()
      .mockResolvedValue(bytes);
    chat.readAttachmentPreview = read;
    await expect(
      ipc.readAttachmentPreview(second.event, opened.attachmentId, previewId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, {
        path: "/private/file.png",
      })
    ).rejects.toThrow("input_image_unavailable");
    expect(read).not.toHaveBeenCalled();
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    ).resolves.toBe(bytes);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      previewId
    );
    const reply = Promise.withResolvers<ArrayBuffer>();
    read.mockReturnValueOnce(reply.promise);
    const pending = ipc.readAttachmentPreview(
      first.event,
      opened.attachmentId,
      previewId
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve(bytes);
    await expect(pending).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("bounds concurrent preview reads per frame and supports old workers without the reader", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    const previewId = randomUUID();
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("input_image_unavailable");
    const reply = Promise.withResolvers<ArrayBuffer>();
    const read = vi
      .fn<NonNullable<typeof chat.readAttachmentPreview>>()
      .mockReturnValue(reply.promise);
    chat.readAttachmentPreview = read;
    const reads = Array.from({ length: 8 }, () =>
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    );
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("input_image_busy");
    expect(read).toHaveBeenCalledTimes(8);
    reply.resolve(new ArrayBuffer(67));
    await Promise.all(reads);
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    ).resolves.toHaveProperty("byteLength", 67);
    await ipc.detach(first.event, opened.attachmentId);
    await expect(
      ipc.readAttachmentPreview(first.event, opened.attachmentId, previewId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("isolates sibling deck attachments and revokes a replaced or forgotten nested deck", async () => {
    const { chat, emit, listeners } = setup();
    const workspaceId = "eac20941e6a410aa";
    const route = `${ORIGIN}/desktop/file?id=${workspaceId}`;
    const first = windowAt(`${route}&path=decks%2FA.canvas`);
    const peer = windowAt(first.frame.url);
    const sibling = windowAt(`${route}&path=decks%2FB.canvas`);
    const malformed = windowAt(`${first.frame.url}&docId=file`);
    const identity = { device: "1", inode: "2", birthTimeNs: "3" };
    let deckA: NativeNestedDeckGrant = {
      workspaceId: "a",
      parentWorkspaceId: workspaceId,
      parentIdentity: identity,
      identity,
      root: "/fixture/decks/A.canvas",
      protected: [],
      launchProtected: [],
    };
    const deckB = {
      ...deckA,
      workspaceId: "b",
      root: "/fixture/decks/B.canvas",
    };
    const active = new Map<string, NativeNestedDeckGrant>();
    const grant = vi.fn<
      (id: string, relative: string) => Promise<NativeNestedDeckGrant>
    >(async (_, relative) => (relative === "decks/A.canvas" ? deckA : deckB));
    const ensure = vi.fn<
      (
        deck: NativeNestedDeckGrant,
        requireCurrent: () => Promise<void>
      ) => Promise<void>
    >(async (deck, check) => {
      await check();
      active.set(deck.workspaceId, deck);
    });
    const close = vi.fn<(key: string) => Promise<void>>(async (key) => {
      active.delete(key);
    });
    const workspace = vi.fn<(id: string) => Promise<void>>(async () => {});
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      { admits: () => true, ensure: workspace },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      {
        grant,
        ensure,
        close,
        current: (_parent, key) => {
          const current = active.get(key);
          return current
            ? { workspaceId: key, directoryIdentity: current.identity, chat }
            : null;
        },
      }
    );
    const at = <T>(window: typeof first, invoke: () => T) =>
      ipc.deckRequest(window.event, invoke);
    await expect(
      at(malformed, () => ipc.status(malformed.event, true))
    ).rejects.toThrow("native_chat_scope_changed");
    expect(grant).not.toHaveBeenCalled();
    for (const frame of [first, peer, sibling])
      await expect(
        at(frame, () => ipc.status(frame.event, true))
      ).resolves.toBe("native-ready");
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(workspace).not.toHaveBeenCalled();
    const a = await at(first, () => ipc.create(first.event));
    const peerChat = await at(peer, () => ipc.create(peer.event));
    const b = await at(sibling, () => ipc.create(sibling.event));
    await expect(
      at(sibling, () => ipc.transcript(sibling.event, a.attachmentId))
    ).rejects.toThrow("native_chat_attachment_unavailable");
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    expect(close).not.toHaveBeenCalled();
    await at(peer, () =>
      ipc.subscribe(peer.event, peerChat.attachmentId, randomUUID())
    );
    await at(sibling, () =>
      ipc.subscribe(sibling.event, b.attachmentId, randomUUID())
    );

    const held = Promise.withResolvers<NativeNestedDeckGrant>();
    grant.mockReturnValueOnce(held.promise);
    emit(peerChat.sessionId, UPDATE);
    deckA = {
      ...deckA,
      workspaceId: "replacement",
      identity: { ...identity, inode: "9" },
    };
    held.resolve(deckA);
    await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith("a"));
    expect(peer.frame.send).not.toHaveBeenCalled();
    expect(listeners.get(peerChat.sessionId)?.size).toBe(0);
    emit(b.sessionId, UPDATE);
    await vi.waitFor(() => expect(sibling.frame.send).toHaveBeenCalledTimes(1));

    ipc.revokeWorkspace(workspaceId);
    expect(close).toHaveBeenLastCalledWith("b");
    expect(listeners.get(b.sessionId)?.size).toBe(0);
  });

  it("withdraws selected-file chat delivery on physical replacement or navigation", async () => {
    const { chat, emit, listeners } = setup();
    const docId = randomUUID();
    const key = randomUUID();
    const url = `${ORIGIN}/desktop/file?docId=${docId}`;
    const first = windowAt(url);
    const copied = windowAt(url);
    const malformed = windowAt(`${url}&path=nested.svg`);
    let selected = first.sender;
    let active = false;
    let physical: string = key;
    const identity = vi.fn<
      (sender: WebContents, id: string) => Promise<string>
    >(async (sender, id) => {
      if (sender !== selected || id !== docId) throw new Error("unselected");
      return physical;
    });
    const ensure = vi.fn<
      (key: string, requireCurrent: () => void) => Promise<void>
    >(async () => {
      active = true;
    });
    const close = vi.fn<(key: string) => Promise<void>>(async () => {
      active = false;
    });
    const workspace = vi.fn<(id: string) => Promise<void>>(async () => {});
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      { admits: () => true, ensure: workspace },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      {
        identity,
        ensure,
        close,
        current: (id) => (active ? { workspaceId: id, chat } : null),
      }
    );
    const request = <T>(invoke: () => T) =>
      ipc.documentRequest(first.event, invoke);
    await expect(
      ipc.documentRequest(copied.event, () => ipc.status(copied.event, true))
    ).rejects.toThrow("native_chat_scope_changed");
    await expect(
      ipc.documentRequest(malformed.event, () =>
        ipc.status(malformed.event, true)
      )
    ).rejects.toThrow("native_chat_scope_changed");
    expect(identity).toHaveBeenCalledTimes(1);
    expect(ensure).not.toHaveBeenCalled();
    await expect(request(() => ipc.status(first.event, true))).resolves.toBe(
      "native-ready"
    );
    expect(ensure).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function));
    expect(workspace).not.toHaveBeenCalled();
    const { attachmentId, sessionId } = await request(() =>
      ipc.create(first.event)
    );
    const subscription = randomUUID();
    await request(() => ipc.subscribe(first.event, attachmentId, subscription));

    identity.mockRejectedValueOnce(new NativeDocumentIdentityBusy());
    await expect(
      request(() => ipc.transcript(first.event, attachmentId))
    ).rejects.toThrow("still in progress");
    expect(close).not.toHaveBeenCalled();
    emit(sessionId, UPDATE);
    await vi.waitFor(() => expect(first.frame.send).toHaveBeenCalledTimes(1));

    const update = Promise.withResolvers<string>();
    identity.mockReturnValueOnce(update.promise);
    emit(sessionId, UPDATE);
    physical = randomUUID();
    update.resolve(physical);
    await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(key));
    expect(first.frame.send).toHaveBeenCalledTimes(1);
    expect(listeners.get(sessionId)?.size).toBe(0);
    await expect(ipc.transcript(first.event, attachmentId)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );

    selected = copied.sender;
    const reopen = <T>(invoke: () => T) =>
      ipc.documentRequest(copied.event, invoke);
    await expect(reopen(() => ipc.status(copied.event, true))).resolves.toBe(
      "native-ready"
    );
    const fresh = await reopen(() => ipc.create(copied.event));
    await reopen(() =>
      ipc.subscribe(copied.event, fresh.attachmentId, randomUUID())
    );
    const held = Promise.withResolvers<string>();
    identity.mockReturnValueOnce(held.promise);
    emit(fresh.sessionId, UPDATE);
    copied.contents.emit("did-start-navigation", { isMainFrame: true });
    held.resolve(physical);
    expect(close).toHaveBeenLastCalledWith(physical);
    expect(copied.frame.send).not.toHaveBeenCalled();
    expect(listeners.get(fresh.sessionId)?.size).toBe(0);
  });

  it("keeps root deck attachments on the same registered root and exact frame", async () => {
    const { chat, emit, listeners } = setup();
    const workspaceId = "eac20941e6a410aa";
    const deck = `${ORIGIN}/desktop/file?id=${workspaceId}`;
    const first = windowAt(deck);
    const second = windowAt(`${deck}&path=nested.canvas&path=other.canvas`);
    const identity = { device: "1", inode: "2", birthTimeNs: "3" };
    let grant = {
      workspaceId,
      root: "/fixture/deck",
      identity,
      protected: [],
    };
    const resolve = vi.fn<(id: string) => Promise<typeof grant>>(
      async () => grant
    );
    let started = false;
    const ensure = vi.fn<(id: string) => Promise<void>>(async () => {
      started = true;
    });
    const ipc = new NativeChatIpc(
      ORIGIN,
      () =>
        started ? { workspaceId, directoryIdentity: identity, chat } : null,
      { admits: () => true, ensure },
      undefined,
      undefined,
      undefined,
      resolve
    );
    const inDeck = <T>(invoke: () => T) => ipc.deckRequest(first.event, invoke);
    await expect(
      ipc.deckRequest(second.event, () => ipc.status(second.event, true))
    ).rejects.toThrow("native_chat_scope_changed");
    expect(resolve).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    await expect(ipc.status(first.event, true)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    await expect(inDeck(() => ipc.status(first.event))).resolves.toBe(
      "native-starting"
    );
    await expect(inDeck(() => ipc.status(first.event, true))).resolves.toBe(
      "native-ready"
    );
    expect(ensure).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      expect.any(Function)
    );
    const opened = await inDeck(() => ipc.create(first.event));
    const subscription = randomUUID();
    await inDeck(() =>
      ipc.subscribe(first.event, opened.attachmentId, subscription)
    );
    emit(opened.sessionId, UPDATE);
    expect(first.frame.send).toHaveBeenCalledTimes(1);

    const done =
      Promise.withResolvers<Awaited<ReturnType<typeof chat.transcript>>>();
    vi.spyOn(chat, "transcript").mockReturnValueOnce(done.promise);
    const reading = inDeck(() =>
      ipc.transcript(first.event, opened.attachmentId)
    );
    await vi.waitFor(() => expect(chat.transcript).toHaveBeenCalledTimes(1));
    grant = { ...grant, identity: { ...identity, inode: "4" } };
    done.resolve([]);
    await expect(reading).rejects.toThrow("native_chat_scope_changed");
    expect(listeners.get(opened.sessionId)?.size).toBe(0);
    await expect(inDeck(() => ipc.create(first.event))).rejects.toThrow(
      "native_chat_unavailable"
    );

    grant = { ...grant, identity };
    ipc.revokeWorkspace(workspaceId);
    const newer = await inDeck(() => ipc.create(first.event));
    first.frame.url = `${ORIGIN}/desktop/workspace?id=${workspaceId}`;
    await expect(
      ipc.transcript(first.event, newer.attachmentId)
    ).rejects.toThrow("native_chat_scope_changed");
    await expect(ipc.create(first.event)).resolves.toMatchObject({
      sessionId: expect.any(String),
    });
  });

  it("reports chat unavailable for an exact root deck route when the host cannot start workspace chat", async () => {
    const host = new NativeChatIpc(ORIGIN, () => null);
    const first = windowAt(`${ORIGIN}/desktop/file?id=eac20941e6a410aa`);
    await expect(
      host.deckRequest(first.event, () => host.status(first.event, true))
    ).resolves.toBe("native-unavailable");
  });

  it("keeps chat unavailable in managed media-only workbenches and decks", async () => {
    const resolve = vi.fn<() => null>(() => null);
    const ipc = new NativeChatIpc(
      ORIGIN,
      resolve,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    );
    const workbench = windowAt();
    const deck = windowAt(`${ORIGIN}/desktop/file?id=eac20941e6a410aa`);
    await expect(ipc.status(workbench.event)).resolves.toBe(
      "native-unavailable"
    );
    await expect(
      ipc.deckRequest(deck.event, () => ipc.status(deck.event, true))
    ).resolves.toBe("native-unavailable");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("withdraws matching workbench attachments and pending startup on Forget", async () => {
    const { chat, emit, first, listeners } = setup();
    const other = windowAt(`${ORIGIN}/desktop/workspace?id=other`);
    const waiting = windowAt();
    const started = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let visible = true;
    let waitingReady = false;
    const ipc = new NativeChatIpc(
      ORIGIN,
      (sender, workspaceId) =>
        workspaceId === "other" ||
        (visible && (sender !== waiting.sender || waitingReady))
          ? { workspaceId, chat }
          : null,
      {
        admits: () => true,
        ensure: async () => {
          started.resolve();
          await complete.promise;
        },
      }
    );
    const attachment = await ipc.create(first.event);
    const retained = await ipc.create(other.event);
    await ipc.subscribe(first.event, attachment.attachmentId, randomUUID());
    const pending = ipc
      .status(waiting.event, true)
      .catch((error: unknown) => error);
    await started.promise;

    visible = false;
    ipc.revokeWorkspace(WORKSPACE);
    await expect(
      ipc.submit(first.event, attachment.attachmentId, "stale", "Stale work")
    ).rejects.toThrow("native_chat_attachment_unavailable");
    emit(attachment.sessionId, UPDATE);
    expect(first.frame.send).not.toHaveBeenCalled();
    expect(listeners.get(attachment.sessionId)?.size).toBe(0);
    await expect(
      ipc.submit(other.event, retained.attachmentId, "other-input", "Continue")
    ).resolves.toMatchObject({ sessionId: retained.sessionId });

    // The registered ID can be used again, but it cannot revive the older frame observation.
    visible = true;
    waitingReady = true;
    complete.resolve();
    expect(await pending).toMatchObject({
      message: "native_chat_scope_changed",
    });
    await expect(ipc.create(waiting.event)).resolves.toMatchObject({
      sessionId: expect.any(String),
    });
  });

  it("switches only the admitted frame between exact chat owners", async () => {
    const { first, second, chat } = setup();
    const id = "a".repeat(64);
    const alternate = {
      ...chat,
      async create() {
        return { id: "alternate" };
      },
    };
    const pending = Promise.withResolvers<void>();
    let delay = false;
    let connected = true;
    const ipc = new NativeChatIpc(
      ORIGIN,
      (_sender, workspaceId, profile) =>
        connected
          ? { workspaceId, chat: profile === id ? alternate : chat }
          : null,
      undefined,
      undefined,
      undefined,
      {
        list: async () => ({ choices: [], saved: [] }),
        select: async (_workspace, _selection, requireCurrent) => {
          if (delay) await pending.promise;
          requireCurrent();
        },
      }
    );
    const old = await ipc.create(first.event);
    const other = await ipc.create(second.event);
    await ipc.selectProfile(first.event, { kind: "new", id });
    await expect(ipc.profiles(first.event)).resolves.toMatchObject({
      active: id,
    });
    await expect(ipc.profiles(second.event)).resolves.toMatchObject({
      active: null,
    });
    await expect(ipc.create(first.event)).resolves.toMatchObject({
      sessionId: "alternate",
    });
    await expect(ipc.observe(first.event, old.attachmentId)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );
    await expect(
      ipc.observe(second.event, other.attachmentId)
    ).resolves.toMatchObject({
      snapshot: { sessionId: other.sessionId },
    });
    // The frame still remembers its route after the workspace worker exits.
    connected = false;
    expect((await ipc.profiles(first.event))?.active).toBeNull();
    connected = true;
    await expect(
      ipc.selectProfile(first.event, {
        kind: "saved",
        id,
        endpoint: "untrusted",
      })
    ).rejects.toThrow("native_chat_profile_selection_invalid");
    delay = true;
    const stale = ipc.selectProfile(first.event, { kind: "default" });
    first.frame.url = `${ORIGIN}/desktop/settings`;
    pending.resolve();
    await expect(stale).rejects.toThrow("native_chat_scope_changed");
  });

  it("reviews an exact child count and reuses its basis only for an unverified delete", async () => {
    const confirm = vi.fn<
      (
        sender: WebContents,
        title: string | null,
        count?: number
      ) => Promise<boolean>
    >(async () => true);
    const { first, chat, ipc } = setup(confirm);
    const observe = chat.observe.bind(chat);
    let sessionRevision = 1;
    chat.observe = async (session) => ({
      ...(await observe(session)),
      current: null,
      sessionRevision,
    });
    Object.defineProperty(chat, "acceptsSavedChatDeletion", { value: true });
    const prior = {
      ownedChildren: 1,
      ownedChildrenBasis: "1".repeat(64),
    };
    const replacement = {
      ownedChildren: 2,
      ownedChildrenBasis: "2".repeat(64),
    };
    const delayed = Promise.withResolvers<NativeSavedChatDeletionPreview>();
    const preview =
      vi.fn<
        (
          session: NativeChatSession
        ) => Promise<NativeSavedChatDeletionPreview | undefined>
      >();
    preview
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(prior)
      .mockResolvedValueOnce(replacement);
    chat.previewSavedChatDeletion = preview;
    const remove =
      vi.fn<
        (
          session: NativeChatSession,
          snapshot: NativeChatSnapshot,
          catalogRevision: number,
          requestId: string,
          expectedOwnedChildren?: string
        ) => Promise<void>
      >();
    remove
      .mockRejectedValueOnce(new Error("session_deletion_dependencies_changed"))
      .mockRejectedValueOnce(new Error("native_chat_deletion_unverified"))
      .mockResolvedValueOnce(undefined);
    chat.deleteSavedChat = remove;
    const opened = await ipc.create(first.event);
    const read = () => ipc.observe(first.event, opened.attachmentId);
    const removeAt = (id: string) =>
      ipc.deleteSavedChat(first.event, opened.attachmentId, id, 0);
    const initial = await read();
    const stale = removeAt(initial.observationId).catch(
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    sessionRevision++;
    const current = await read();
    delayed.resolve(prior);
    expect(await stale).toEqual(
      expect.objectContaining({ message: "stale_session_revision" })
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    await expect(removeAt(current.observationId)).rejects.toThrow(
      "session_deletion_dependencies_changed"
    );
    await expect(removeAt(current.observationId)).rejects.toThrow(
      "native_chat_deletion_unverified"
    );
    await expect(removeAt((await read()).observationId)).resolves.toBe(true);
    expect(preview).toHaveBeenCalledTimes(3);
    expect(confirm.mock.calls).toEqual([
      [first.sender, null, 1],
      [first.sender, null, 2],
    ]);
    expect(remove.mock.calls[0]?.[4]).toBe(prior.ownedChildrenBasis);
    expect(remove.mock.calls[1]?.[4]).toBe(replacement.ownedChildrenBasis);
    expect(remove.mock.calls[0]?.[3]).not.toBe(remove.mock.calls[1]?.[3]);
    expect(remove.mock.calls[2]).toEqual(remove.mock.calls[1]);
  });

  it("keeps a confirmed request through reply loss and retires only exact owner attachments", async () => {
    const confirm = vi.fn<
      (sender: WebContents, title: string | null) => Promise<boolean>
    >(async () => true);
    const { first, second, chat, ipc, listeners, emit } = setup(confirm);
    const observe = chat.observe.bind(chat);
    chat.observe = async (session) => ({
      ...(await observe(session)),
      current: null,
    });
    Object.defineProperty(chat, "acceptsSavedChatDeletion", { value: true });
    const remove =
      vi.fn<
        (
          session: NativeChatSession,
          snapshot: NativeChatSnapshot,
          catalogRevision: number,
          requestId: string
        ) => Promise<void>
      >();
    remove
      .mockRejectedValueOnce(new Error("native_chat_deletion_unverified"))
      .mockResolvedValueOnce(undefined);
    chat.deleteSavedChat = remove;
    const target = await ipc.create(first.event);
    const peer = await ipc.load(second.event, target.sessionId);
    const unrelated = await ipc.create(second.event);
    const source = await ipc.observe(first.event, target.attachmentId);
    const targetSubscription = randomUUID();
    const peerSubscription = randomUUID();
    ipc.subscribe(first.event, target.attachmentId, targetSubscription);
    ipc.subscribe(second.event, peer.attachmentId, peerSubscription);

    await expect(
      ipc.deleteSavedChat(
        second.event,
        target.attachmentId,
        source.observationId,
        0
      )
    ).rejects.toThrow("native_chat_attachment_unavailable");
    await expect(
      ipc.deleteSavedChat(
        first.event,
        target.attachmentId,
        source.observationId,
        1
      )
    ).rejects.toThrow("session_catalog_revision_changed");
    expect(confirm).not.toHaveBeenCalled();
    await expect(
      ipc.deleteSavedChat(
        first.event,
        target.attachmentId,
        source.observationId,
        0
      )
    ).rejects.toThrow("native_chat_deletion_unverified");
    expect(listeners.get(target.sessionId)?.size).toBe(2);
    expect(first.frame.send).not.toHaveBeenCalled();
    const next = await ipc.observe(first.event, target.attachmentId);
    await expect(
      ipc.deleteSavedChat(
        first.event,
        target.attachmentId,
        next.observationId,
        0
      )
    ).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(first.sender, null);
    expect(remove.mock.calls[1]).toEqual(remove.mock.calls[0]);
    for (const [window, attachment, subscriptionId] of [
      [first, target, targetSubscription],
      [second, peer, peerSubscription],
    ] as const) {
      expect(window.frame.send).toHaveBeenCalledExactlyOnceWith(
        IPC_CHANNELS.NATIVE_CHAT_UPDATE,
        {
          subscriptionId,
          attachmentId: attachment.attachmentId,
          update: { kind: "closed", reason: "session_deleted" },
        }
      );
      await expect(
        ipc.observe(window.event, attachment.attachmentId)
      ).rejects.toThrow("native_chat_session_deleted");
    }
    emit(target.sessionId, UPDATE);
    expect(first.frame.send).toHaveBeenCalledTimes(1);
    expect(second.frame.send).toHaveBeenCalledTimes(1);
    await expect(
      ipc.observe(second.event, unrelated.attachmentId)
    ).resolves.toBeTruthy();
  });

  it("requires live frame consent before dispatch and fences a late attachment", async () => {
    const approval = Promise.withResolvers<boolean>();
    const confirm = vi.fn<
      (sender: WebContents, title: string | null) => Promise<boolean>
    >(() => approval.promise);
    const { first, second, chat, ipc } = setup(confirm);
    const observe = chat.observe.bind(chat);
    chat.observe = async (session) => ({
      ...(await observe(session)),
      current: null,
    });
    Object.defineProperty(chat, "acceptsSavedChatDeletion", { value: true });
    chat.deleteSavedChat = vi.fn<
      (
        session: NativeChatSession,
        snapshot: NativeChatSnapshot,
        catalogRevision: number,
        requestId: string
      ) => Promise<void>
    >(async () => {});
    const opened = await ipc.create(first.event);
    const observation = await ipc.observe(first.event, opened.attachmentId);
    const pending = ipc.deleteSavedChat(
      first.event,
      opened.attachmentId,
      observation.observationId,
      0
    );
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    approval.resolve(true);
    await expect(pending).rejects.toThrow("native_chat_attachment_unavailable");
    expect(chat.deleteSavedChat).not.toHaveBeenCalled();

    const loading = Promise.withResolvers<NativeChatSession>();
    vi.spyOn(chat, "load").mockReturnValueOnce(loading.promise);
    chat.ownsSession = () => false;
    const late = ipc.load(second.event, opened.sessionId);
    loading.resolve({ id: opened.sessionId });
    await expect(late).rejects.toThrow("native_chat_session_deleted");
  });

  it("reports PNG capability only in the current workspace and rejects late delivery", async () => {
    const { ipc, first, second, chat, scopes } = setup();
    expect(ipc.acceptsPng(first.event)).toBe(false);
    const capable = { ...chat, acceptsPng: true };
    scopes.set(first.sender, { workspaceId: WORKSPACE, chat: capable });
    expect(ipc.acceptsPng(first.event)).toBe(true);
    expect(ipc.acceptsPng(second.event)).toBe(false);
    const opened = await ipc.create(first.event);
    const payload = {
      action: "submit",
      inputId: "image-input",
      text: "Describe image.",
      png: new ArrayBuffer(16),
      operatingRegime: "act",
    } as const;
    const reply =
      Promise.withResolvers<Awaited<ReturnType<typeof capable.submitImage>>>();
    const submit = vi
      .spyOn(capable, "submitImage")
      .mockReturnValueOnce(reply.promise);
    await expect(
      ipc.submitImage(second.event, opened.attachmentId, payload)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(submit).not.toHaveBeenCalled();
    const pending = ipc.submitImage(first.event, opened.attachmentId, payload);
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        { id: opened.sessionId },
        payload
      )
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    reply.resolve({
      sessionId: opened.sessionId,
      inputId: "image-input",
      inputPosition: 1,
      turnId: "turn",
      disposition: "claimed",
    });
    await expect(pending).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("keeps archive browsing detached and binds organization to the admitted attachment", async () => {
    const { ipc, first, second, chat } = setup();
    const list = vi.spyOn(chat, "list");
    const load = vi.spyOn(chat, "load");
    const organize = vi.spyOn(chat, "organize");
    await ipc.list(first.event, "archive-page", true);
    expect(list).toHaveBeenCalledExactlyOnceWith("archive-page", true);
    expect(load).not.toHaveBeenCalled();
    const opened = await ipc.load(first.event, "archived-chat");
    const current = await ipc.catalogEntry(first.event, opened.attachmentId);
    const change = {
      revision: current.revision,
      title: "Restored",
      archived: false,
    };
    await expect(
      ipc.organize(second.event, opened.attachmentId, change)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(organize).not.toHaveBeenCalled();
    const late = Promise.withResolvers<typeof current>();
    organize.mockReturnValueOnce(late.promise);
    const pending = ipc.organize(first.event, opened.attachmentId, change);
    expect(organize).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      change
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    late.resolve({ ...current, ...change });
    await expect(pending).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("undoes the confirmed archive from the same frame after detaching its chat", async () => {
    const { ipc, first, second, chat } = setup();
    const opened = await ipc.load(first.event, "archived-chat");
    await ipc.load(second.event, "unrelated-chat");
    const unarchive = vi.fn<NonNullable<typeof chat.unarchiveCatalog>>();
    chat.unarchiveCatalog = unarchive;
    const load = vi.spyOn(chat, "load");
    vi.spyOn(chat, "organize").mockResolvedValue({
      sessionId: opened.sessionId,
      title: null,
      archived: true,
      revision: 1,
    });
    const result = await ipc.organize(first.event, opened.attachmentId, {
      revision: 0,
      title: null,
      archived: true,
    });
    expect(result.archiveUndo).toBeDefined();
    ipc.detach(first.event, opened.attachmentId);
    await expect(
      ipc.undoArchive(second.event, result.archiveUndo)
    ).rejects.toThrow("native_chat_archive_undo_unavailable");
    await ipc.undoArchive(first.event, result.archiveUndo);
    expect(load).not.toHaveBeenCalled();
    expect(unarchive).toHaveBeenCalledExactlyOnceWith(opened.sessionId, 1);
    await expect(
      ipc.undoArchive(first.event, result.archiveUndo)
    ).rejects.toThrow("native_chat_archive_undo_unavailable");
  });

  it("issues no Undo for archive requests based on a different catalog revision", async () => {
    const { ipc, first, chat } = setup();
    const opened = await ipc.create(first.event);
    chat.unarchiveCatalog = vi.fn<NonNullable<typeof chat.unarchiveCatalog>>();
    vi.spyOn(chat, "organize").mockResolvedValue({
      sessionId: opened.sessionId,
      title: null,
      archived: true,
      revision: 2,
    });
    const result = await ipc.organize(first.event, opened.attachmentId, {
      revision: 1,
      title: null,
      archived: true,
    });
    expect(result.archiveUndo).toBeUndefined();
  });

  it("admits predictions only for the opted-in presented reply and discards a result after disabling and re-enabling", async () => {
    let permission = new AbortController();
    const preferences = {
      snapshot: { enabled: false, revision: 0 },
      async get() {
        return this.snapshot;
      },
      capture(revision: number) {
        if (this.snapshot.enabled && revision === this.snapshot.revision)
          return permission.signal;
      },
    };
    const { ipc, chat, first, second } = setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      preferences
    );
    const parent = await ipc.create(first.event);
    const other = await ipc.load(second.event, parent.sessionId);
    const running = await ipc.observe(first.event, parent.attachmentId);
    const observe = vi.spyOn(chat, "observe").mockResolvedValue({
      ...running.snapshot,
      current: null,
      latest: {
        ...running.snapshot.current!,
        disposition: "settled",
        status: "succeeded",
      },
    });
    const settled = await ipc.observe(first.event, parent.attachmentId);
    const predict = vi
      .fn<NonNullable<typeof chat.predictPrompt>>()
      .mockResolvedValue("Compare the two samples.");
    chat.predictPrompt = predict;
    const request = () =>
      ipc.predictPrompt(
        first.event,
        parent.attachmentId,
        settled.observationId
      );
    await expect(
      ipc.predictPrompt(second.event, other.attachmentId, settled.observationId)
    ).rejects.toThrow("observation_unavailable");
    ipc.setPresented(first.event, parent.attachmentId, true);
    expect(await request()).toBeNull();
    preferences.snapshot = { enabled: true, revision: 1 };
    ipc.setPresented(first.event, parent.attachmentId, false);
    expect(await request()).toBeNull();
    expect(predict).not.toHaveBeenCalled();

    ipc.setPresented(first.event, parent.attachmentId, true);
    expect(await request()).toBe("Compare the two samples.");
    const late = Promise.withResolvers<string | null>();
    const started = Promise.withResolvers<void>();
    predict.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    const pending = request();
    await started.promise;
    preferences.snapshot = { enabled: false, revision: 2 };
    permission.abort();
    permission = new AbortController();
    preferences.snapshot = { enabled: true, revision: 3 };
    late.resolve("Old suggestion");
    expect(await pending).toBeNull();
    observe.mockResolvedValue({
      ...running.snapshot,
      sessionRevision: running.snapshot.sessionRevision + 1,
    });
    await ipc.observe(first.event, parent.attachmentId);
    expect(await request()).toBeNull();
    expect(predict).toHaveBeenCalledTimes(2);
  });

  it("reads only the current attached terminal basis and drops a superseded reply", async () => {
    const { ipc, first, second, chat } = setup();
    const parent = await ipc.create(first.event);
    const another = await ipc.load(second.event, parent.sessionId);
    const running = await ipc.observe(first.event, parent.attachmentId);
    const summary = vi.spyOn(chat, "turnSummary");
    await expect(
      ipc.turnSummary(first.event, parent.attachmentId, running.observationId)
    ).rejects.toThrow("native_chat_turn_summary_unavailable");
    expect(summary).not.toHaveBeenCalled();
    const latest = {
      ...running.snapshot.current!,
      disposition: "settled",
      status: "succeeded",
    } as const;
    const observe = vi.spyOn(chat, "observe").mockResolvedValue({
      ...running.snapshot,
      current: null,
      latest,
    });
    const settled = await ipc.observe(first.event, parent.attachmentId);
    await expect(
      ipc.turnSummary(second.event, another.attachmentId, settled.observationId)
    ).rejects.toThrow("native_chat_observation_unavailable");
    const record = await ipc.turnSummary(
      first.event,
      parent.attachmentId,
      settled.observationId
    );
    expect(record.turnId).toBe(latest.turnId);
    const late = Promise.withResolvers<typeof record>();
    summary.mockReturnValueOnce(late.promise);
    const childBillingAfter = { childId: "child", inputId: "assignment" };
    const pending = ipc.turnSummary(
      first.event,
      parent.attachmentId,
      settled.observationId,
      undefined,
      childBillingAfter
    );
    expect(summary).toHaveBeenLastCalledWith(
      { id: parent.sessionId },
      settled.snapshot,
      {
        attempt: undefined,
        childBillingAfter,
        requireCurrent: expect.any(Function),
      }
    );
    observe.mockResolvedValue({
      ...settled.snapshot,
      sessionRevision: settled.snapshot.sessionRevision + 1,
      latest: { ...latest, turnId: "newer-turn" },
    });
    const next = await ipc.observe(first.event, parent.attachmentId);
    late.resolve(record);
    await expect(pending).rejects.toThrow(
      "native_chat_turn_summary_unavailable"
    );
    await expect(
      ipc.turnSummary(first.event, parent.attachmentId, next.observationId)
    ).resolves.toMatchObject({ turnId: "newer-turn" });
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(
      ipc.turnSummary(first.event, parent.attachmentId, next.observationId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("releases only a listed PNG and drops a read when its observed turn changes", async () => {
    const select = vi.fn<(sender: WebContents) => Promise<string | null>>();
    const { ipc, first, second, chat } = setup(undefined, select);
    const parent = await ipc.create(first.event);
    const another = await ipc.load(second.event, parent.sessionId);
    const running = await ipc.observe(first.event, parent.attachmentId);
    const latest = {
      ...running.snapshot.current!,
      disposition: "settled",
      status: "succeeded",
    } as const;
    const observe = vi.spyOn(chat, "observe").mockResolvedValue({
      ...running.snapshot,
      current: null,
      latest,
    });
    const bytes = new ArrayBuffer(67);
    const artifact = {
      id: "crop",
      kind: "image",
      mimeType: "image/png",
      label: "Cropped PNG",
      width: 1,
      height: 1,
      bytes: bytes.byteLength,
    } as const;
    const summarize = chat.turnSummary;
    vi.spyOn(chat, "turnSummary").mockImplementation(
      async (session, snapshot) => ({
        ...(await summarize(session, snapshot)),
        artifacts: [artifact],
      })
    );
    const read = vi
      .fn<NonNullable<ActiveNativeChat["chat"]["readArtifact"]>>()
      .mockResolvedValueOnce(bytes);
    chat.readArtifact = read;
    const settled = await ipc.observe(first.event, parent.attachmentId);
    const readIn = (id: string = artifact.id) =>
      ipc.readArtifact(
        first.event,
        parent.attachmentId,
        settled.observationId,
        id
      );
    await expect(readIn()).rejects.toThrow("native_chat_artifact_unavailable");
    await ipc.turnSummary(
      first.event,
      parent.attachmentId,
      settled.observationId
    );
    await expect(
      ipc.readArtifact(
        second.event,
        another.attachmentId,
        settled.observationId,
        artifact.id
      )
    ).rejects.toThrow("native_chat_observation_unavailable");
    await expect(readIn("another-crop")).rejects.toThrow(
      "native_chat_artifact_unavailable"
    );
    const saveIn = (id: unknown = artifact.id) =>
      ipc.saveArtifact(
        first.event,
        parent.attachmentId,
        settled.observationId,
        id
      );
    await expect(
      saveIn({ id: artifact.id, path: "/untrusted.png" })
    ).rejects.toThrow("native_chat_artifact_unavailable");
    await expect(
      ipc.saveArtifact(
        second.event,
        parent.attachmentId,
        settled.observationId,
        artifact.id
      )
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(select).not.toHaveBeenCalled();
    select.mockResolvedValueOnce(null);
    await expect(saveIn()).resolves.toBe("cancelled");
    expect(read).not.toHaveBeenCalled();
    await expect(readIn()).resolves.toBe(bytes);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      { id: parent.sessionId },
      settled.snapshot,
      artifact
    );

    const late = Promise.withResolvers<ArrayBuffer>();
    const chooser = Promise.withResolvers<string>();
    select.mockReturnValueOnce(chooser.promise);
    const saving = saveIn();
    await expect(saveIn()).rejects.toThrow("native_chat_artifact_busy");
    read.mockReturnValueOnce(late.promise);
    const pending = readIn();
    await expect(readIn()).rejects.toThrow("native_chat_artifact_busy");
    observe.mockResolvedValue({
      ...settled.snapshot,
      current: running.snapshot.current,
    });
    await ipc.observe(first.event, parent.attachmentId);
    chooser.resolve("/not-selected-by-current-frame.png");
    late.resolve(bytes);
    await expect(pending).rejects.toThrow("native_chat_artifact_unavailable");
    await expect(saving).rejects.toThrow("native_chat_artifact_unavailable");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("lends each side chat only to the frame attachment that opened it", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const open = vi.spyOn(chat, "openSideChat");
    const close = vi.spyOn(chat, "closeSideChat");
    const observe = vi.spyOn(chat, "observe");
    const side = await ipc.openSideChat(first.event, one.attachmentId);
    expect(side).toEqual({
      attachmentId: expect.any(String),
      sessionId: expect.stringMatching(/^side\//),
      parentSessionId: one.sessionId,
      compacted: false,
      omitted: false,
    });
    // Each open is another side chat of the same parent, with its own
    // attachment.
    const sibling = await ipc.openSideChat(first.event, one.attachmentId);
    expect(sibling.parentSessionId).toBe(one.sessionId);
    expect(sibling.sessionId).not.toBe(side.sessionId);
    expect(sibling.attachmentId).not.toBe(side.attachmentId);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenNthCalledWith(2, { id: one.sessionId });

    // The opening frame uses it like any attached chat.
    await ipc.observe(first.event, side.attachmentId);
    expect(observe).toHaveBeenLastCalledWith({ id: side.sessionId });

    // Another frame showing the same parent cannot name it.
    await expect(ipc.observe(second.event, side.attachmentId)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );
    await expect(
      ipc.closeSideChat(second.event, side.attachmentId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    const other = await ipc.openSideChat(second.event, two.attachmentId);
    expect(other.sessionId).not.toBe(side.sessionId);

    // A side chat opens no side chat, and close takes the side attachment.
    await expect(
      ipc.openSideChat(first.event, side.attachmentId)
    ).rejects.toThrow("native_chat_side_nested_unavailable");
    await expect(
      ipc.closeSideChat(first.event, one.attachmentId)
    ).rejects.toThrow("native_chat_side_unavailable");

    // Closing one side chat leaves its siblings open.
    await ipc.closeSideChat(first.event, side.attachmentId);
    expect(close).toHaveBeenCalledExactlyOnceWith({ id: side.sessionId });
    await expect(ipc.observe(first.event, side.attachmentId)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );
    await expect(
      ipc.closeSideChat(first.event, side.attachmentId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    await ipc.observe(first.event, sibling.attachmentId);
    await ipc.observe(first.event, one.attachmentId);

    // Detaching a parent discards every side chat it opened.
    const another = await ipc.openSideChat(first.event, one.attachmentId);
    ipc.detach(first.event, one.attachmentId);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3));
    expect(close).toHaveBeenCalledWith({ id: sibling.sessionId });
    expect(close).toHaveBeenCalledWith({ id: another.sessionId });
    for (const released of [sibling, another])
      await expect(
        ipc.observe(first.event, released.attachmentId)
      ).rejects.toThrow("native_chat_attachment_unavailable");
    ipc.detach(second.event, two.attachmentId);
    await vi.waitFor(() =>
      expect(close).toHaveBeenLastCalledWith({ id: other.sessionId })
    );
  });

  it("discards a frame's side chats when its scope changes or it detaches one", async () => {
    const { ipc, first, chat, scopes } = setup();
    const parent = await ipc.create(first.event);
    const close = vi.spyOn(chat, "closeSideChat");
    const side = await ipc.openSideChat(first.event, parent.attachmentId);
    ipc.detach(first.event, side.attachmentId);
    await vi.waitFor(() =>
      expect(close).toHaveBeenCalledExactlyOnceWith({ id: side.sessionId })
    );
    await ipc.observe(first.event, parent.attachmentId);

    const next = await ipc.openSideChat(first.event, parent.attachmentId);
    const later = await ipc.openSideChat(first.event, parent.attachmentId);
    expect(next.sessionId).not.toBe(side.sessionId);
    scopes.set(first.sender, { workspaceId: WORKSPACE, chat: { ...chat } });
    await expect(ipc.observe(first.event, next.attachmentId)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3));
    expect(close).toHaveBeenCalledWith({ id: next.sessionId });
    expect(close).toHaveBeenCalledWith({ id: later.sessionId });
  });

  it("retires a side chat that opens after navigation", async () => {
    const { ipc, first, chat } = setup();
    const parent = await ipc.create(first.event);
    const opened =
      Promise.withResolvers<
        Awaited<ReturnType<ActiveNativeChat["chat"]["openSideChat"]>>
      >();
    vi.spyOn(chat, "openSideChat").mockReturnValueOnce(opened.promise);
    const close = vi.spyOn(chat, "closeSideChat");
    const opening = ipc.openSideChat(first.event, parent.attachmentId);
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    const session = { id: "side/late" };
    opened.resolve({
      session,
      side: {
        id: session.id,
        parent: parent.sessionId,
        compacted: false,
        omitted: false,
      },
    });
    await expect(opening).rejects.toThrow("native_chat_attachment_unavailable");
    expect(close).toHaveBeenCalledExactlyOnceWith(session);
  });

  it("drops the side chats of a deleted chat with it", async () => {
    const { ipc, first, chat } = setup(async () => true);
    Object.defineProperty(chat, "acceptsSavedChatDeletion", { value: true });
    chat.deleteSavedChat = async () => {};
    const parent = await ipc.create(first.event);
    const side = await ipc.openSideChat(first.event, parent.attachmentId);
    const sibling = await ipc.openSideChat(first.event, parent.attachmentId);
    const observed = await ipc.observe(first.event, parent.attachmentId);
    vi.spyOn(chat, "observe").mockResolvedValueOnce({
      ...observed.snapshot,
      current: null,
    });
    const idle = await ipc.observe(first.event, parent.attachmentId);
    await expect(
      ipc.deleteSavedChat(
        first.event,
        parent.attachmentId,
        idle.observationId,
        0
      )
    ).resolves.toBe(true);
    for (const dropped of [side, sibling])
      await expect(
        ipc.observe(first.event, dropped.attachmentId)
      ).rejects.toThrow("native_chat_session_deleted");
  });

  it("issues goal controls only for the attached frame's inspected basis", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const basis = await ipc.observe(first.event, one.attachmentId);
    const inspect = {
      sessionId: one.sessionId,
      sessionRevision: basis.snapshot.sessionRevision,
      stateRevision: 2,
      basis: { goal: "goal", revision: 2 },
      goal: {
        goalId: "goal",
        objective: "Finish the fixture",
        criteria: ["Verify it"],
        allowance: { workTurns: 1, inferenceSteps: 8 },
        automatic: false,
        state: { status: "active" },
        paused: false,
        progress: null,
        spent: { workTurns: 0, inferenceSteps: 0 },
        remaining: { workTurns: 1, inferenceSteps: 8 },
        reservation: null,
      },
    } as const;
    vi.spyOn(chat, "goal").mockResolvedValue(inspect);
    const control = vi.spyOn(chat, "controlGoal");
    const { observationId } = await ipc.goal(
      first.event,
      one.attachmentId,
      basis.observationId
    );
    const pause = { observationId, requestId: "pause-goal", action: "pause" };
    await expect(
      ipc.controlGoal(second.event, two.attachmentId, pause)
    ).rejects.toThrow("native_chat_goal_observation_unavailable");
    await expect(
      ipc.controlGoal(first.event, one.attachmentId, {
        ...pause,
        action: "accept_proposal",
      })
    ).rejects.toThrow("native_chat_goal_control_invalid");
    await ipc.controlGoal(first.event, one.attachmentId, pause);
    expect(control).toHaveBeenCalledExactlyOnceWith(
      { id: one.sessionId },
      inspect,
      pause
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(
      ipc.controlGoal(first.event, one.attachmentId, pause)
    ).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("addresses only an offered turn on the attached frame and recovers a lost reply by input ID", async () => {
    const { ipc, first, second, chat, advance } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const observe = chat.observe.bind(chat);
    let turnId = "turn";
    let eligible = false;
    chat.observe = async (session) => {
      const view = await observe(session);
      return {
        ...view,
        current: { ...view.current!, turnId },
        ...(eligible && { steerTarget: { turnId, images: true } }),
      };
    };
    const steer = vi
      .fn<NonNullable<typeof chat.steerFollowUp>>()
      .mockRejectedValueOnce(new Error("native_agent_request_timeout"));
    chat.steerFollowUp = steer;
    const enqueue = vi.spyOn(chat, "enqueue");
    const input = {
      expectedTurnId: turnId,
      inputId: "correction",
      text: "Use the train.",
      selectionRevision: 3,
      effort: "ultra",
    };
    const send = () => ipc.steerFollowUp(first.event, one.attachmentId, input);
    await ipc.observe(first.event, one.attachmentId);
    await expect(send()).rejects.toThrow("native_chat_steering_unavailable");
    eligible = true;
    await ipc.observe(first.event, one.attachmentId);
    await expect(
      ipc.steerFollowUp(second.event, two.attachmentId, input)
    ).rejects.toThrow("native_chat_steering_unavailable");
    await expect(
      ipc.steerFollowUp(first.event, one.attachmentId, {
        ...input,
        expectedTurnId: "forged",
      })
    ).rejects.toThrow("native_chat_steering_unavailable");
    eligible = false;
    for (let i = 0; i < 20; i++) {
      advance();
      await ipc.observe(first.event, one.attachmentId);
    }
    eligible = true;
    turnId = "successor";
    await ipc.observe(first.event, one.attachmentId);
    await expect(send()).rejects.toThrow("native_agent_request_timeout");
    expect(steer).toHaveBeenCalledExactlyOnceWith(
      { id: one.sessionId },
      expect.objectContaining({
        steerTarget: { turnId: "turn", images: true },
      }),
      input,
      expect.any(Object)
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(send()).rejects.toThrow("native_chat_attachment_unavailable");
    const accepted = {
      sessionId: one.sessionId,
      inputId: input.inputId,
      disposition: "transferred" as const,
      inputPosition: 2,
      turnId: "turn",
      outcome: { kind: "steered" as const, turnId: "turn" },
    };
    vi.spyOn(chat, "inputReceipt").mockResolvedValueOnce(accepted);
    await expect(
      ipc.inputReceipt(second.event, two.attachmentId, input.inputId)
    ).resolves.toEqual(accepted);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["replace", "replaceText"])(
    "rechecks navigation after %s preflight",
    async (action) => {
      const { ipc, first, chat } = setup();
      const one = await ipc.create(first.event);
      const basis = await ipc.observe(first.event, one.attachmentId);
      const change = {
        action,
        inputId: "queued",
        text: "draft",
        requestId: "replace",
        observationId: basis.observationId,
      };
      const beforeDispatch = Promise.withResolvers<void>();
      let dispatched = false;
      vi.spyOn(chat, "editQueue").mockImplementation(
        async (session, snapshot, edit, revalidate) => {
          await beforeDispatch.promise;
          revalidate?.();
          dispatched = true;
          return {
            sessionId: session.id,
            requestId: edit.requestId,
            sessionRevision: snapshot.sessionRevision,
          };
        }
      );
      await expect(
        ipc.editQueue(first.event, one.attachmentId, {
          ...change,
          inputIds: ["injected"],
        })
      ).rejects.toThrow("native_chat_queue_change_invalid");
      const pending = ipc.editQueue(first.event, one.attachmentId, change);
      first.contents.emit("did-start-navigation", { isMainFrame: true });
      beforeDispatch.resolve();
      await expect(pending).rejects.toThrow(
        "native_chat_attachment_unavailable"
      );
      expect(dispatched).toBe(false);
    }
  );

  it("keeps replacement capability factual and binds empty-caption edits to the admitted frame", async () => {
    const { ipc, first, second, chat } = setup();
    expect(ipc.acceptsQueuedTextReplacement(first.event)).toBe(false);
    Object.defineProperty(chat, "acceptsQueuedTextReplacement", {
      value: true,
    });
    expect(ipc.acceptsQueuedTextReplacement(first.event)).toBe(true);
    const opened = await ipc.create(first.event);
    const other = await ipc.load(second.event, opened.sessionId);
    const basis = await ipc.observe(first.event, opened.attachmentId);
    const edit = vi.spyOn(chat, "editQueue");
    const change = {
      action: "replaceText",
      inputId: "queued",
      text: "",
      observationId: basis.observationId,
      requestId: "empty-caption",
    };
    await expect(
      ipc.editQueue(second.event, opened.attachmentId, change)
    ).rejects.toThrow("attachment_unavailable");
    await expect(
      ipc.editQueue(second.event, other.attachmentId, change)
    ).rejects.toThrow("observation_unavailable");
    await expect(
      ipc.editQueue(first.event, opened.attachmentId, {
        ...change,
        settings: {},
      })
    ).rejects.toThrow("queue_change_invalid");
    expect(edit).not.toHaveBeenCalled();
    await ipc.editQueue(first.event, opened.attachmentId, change);
    expect(edit).toHaveBeenCalledExactlyOnceWith(
      { id: opened.sessionId },
      basis.snapshot,
      change,
      expect.any(Function)
    );
  });

  it("keeps question batch support scoped to the renderer attachment", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const support: boolean[] = [];
    chat.withQuestionBatchPreference = (available, action) => {
      support.push(available);
      return action();
    };

    ipc.subscribe(first.event, one.attachmentId, randomUUID(), true);
    ipc.subscribe(first.event, one.attachmentId, randomUUID());
    ipc.subscribe(second.event, two.attachmentId, randomUUID(), "true");

    await ipc.submit(
      first.event,
      one.attachmentId,
      "modern",
      "First document."
    );
    await ipc.enqueue(
      second.event,
      two.attachmentId,
      "legacy",
      "Second document."
    );

    expect(support).toEqual([true, false]);
  });

  it("binds question answers to their attachment and rejects approval and malformed inputs", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const observation = await ipc.observe(first.event, one.attachmentId);
    const review = {
      task: {
        sessionId: one.sessionId,
        turnId: "turn",
        requestId: "question-request",
        expectedSessionRevision: observation.snapshot.sessionRevision,
        expectedControlRevision: observation.snapshot.current!.controlRevision,
      },
      expectedHistoryPosition: observation.snapshot.current!.historyPosition,
      waitId: "wait",
      style: "nonblocking",
      question: "Which edition?",
      options: ["Digital", "Print"],
    } as const;
    vi.spyOn(chat, "questions").mockResolvedValue([review]);
    const answer = vi.spyOn(chat, "answerQuestion");
    const [shown] = await ipc.questions(
      first.event,
      one.attachmentId,
      observation.observationId
    );
    expect(shown).toEqual({
      questionId: expect.any(String),
      reviewId: expect.any(String),
      style: "nonblocking",
      question: "Which edition?",
      options: ["Digital", "Print"],
    });
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        shown.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    await expect(
      ipc.answerQuestion(second.event, two.attachmentId, shown.reviewId, {
        kind: "choice",
        index: 1,
      })
    ).rejects.toThrow("native_chat_question_unavailable");
    await expect(
      ipc.answerQuestion(first.event, one.attachmentId, shown.reviewId, {
        kind: "choice",
        index: 2,
      })
    ).rejects.toThrow("native_chat_question_answer_invalid");
    await expect(
      ipc.answerQuestion(first.event, one.attachmentId, shown.reviewId, {
        kind: "text",
        text: "Print",
        waitId: "injected",
      })
    ).rejects.toThrow("native_chat_question_answer_invalid");
    const selected = { kind: "choice", index: 1 } as const;
    await ipc.answerQuestion(
      first.event,
      one.attachmentId,
      shown.reviewId,
      selected
    );
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      { id: one.sessionId },
      review,
      selected
    );
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(
      ipc.answerQuestion(
        first.event,
        one.attachmentId,
        shown.reviewId,
        selected
      )
    ).rejects.toThrow("native_chat_attachment_unavailable");
  });

  it("requires one valid answer per item in the observed question batch", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const observation = await ipc.observe(first.event, one.attachmentId);
    const review = {
      task: {
        sessionId: one.sessionId,
        turnId: "turn",
        requestId: "batch-request",
        expectedSessionRevision: observation.snapshot.sessionRevision,
        expectedControlRevision: observation.snapshot.current!.controlRevision,
      },
      expectedHistoryPosition: observation.snapshot.current!.historyPosition,
      waitId: "batch",
      style: "nonblocking",
      expiresWithTurn: true,
      questions: [
        {
          id: "format",
          question: "Which format?",
          options: [{ label: "Print" }],
        },
        { id: "theme", question: "Which theme?", options: [] },
      ],
    } as const;
    vi.spyOn(chat, "questions").mockResolvedValue([review]);
    const send = vi.spyOn(chat, "answerQuestion");
    const [shown] = await ipc.questions(
      first.event,
      one.attachmentId,
      observation.observationId
    );
    expect(shown).toMatchObject({
      questions: review.questions,
      question: expect.stringContaining("latest chat view"),
      options: [],
    });
    await expect(
      ipc.answerQuestion(first.event, one.attachmentId, shown.reviewId, {
        kind: "text",
        text: "This renderer only understands single questions",
      })
    ).rejects.toThrow("native_chat_question_answer_invalid");

    const format = { id: "format", answer: { kind: "choice", index: 0 } };
    const theme = { id: "theme", answer: { kind: "text", text: "Modern" } };
    const submit = (answers: unknown[]) =>
      ipc.answerQuestion(first.event, one.attachmentId, shown.reviewId, {
        kind: "batch",
        answers,
      });

    for (const invalid of [
      [format],
      [format, format],
      [format, { ...theme, id: "injected" }],
      [format, { ...theme, answer: { kind: "choice", index: 0 } }],
      [format, { ...theme, answer: { kind: "text", text: "é".repeat(2049) } }],
    ]) {
      await expect(submit(invalid)).rejects.toThrow(
        "native_chat_question_answer_invalid"
      );
    }
    await expect(
      ipc.answerQuestion(second.event, two.attachmentId, shown.reviewId, {
        kind: "batch",
        answers: [format, theme],
      })
    ).rejects.toThrow("native_chat_question_unavailable");
    expect(send).not.toHaveBeenCalled();

    await submit([theme, format]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      { id: one.sessionId },
      review,
      { kind: "batch", answers: [format, theme] }
    );
  });

  it("records a reconsideration in the requesting window’s attached chat", async () => {
    const { ipc, first, second, chat } = setup();
    const attachment = await ipc.create(first.event);
    const reconsiderDenial = vi
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);
    await expect(
      ipc.reconsiderDenial(
        first.event,
        attachment.attachmentId,
        "turn",
        "review"
      )
    ).rejects.toThrow("native_chat_reconsideration_unavailable");
    Object.assign(chat, { reconsiderDenial });
    await expect(
      ipc.reconsiderDenial(
        second.event,
        attachment.attachmentId,
        "turn",
        "review"
      )
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(reconsiderDenial).not.toHaveBeenCalled();
    await ipc.reconsiderDenial(
      first.event,
      attachment.attachmentId,
      "turn",
      "review"
    );
    expect(reconsiderDenial).toHaveBeenCalledExactlyOnceWith(
      { id: attachment.sessionId },
      "turn",
      "review"
    );
  });

  it("binds approval of a managed terminal command to a renderer that can present its scope", async () => {
    const { ipc, first, chat } = setup();
    const attachment = await ipc.create(first.event);
    const view = await ipc.observe(first.event, attachment.attachmentId);
    const reviewed = {
      sessionId: attachment.sessionId,
      turnId: "turn",
      waitId: "launch",
      sessionRevision: view.snapshot.sessionRevision,
      controlRevision: view.snapshot.current!.controlRevision,
      directory: "project",
      root: "/project",
      tool: "exec_command",
      command: "sh",
      cwd: "/project",
      executable: "/bin/sh",
      access: "read",
      process: "terminal",
      managedNetwork: true,
      scope: {
        diskRead: true,
        resolvedExecutable: "/bin/sh",
        resolvedCwd: "/project",
        readRoots: [],
        writeRoots: [],
        runtimeRoots: [],
        privateTempWrite: true,
        environmentNames: [],
      },
    } as const;
    vi.spyOn(chat, "approvals").mockResolvedValue([reviewed]);
    const answer = vi.spyOn(chat, "answerApproval");
    const [legacy] = await ipc.approvals(
      first.event,
      attachment.attachmentId,
      view.observationId,
      true,
      true
    );
    expect(legacy).not.toMatchObject({ scope: reviewed.scope });
    await expect(
      ipc.answerApproval(
        first.event,
        attachment.attachmentId,
        legacy.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    expect(answer).not.toHaveBeenCalled();
    const [shown] = await ipc.approvals(
      first.event,
      attachment.attachmentId,
      view.observationId,
      true,
      true,
      true
    );
    expect(shown).toMatchObject({
      scope: reviewed.scope,
      process: "terminal",
      managedNetwork: true,
    });
    await ipc.answerApproval(
      first.event,
      attachment.attachmentId,
      shown.reviewId,
      "approve_once"
    );
    expect(answer).toHaveBeenCalledOnce();
  });

  it("shows the complete delivery and revokes the decision when its message changes", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const basis = await ipc.observe(first.event, one.attachmentId);
    const action = {
      tool: "send_message_to_thread",
      cwd: "/destination",
      ownerId: "owner",
      threadId: "thread",
      message: "First line\nSecond line",
      model: "fixture/model",
      reasoningEffort: "high",
    } as const;
    const review = {
      sessionId: one.sessionId,
      turnId: "turn",
      waitId: "wait",
      sessionRevision: basis.snapshot.sessionRevision,
      controlRevision: basis.snapshot.current!.controlRevision,
      directory: "chats/" + "b".repeat(64),
      root: "/source",
      ...action,
    };
    const list = vi.spyOn(chat, "approvals").mockResolvedValue([review]);
    const answer = vi.spyOn(chat, "answerApproval");
    const legacy = () =>
      ipc.approvals(
        first.event,
        one.attachmentId,
        basis.observationId,
        true,
        true,
        true
      );
    expect(await legacy()).toEqual([]);
    const show = () =>
      ipc.approvals(
        first.event,
        one.attachmentId,
        basis.observationId,
        true,
        true,
        true,
        true
      );
    const [previous] = await show();
    expect(await legacy()).toEqual([]);
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        previous.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    const [displayed] = await show();
    expect(previous.reviewId).not.toBe(displayed.reviewId);
    expect(displayed).toEqual({
      ...action,
      reviewId: expect.any(String),
      root: "/source",
    });
    const revised = { ...review, message: "Changed instruction" };
    list.mockResolvedValue([revised]);
    const [updated] = await show();
    expect(updated.reviewId).not.toBe(displayed.reviewId);
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        displayed.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    await expect(
      ipc.answerApproval(
        second.event,
        two.attachmentId,
        updated.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    expect(answer).not.toHaveBeenCalled();
    await ipc.answerApproval(
      first.event,
      one.attachmentId,
      updated.reviewId,
      "approve_once"
    );
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      { id: one.sessionId },
      revised,
      "approve_once"
    );

    // Delivery reviews hidden from this client must not consume its page.
    list.mockResolvedValue([
      ...Array.from({ length: 16 }, (_, i) => ({
        ...review,
        waitId: `delivery-${i}`,
      })),
      {
        sessionId: one.sessionId,
        turnId: "turn",
        waitId: "read",
        sessionRevision: basis.snapshot.sessionRevision,
        controlRevision: basis.snapshot.current!.controlRevision,
        directory: "additional",
        root: "/fixture/chosen",
        tool: "read_file",
        relativePath: "note.txt",
      },
    ]);
    expect(await legacy()).toMatchObject([
      { tool: "read_file", relativePath: "note.txt" },
    ]);
    expect(await show()).toHaveLength(16);
  });

  it("requires a native confirmation for the exact other chat before approving deletion", async () => {
    const dialog = Promise.withResolvers<boolean>();
    const confirm = vi.fn<
      NonNullable<ConstructorParameters<typeof NativeChatIpc>[3]>
    >(() => dialog.promise);
    const { ipc, first, second, chat } = setup(confirm);
    const caller = await ipc.create(first.event);
    const foreign = await ipc.load(second.event, caller.sessionId);
    const basis = await ipc.observe(first.event, caller.attachmentId);
    const review = {
      sessionId: caller.sessionId,
      turnId: "turn",
      waitId: "wait",
      sessionRevision: basis.snapshot.sessionRevision,
      controlRevision: basis.snapshot.current!.controlRevision,
      directory: "chats/" + "b".repeat(64),
      root: "/source",
      tool: "saved_chat_lifecycle",
      cwd: "/destination",
      threadId: "duplicate-chat",
      title: "Lighting",
      action: { kind: "delete", ownedChildren: 2 },
      targetBasis: {
        ownerId: "target-owner",
        catalogRevision: 3,
        sessionRevision: 7,
        ownedChildrenBasis: "0".repeat(64),
      },
    } as const;
    const list = vi.spyOn(chat, "approvals").mockResolvedValue([review]);
    const answer = vi.spyOn(chat, "answerApproval");
    const show = () =>
      ipc.approvals(
        first.event,
        caller.attachmentId,
        basis.observationId,
        true,
        true,
        true,
        true,
        true
      );
    const [displayed] = await show();
    expect(displayed).toMatchObject({
      threadId: "duplicate-chat",
      title: "Lighting",
      action: { kind: "delete", ownedChildren: 2 },
    });
    expect(displayed).not.toHaveProperty("targetBasis");
    await expect(
      ipc.answerApproval(
        second.event,
        foreign.attachmentId,
        displayed.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    const pending = ipc.answerApproval(
      first.event,
      caller.attachmentId,
      displayed.reviewId,
      "approve_once"
    );
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      first.sender,
      "Lighting",
      2,
      { sessionId: "duplicate-chat", cwd: "/destination" }
    );
    expect(answer).not.toHaveBeenCalled();
    list.mockResolvedValueOnce([{ ...review }]);
    expect((await show())[0].reviewId).toBe(displayed.reviewId);
    dialog.resolve(true);
    await pending;
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      { id: caller.sessionId },
      review,
      "approve_once"
    );
    answer.mockClear();

    list.mockResolvedValue([
      {
        ...review,
        targetBasis: { ...review.targetBasis, catalogRevision: 4 },
      },
    ]);
    const [updated] = await show();
    expect(updated.reviewId).not.toBe(displayed.reviewId);
    const replacement = Promise.withResolvers<boolean>();
    confirm.mockReturnValueOnce(replacement.promise);
    const stale = ipc.answerApproval(
      first.event,
      caller.attachmentId,
      updated.reviewId,
      "approve_once"
    );
    list.mockResolvedValue([
      {
        ...review,
        targetBasis: { ...review.targetBasis, catalogRevision: 5 },
      },
    ]);
    const [latest] = await show();
    replacement.resolve(true);
    await expect(stale).rejects.toThrow("native_chat_approval_unavailable");
    expect(answer).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(false);
    await ipc.answerApproval(
      first.event,
      caller.attachmentId,
      latest.reviewId,
      "approve_once"
    );
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      { id: caller.sessionId },
      expect.objectContaining({
        targetBasis: expect.objectContaining({ catalogRevision: 5 }),
      }),
      "decline"
    );
  });

  it("issues stable exact approval tokens only to their observing attachment", async () => {
    const { ipc, first, second, chat } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.load(second.event, one.sessionId);
    const basis = await ipc.observe(first.event, one.attachmentId);
    const review = {
      sessionId: one.sessionId,
      turnId: "turn",
      waitId: "wait",
      sessionRevision: basis.snapshot.sessionRevision,
      controlRevision: basis.snapshot.current!.controlRevision,
      directory: "additional",
      root: "/fixture/chosen",
      tool: "read_file",
      relativePath: "note.txt",
    } as const;
    const escalatedAction = {
      tool: "exec_command",
      sandboxPermissions: "require_escalated",
      command: "next start --hostname 127.0.0.1 --port 43123",
      cwd: "/fixture/chosen",
      executable: "/bin/sh",
      justification: "Start the requested local preview",
      environmentNames: ["PATH"],
      access: "read",
      network: { kind: "listen", port: 43123 },
      scope: {
        diskRead: true,
        resolvedExecutable: "/bin/sh",
        resolvedCwd: "/fixture/chosen",
        readRoots: [],
        writeRoots: [],
        runtimeRoots: [],
        privateTempWrite: true,
        environmentNames: ["PATH"],
      },
    } as const;
    const escalated = {
      sessionId: review.sessionId,
      turnId: review.turnId,
      waitId: "launch",
      sessionRevision: review.sessionRevision,
      controlRevision: review.controlRevision,
      root: review.root,
      directory: "project",
      reviewHandoff: true as const,
      ...escalatedAction,
    };
    const list = vi
      .spyOn(chat, "approvals")
      .mockResolvedValue([review, escalated]);
    const answer = vi.spyOn(chat, "answerApproval");
    await expect(
      ipc.approvals(second.event, two.attachmentId, basis.observationId)
    ).rejects.toThrow("native_chat_observation_unavailable");
    const [, legacy] = await ipc.approvals(
      first.event,
      one.attachmentId,
      basis.observationId
    );
    expect(legacy).not.toHaveProperty("network");
    expect(legacy).not.toHaveProperty("scope");
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        legacy.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    const [shown, launch] = await ipc.approvals(
      first.event,
      one.attachmentId,
      basis.observationId,
      true
    );
    expect(legacy.reviewId).not.toBe(launch.reviewId);
    await ipc.answerApproval(
      first.event,
      one.attachmentId,
      legacy.reviewId,
      "decline"
    );
    expect(answer).toHaveBeenLastCalledWith(
      { id: one.sessionId },
      escalated,
      "decline"
    );
    expect(launch).toEqual({
      reviewId: expect.any(String),
      root: review.root,
      reviewHandoff: true,
      ...escalatedAction,
    });
    expect(list).toHaveBeenCalledWith({ id: one.sessionId }, basis.snapshot);
    expect(shown).toEqual({
      reviewId: expect.any(String),
      tool: "read_file",
      root: "/fixture/chosen",
      relativePath: "note.txt",
    });
    await expect(
      ipc.approvals(first.event, one.attachmentId, basis.observationId, true)
    ).resolves.toEqual([shown, launch]);
    list.mockResolvedValueOnce([
      review,
      { ...escalated, network: { kind: "listen", port: 43124 } },
    ]);
    const [, changedPort] = await ipc.approvals(
      first.event,
      one.attachmentId,
      basis.observationId,
      true
    );
    expect(changedPort).toMatchObject({
      network: { kind: "listen", port: 43124 },
    });
    expect(changedPort.reviewId).not.toBe(launch.reviewId);
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        launch.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    await expect(
      ipc.answerApproval(
        second.event,
        two.attachmentId,
        shown.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_approval_unavailable");
    await expect(
      ipc.answerApproval(first.event, one.attachmentId, shown.reviewId, {
        decision: "approve_once",
        root: "/injected",
      })
    ).rejects.toThrow("native_chat_approval_decision_invalid");
    const receipt = await ipc.answerApproval(
      first.event,
      one.attachmentId,
      shown.reviewId,
      "approve_once"
    );
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        shown.reviewId,
        "approve_once"
      )
    ).resolves.toEqual(receipt);
    expect(answer).toHaveBeenLastCalledWith(
      { id: one.sessionId },
      review,
      "approve_once"
    );

    first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(
      ipc.answerApproval(
        first.event,
        one.attachmentId,
        shown.reviewId,
        "approve_once"
      )
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(answer).toHaveBeenCalledTimes(3);
  });

  it("starts only the admitted route's workspace and shares the pending start", async () => {
    const { first, second, scopes, chat, ipc: withoutStartup } = setup();
    scopes.delete(first.sender);
    await expect(withoutStartup.status(first.event, true)).resolves.toBe(
      "native-unavailable"
    );

    const started = Promise.withResolvers<void>();
    const ensure = vi.fn<(id: string) => Promise<void>>(() => started.promise);
    const ipc = new NativeChatIpc(
      ORIGIN,
      (sender) => scopes.get(sender) ?? null,
      {
        admits: (sender) => sender === first.sender,
        ensure,
      }
    );
    await expect(ipc.status(first.event)).resolves.toBe("native-starting");
    expect(ensure).not.toHaveBeenCalled();
    await expect(
      ipc.status(first.event, { id: "injected" } as unknown as boolean)
    ).rejects.toThrow("native_chat_start_invalid");
    await expect(ipc.status(second.event, true)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    await expect(
      ipc.status(
        {
          ...first.event,
          senderFrame: { ...first.frame },
        } as unknown as IpcMainInvokeEvent,
        true
      )
    ).rejects.toThrow("native_chat_scope_changed");
    first.frame.url = `${WORKSPACE_URL}&id=injected`;
    await expect(ipc.status(first.event, true)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    first.frame.url = WORKSPACE_URL;
    const status = ipc.status(first.event, true);
    const shared = ipc.status(first.event, true);
    await vi.waitFor(() =>
      expect(ensure).toHaveBeenCalledExactlyOnceWith(
        WORKSPACE,
        expect.any(Function)
      )
    );
    scopes.set(first.sender, { workspaceId: WORKSPACE, chat });
    started.resolve();
    await expect(status).resolves.toBe("native-ready");
    await expect(shared).resolves.toBe("native-ready");
    await expect(ipc.status(first.event)).resolves.toBe("native-ready");
  });

  it("reports an unavailable native startup without falling back and can retry", async () => {
    const { first, scopes, chat } = setup();
    scopes.delete(first.sender);
    const ensure = vi.fn<(id: string) => Promise<void>>();
    ensure
      .mockRejectedValueOnce(new Error("private provider error"))
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        scopes.set(first.sender, { workspaceId: WORKSPACE, chat });
      });
    const ipc = new NativeChatIpc(
      ORIGIN,
      (sender) => scopes.get(sender) ?? null,
      {
        admits: () => true,
        ensure,
      }
    );
    await expect(ipc.status(first.event, true)).resolves.toBe(
      "native-unavailable"
    );
    await expect(ipc.status(first.event, true)).resolves.toBe(
      "native-unavailable"
    );
    await expect(ipc.status(first.event, true)).resolves.toBe("native-ready");
  });

  it.each([
    ["native_provider_byok_key_missing", "native-provider-key-required"],
    ["native_chat_profile_unavailable", "native-provider-model-unavailable"],
    ["native_chat_profile_changed", "native-provider-model-unavailable"],
    ["native_provider_model_unavailable", "native-provider-model-unavailable"],
    ["native_hooks_review_required", "native-hooks-review-required"],
    ["config_toml_invalid", "native-configuration-invalid"],
    [
      "config_invalid_value_model_auto_compact_token_limit",
      "native-configuration-invalid",
    ],
    [
      "native_hooks_configuration_invalid",
      "native-hooks-configuration-invalid",
    ],
    [
      "native_provider_endpoint_https_required",
      "native-provider-endpoint-https-required",
    ],
    [
      "native_provider_endpoint_not_approved",
      "native-provider-endpoint-approval-required",
    ],
    ["native_workspace_capacity_reached", "native-workspace-capacity"],
    ["native_provider_byok_key_missing: private details", "native-unavailable"],
    ["gateway_grant_unavailable", "native-unavailable"],
  ])("returns a bounded recovery state for %s", async (message, readiness) => {
    const { first } = setup();
    const ipc = new NativeChatIpc(ORIGIN, () => null, {
      admits: (sender) => sender === first.sender,
      ensure: () => Promise.reject(new Error(message)),
    });
    await expect(ipc.status(first.event, true)).resolves.toBe(readiness);
  });

  it("allows explicit connection selection after unavailable Gateway access without starting the default again", async () => {
    const { first, chat } = setup();
    const id = "a".repeat(64);
    let selected = false;
    const account = new DesktopAccountSession({
      base_url: ORIGIN,
      fetch: async () =>
        Response.json({ error: { code: "not_configured" } }, { status: 503 }),
    });
    const ensure = vi.fn<() => Promise<void>>(async () =>
      account.withGatewayGrant(undefined, () => {})
    );
    const list = async () => ({ choices: [], saved: [] });
    const select = vi.fn<
      (
        workspace: string,
        selection: NativeChatProfileSelection,
        requireCurrent: () => void
      ) => Promise<void>
    >(
      async (
        _workspace: string,
        selection: NativeChatProfileSelection,
        requireCurrent: () => void
      ) => {
        requireCurrent();
        expect(selection).toEqual({ kind: "saved", id });
        selected = true;
      }
    );
    const ipc = new NativeChatIpc(
      ORIGIN,
      (_sender, workspaceId, profile) =>
        selected && profile === id ? { workspaceId, chat } : null,
      { admits: () => true, ensure },
      undefined,
      undefined,
      { list, select }
    );
    await expect(ipc.status(first.event, true)).resolves.toBe(
      "native-gateway-unavailable"
    );
    await expect(ipc.profiles(first.event)).resolves.toEqual({
      choices: [],
      saved: [],
      active: null,
    });
    select.mockRejectedValueOnce(new Error("native_hooks_review_required"));
    await expect(
      ipc.startWorkspaceChat(first.event, { kind: "saved", id })
    ).resolves.toEqual({ readiness: "native-hooks-review-required" });
    await ipc.selectProfile(first.event, { kind: "saved", id });
    await expect(ipc.status(first.event, true)).resolves.toBe("native-ready");
    await expect(ipc.profiles(first.event)).resolves.toMatchObject({
      active: id,
    });
    await expect(ipc.create(first.event)).resolves.toMatchObject({
      sessionId: expect.any(String),
    });
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("continues with a saved provider key when the default Gateway cannot start", async () => {
    const { first, chat } = setup();
    const id = "b".repeat(64);
    let selected: NativeChatProfileSelection | undefined;
    const account = new DesktopAccountSession({
      base_url: ORIGIN,
      fetch: async () =>
        Response.json({ error: { code: "not_configured" } }, { status: 503 }),
    });
    const ensure = vi.fn<() => Promise<void>>(async () =>
      account.withGatewayGrant(undefined, () => {})
    );
    const ipc = new NativeChatIpc(
      ORIGIN,
      (_sender, workspaceId, profile) =>
        selected && profile === id ? { workspaceId, chat } : null,
      { admits: () => true, ensure },
      undefined,
      undefined,
      {
        list: async () => ({ choices: [], saved: [] }),
        select: async (_workspace, selection, requireCurrent) => {
          requireCurrent();
          selected = selection;
        },
        fallback: async () => id,
      }
    );
    await expect(ipc.status(first.event, true)).resolves.toBe("native-ready");
    expect(selected).toEqual({ kind: "new", id });
    await expect(ipc.profiles(first.event)).resolves.toMatchObject({
      active: id,
    });
  });

  it("reattaches a chat after its Welcome subscription worker retires and waits for an explicit replacement", async () => {
    const { first, chat } = setup();
    const original = "a".repeat(64);
    const replacement = "b".repeat(64);
    const modelId = "openai/gpt-6.2-sol";
    let active: string | null | undefined;
    let worker = chat;
    let offers = [original];
    const ensure = vi.fn<() => Promise<void>>(async () => {
      active = null;
      worker = { ...chat };
    });
    const select = vi.fn<NativeChatProfileOwner["select"]>(
      async (_, choice, check) => {
        check();
        if (choice.kind === "default")
          throw new Error("unexpected fixture selection");
        if (!offers.includes(choice.id))
          throw new Error("native_chat_profile_changed");
        active = choice.id;
        worker = { ...chat };
      }
    );
    const profile = (id: string) => ({
      id,
      model: "GPT-6.2 Sol",
      connection: "ChatGPT Subscription",
      subscriptionModelId: modelId,
    });
    const ipc = new NativeChatIpc(
      ORIGIN,
      (_, workspaceId, id) =>
        active !== undefined && (id ?? null) === active
          ? { workspaceId, chat: worker, profileId: active }
          : null,
      { admits: () => true, ensure },
      undefined,
      undefined,
      {
        select,
        list: async () => ({
          choices: offers.map(profile),
          saved: [
            {
              ...profile(original),
              available: offers.includes(original),
              ...(offers.includes(replacement) && {
                subscriptionIssue: "unverifiedAccount",
                currentSubscriptionProfileId: replacement,
              }),
            },
          ],
        }),
      }
    );
    await expect(
      ipc.startWorkspaceChat(first.event, { kind: "new", id: original })
    ).resolves.toEqual({
      readiness: "native-ready",
      selectedProfileId: original,
    });
    const oldAttachment = await ipc.load(first.event, "existing");

    // The browser returned a new connection and Main drained the old worker.
    active = undefined;
    offers = [replacement];
    await expect(ipc.status(first.event, true)).resolves.toBe("native-ready");
    expect(ensure).toHaveBeenCalledOnce();
    expect((await ipc.profiles(first.event))?.saved[0]).toMatchObject({
      id: original,
      available: false,
      subscriptionIssue: "unverifiedAccount",
    });
    expect(select.mock.calls.map(([, choice]) => choice)).toEqual([
      { kind: "new", id: original },
      { kind: "saved", id: original },
    ]);
    const attached = await ipc.load(first.event, "existing");
    expect(attached.sessionId).toBe(oldAttachment.sessionId);
    expect(attached.attachmentId).not.toBe(oldAttachment.attachmentId);

    await ipc.selectProfile(first.event, { kind: "new", id: replacement });
    expect((await ipc.profiles(first.event))?.active).toBe(replacement);
    expect((await ipc.load(first.event, "existing")).sessionId).toBe(
      oldAttachment.sessionId
    );
  });

  it("reports an unavailable default only when no saved provider key can start", async () => {
    const { first } = setup();
    const account = new DesktopAccountSession({
      base_url: ORIGIN,
      fetch: async () =>
        Response.json({ error: { code: "not_configured" } }, { status: 503 }),
    });
    const select = vi.fn<() => Promise<void>>(async () => {});
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      {
        admits: () => true,
        ensure: async () => account.withGatewayGrant(undefined, () => {}),
      },
      undefined,
      undefined,
      {
        list: async () => ({ choices: [], saved: [] }),
        select,
        fallback: async () => null,
      }
    );
    await expect(ipc.status(first.event, true)).resolves.toBe(
      "native-gateway-unavailable"
    );
    expect(select).not.toHaveBeenCalled();
  });

  it("rejects a startup reply after navigation even if the frame returns to the same URL", async () => {
    const { first, scopes, chat } = setup();
    scopes.delete(first.sender);
    const started = Promise.withResolvers<void>();
    const ensure = vi.fn<(id: string) => Promise<void>>(() => started.promise);
    const ipc = new NativeChatIpc(
      ORIGIN,
      (sender) => scopes.get(sender) ?? null,
      {
        admits: () => true,
        ensure,
      }
    );
    const old = ipc.status(first.event, true);
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    first.contents.emit("did-navigate-in-page", {}, WORKSPACE_URL, true);
    scopes.set(first.sender, { workspaceId: WORKSPACE, chat });
    started.resolve();
    await expect(old).rejects.toThrow("native_chat_scope_changed");
    await expect(ipc.status(first.event)).resolves.toBe("native-ready");
  });

  it("waits for a warm workspace replacement before reporting the surviving owner ready in another window", async () => {
    const { first, second, scopes, chat } = setup();
    const survivingProfile = "a".repeat(64);
    scopes.set(second.sender, {
      workspaceId: WORKSPACE,
      chat,
      profileId: survivingProfile,
    });
    const replacing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const ensure = vi.fn<() => Promise<void>>();
    const ipc = new NativeChatIpc(
      ORIGIN,
      (sender, _, profile) => (profile ? null : (scopes.get(sender) ?? null)),
      { admits: () => true, ensure },
      undefined,
      undefined,
      {
        list: async () => ({ choices: [], saved: [] }),
        select: async (_, __, check) => {
          replacing.resolve();
          await release.promise;
          check();
        },
      }
    );
    const saved = await ipc.load(second.event, "existing");
    const replacement = ipc
      .selectProfile(first.event, { kind: "new", id: "f".repeat(64) })
      .catch((error: unknown) => error);
    await replacing.promise;
    try {
      expect(await ipc.status(second.event)).toBe("native-starting");
      const ready = vi.fn<() => void>();
      const opening = ipc.startWorkspaceChat(second.event).then((result) => {
        ready();
        return result;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ready).not.toHaveBeenCalled();
      first.contents.emit("did-start-navigation", { isMainFrame: true });
      release.resolve();
      expect(await replacement).toMatchObject({
        message: "native_chat_scope_changed",
      });
      await expect(opening).resolves.toEqual({
        readiness: "native-ready",
        selectedProfileId: survivingProfile,
      });
      expect(
        (await ipc.observe(second.event, saved.attachmentId)).snapshot.sessionId
      ).toBe("existing");
      expect(ensure).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
  });

  it.each(["current", "legacy"] as const)(
    "opens the returning workspace with the %s bridge and sends Welcome once while the old fallback drains",
    async (version) => {
      // The hosted renderer ships as a separate TypeScript project.
      const renderer = path.resolve(
        import.meta.dirname,
        "../../../editor/lib/agent-chat/native-chat-controller.ts"
      );
      const { NativeChatController } = await import(renderer);
      const { first, chat } = setup();
      const { event } = first;
      const workspace = { id: WORKSPACE, root: "/project" };
      const fallback = "a".repeat(64);
      const preferred = "b".repeat(64);
      const fallbackStarted = Promise.withResolvers<void>();
      const finishFallback = Promise.withResolvers<void>();
      const committed: string[] = [];
      const worker = Object.assign(chat, {
        connected: true,
        close: async () => {},
      }) as NativeAgentChat;
      const owners = new NativeWorkspaceAgents(
        {
          startWorkspace: async (_, __, id) => {
            if (id === fallback) {
              fallbackStarted.resolve();
              await finishFallback.promise;
            }
            return { chat: worker, stateDirectory: "/state" };
          },
        },
        async () => {
          throw new DesktopGatewayGrantUnavailable();
        }
      );
      const ipc = new NativeChatIpc(
        ORIGIN,
        (_, id, profile) => owners.current(id, profile),
        {
          admits: () => true,
          ensure: async (_, check) => {
            await owners.open(workspace, undefined, check);
          },
        },
        undefined,
        undefined,
        {
          list: async () => ({ choices: [], saved: [] }),
          fallback: async () => fallback,
          select: async (_, selection, check) => {
            if (selection.kind === "default")
              throw new Error("expected a profile");
            const { id } = selection;
            await owners.open(workspace, {
              id,
              prepare: async () => ({
                launch: {
                  resourcesPath: "/resources",
                  provider: "openai-compatible",
                  endpoint: "http://127.0.0.1/v1",
                  model: "fixture",
                },
              }),
              admit: check,
              commit: async () => {
                committed.push(id);
              },
            });
          },
        }
      );
      const old = ipc.status(event, true).catch((error: unknown) => error);
      await fallbackStarted.promise;
      first.contents.emit("did-start-navigation", { isMainFrame: true });
      const submit = vi.spyOn(chat, "submit");
      vi.spyOn(chat, "list").mockResolvedValue({
        sessionIds: ["existing"],
        nextCursor: null,
      });
      const preferredRequested = Promise.withResolvers<void>();
      const bridge: DesktopNativeChat = {
        status: (start) => ipc.status(event, start),
        ...(version === "current" && {
          startWorkspaceChat: (selection?: NativeChatProfileSelection) => {
            preferredRequested.resolve();
            return ipc.startWorkspaceChat(event, selection);
          },
        }),
        profiles: () => ipc.profiles(event),
        selectProfile: (selection) => {
          preferredRequested.resolve();
          return ipc.selectProfile(event, selection);
        },
        list: (cursor) => ipc.list(event, cursor),
        create: () => ipc.create(event),
        load: (id) => ipc.load(event, id),
        detach: async (id) => ipc.detach(event, id),
        submit: (...args) => ipc.submit(event, ...args),
        inputReceipt: (id, input) => ipc.inputReceipt(event, id, input),
        observe: (id) => ipc.observe(event, id),
        transcript: (id) => ipc.transcript(event, id),
        control: (id, input) => ipc.control(event, id, input),
        subscribe: async (id) => {
          const subscription = randomUUID();
          ipc.subscribe(event, id, subscription);
          return subscription;
        },
        unsubscribe: async (id) => ipc.unsubscribe(event, id),
        takeNotificationFocus: async () => null,
      };
      const readiness = Promise.withResolvers<NativeChatReadiness | null>();
      const stop = NativeChatController.watchReadiness(
        bridge,
        (value: NativeChatReadiness | null) => {
          if (value !== "native-starting") readiness.resolve(value);
        },
        { kind: "new", id: preferred }
      );
      const controller = new NativeChatController(bridge);
      try {
        await preferredRequested.promise;
        // Run both visits' pending startup microtasks before releasing the old worker.
        await new Promise<void>((resolve) => setImmediate(resolve));
        finishFallback.resolve();
        expect(await old).toMatchObject({
          message: "native_chat_scope_changed",
        });
        expect(await readiness.promise).toBe("native-ready");
        expect(committed).toEqual([preferred]);
        await expect(bridge.list()).resolves.toMatchObject({
          sessionIds: ["existing"],
        });
        const take = vi.fn<() => { text: string }>(() => ({
          text: "From Welcome",
        }));
        await expect(controller.startChat(preferred, take)).resolves.toBeNull();
        expect(take).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(submit.mock.calls[0][2]).toBe("From Welcome");
      } finally {
        finishFallback.resolve();
        stop();
        controller.disconnect();
        await owners.close();
      }
    }
  );

  it("lists without attaching and drops replies after the admitted frame changes", async () => {
    const { ipc, first, chat, scopes } = setup();
    const load = vi.spyOn(chat, "load");
    const page = { sessionIds: ["saved-chat"], nextCursor: "opaque-page" };
    const list = vi.spyOn(chat, "list").mockResolvedValue(page);
    await expect(ipc.list(first.event)).resolves.toEqual(page);
    expect(load).not.toHaveBeenCalled();

    const pending = Promise.withResolvers<typeof page>();
    list.mockReturnValueOnce(pending.promise);
    const listing = ipc.list(first.event, page.nextCursor);
    await expect(ipc.list(first.event)).rejects.toThrow(
      "native_chat_catalog_busy"
    );
    expect(list).toHaveBeenLastCalledWith(page.nextCursor);

    first.contents.emit("did-start-navigation", { isMainFrame: true });
    pending.resolve(page);
    await expect(listing).rejects.toThrow("native_chat_attachment_unavailable");
    scopes.set(first.sender, { workspaceId: "other-workspace", chat });
    await expect(ipc.list(first.event)).rejects.toThrow(
      "native_chat_unavailable"
    );
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("requires a current main frame and main-owned workspace with separate sender handles", async () => {
    const { ipc, first, second } = setup();
    await expect(ipc.status(first.event)).resolves.toBe("native-ready");
    first.setLoading(true);
    await expect(ipc.create(first.event)).rejects.toThrow(
      "native_chat_unavailable"
    );
    first.setLoading(false);
    await expect(
      ipc.status({
        ...first.event,
        senderFrame: { ...first.frame },
      } as unknown as IpcMainInvokeEvent)
    ).rejects.toThrow("native_chat_scope_changed");
    const one = await ipc.create(first.event);
    const iframe = {
      ...first.event,
      senderFrame: { ...first.frame },
    } as unknown as IpcMainInvokeEvent;
    await expect(ipc.create(iframe)).rejects.toThrow("native_chat_unavailable");
    expect(
      (await ipc.observe(first.event, one.attachmentId)).snapshot.sessionId
    ).toBe(one.sessionId);
    const two = await ipc.load(second.event, one.sessionId);
    expect(two.attachmentId).not.toBe(one.attachmentId);
    await expect(ipc.observe(second.event, one.attachmentId)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );
    first.frame.url = `${ORIGIN}/desktop/workspace?id=other`;
    await expect(ipc.status(first.event)).resolves.toBe("native-unavailable");
    await expect(ipc.observe(first.event, one.attachmentId)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    first.frame.url = `${WORKSPACE_URL}&id=other`;
    await expect(ipc.create(first.event)).rejects.toThrow(
      "native_chat_unavailable"
    );
    first.frame.url = WORKSPACE_URL.replace(ORIGIN, "https://other.invalid");
    await expect(ipc.status(first.event)).rejects.toThrow(
      "native_chat_scope_changed"
    );
  });

  it("keeps the exact observed control basis and rejects a copied observation from a different attachment", async () => {
    const { ipc, first, advance } = setup();
    const one = await ipc.create(first.event);
    const two = await ipc.create(first.event);
    const observed = await ipc.observe(first.event, one.attachmentId);
    expect(
      (await ipc.observe(first.event, one.attachmentId)).observationId
    ).toBe(observed.observationId);
    advance();
    const later = await ipc.observe(first.event, one.attachmentId);
    expect(later.observationId).not.toBe(observed.observationId);
    const control = {
      action: "pause",
      requestId: "pause-1",
      observationId: observed.observationId,
    };
    await expect(
      ipc.control(first.event, two.attachmentId, control)
    ).rejects.toThrow("native_chat_observation_unavailable");
    const result = await ipc.control(first.event, one.attachmentId, control);
    expect(result).toEqual({
      action: "pause",
      receipt: {
        sessionId: one.sessionId,
        turnId: "turn",
        requestId: "pause-1",
        sessionRevision: observed.snapshot.sessionRevision,
        journalPosition: 1,
      },
    });
  });

  it.each(["new document", "same document"] as const)(
    "releases only the leaving chat surface on %s navigation to Welcome",
    async (navigation) => {
      const { ipc, first, second, listeners, emit, chat } = setup();
      const pause = vi.spyOn(chat, "pause");
      const one = await ipc.create(first.event);
      const two = await ipc.create(second.event);
      const subscriptionId = randomUUID();
      ipc.subscribe(first.event, one.attachmentId, subscriptionId);
      ipc.subscribe(second.event, two.attachmentId, randomUUID());
      emit(one.sessionId, UPDATE);
      expect(first.frame.send).toHaveBeenCalledWith(
        IPC_CHANNELS.NATIVE_CHAT_UPDATE,
        {
          subscriptionId,
          attachmentId: one.attachmentId,
          update: UPDATE,
        }
      );
      expect(second.frame.send).not.toHaveBeenCalled();
      first.contents.emit("did-start-navigation", { isMainFrame: false });
      emit(one.sessionId, { kind: "resync" });
      expect(first.frame.send).toHaveBeenCalledTimes(2);
      const isSameDocument = navigation === "same document";
      const welcome = `${ORIGIN}/desktop/welcome`;
      first.contents.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument,
        url: welcome,
      });
      first.frame.url = welcome;
      if (isSameDocument)
        first.contents.emit("did-navigate-in-page", {}, welcome, true);
      else first.contents.emit("did-navigate", {}, welcome);
      expect(listeners.get(one.sessionId)?.size).toBe(0);
      emit(one.sessionId, UPDATE);
      expect(first.frame.send).toHaveBeenCalledTimes(2);
      await expect(ipc.observe(first.event, one.attachmentId)).rejects.toThrow(
        "native_chat_attachment_unavailable"
      );
      expect(pause).not.toHaveBeenCalled();
      expect(listeners.get(two.sessionId)?.size).toBe(1);
    }
  );

  it("rejects a late observation after navigation and closes a stream at its delivery bound", async () => {
    const { ipc, first, chat, emit, listeners } = setup();
    const one = await ipc.create(first.event);
    const observe = chat.observe.bind(chat);
    let finish: ((value: NativeChatSnapshot) => void) | undefined;
    const late = vi.spyOn(chat, "observe").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const pending = ipc.observe(first.event, one.attachmentId);
    first.contents.emit("did-navigate-in-page", {}, WORKSPACE_URL, true);
    finish!(await observe({ id: one.sessionId }));
    await expect(pending).rejects.toThrow("native_chat_attachment_unavailable");
    expect(late).toHaveBeenCalledOnce();
    const current = await ipc.load(first.event, one.sessionId);
    const subscriptionId = randomUUID();
    ipc.subscribe(first.event, current.attachmentId, subscriptionId);
    emit(one.sessionId, { ...UPDATE, text: "x".repeat(8193) });
    expect(first.frame.send).not.toHaveBeenCalled();
    for (let i = 0; i < 129; i++)
      emit(one.sessionId, { ...UPDATE, text: "x".repeat(8192) });
    expect(first.frame.send).toHaveBeenLastCalledWith(
      IPC_CHANNELS.NATIVE_CHAT_UPDATE,
      {
        subscriptionId,
        attachmentId: current.attachmentId,
        update: { kind: "closed", reason: "delivery_limit" },
      }
    );
    expect(listeners.get(one.sessionId)?.size).toBe(0);
  });

  it("binds a compaction admission to the sending frame and its attachment lifetime", async () => {
    const { ipc, first, second, chat } = setup();
    const source = await ipc.create(first.event);
    const requestId = randomUUID();
    await expect(
      ipc.startCompaction(first.event, source.attachmentId, requestId)
    ).rejects.toThrow("native_chat_command_unavailable");

    const reply =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<typeof chat.startCompaction>>>
      >();
    const start = vi.fn<NonNullable<typeof chat.startCompaction>>(
      async (_session, _id, check) => {
        check();
        return reply.promise;
      }
    );
    chat.startCompaction = start;
    await expect(
      ipc.startCompaction(second.event, source.attachmentId, requestId)
    ).rejects.toThrow("native_chat_attachment_unavailable");
    await expect(
      ipc.startCompaction(first.event, source.attachmentId, "invalid")
    ).rejects.toThrow("native_chat_command_invalid");
    expect(start).not.toHaveBeenCalled();

    const pending = ipc.startCompaction(
      first.event,
      source.attachmentId,
      requestId
    );
    expect(start).toHaveBeenCalledExactlyOnceWith(
      { id: source.sessionId },
      requestId,
      expect.any(Function)
    );
    ipc.detach(first.event, source.attachmentId);
    reply.resolve({
      requestId,
      status: "admitted",
      turnId: "compact/observed",
    });
    await expect(pending).rejects.toThrow("native_chat_command_unverified");
  });

  it("registers each native chat invoke through the guarded IPC entrypoint", () => {
    const handlers = fs.readFileSync(
      new URL("./ipc-handlers.ts", import.meta.url),
      "utf8"
    );
    for (const key of Object.keys(IPC_CHANNELS).filter(
      (key) =>
        (key.startsWith("NATIVE_CHAT_") || key.startsWith("WELCOME_CHAT_")) &&
        key !== "NATIVE_CHAT_UPDATE" &&
        key !== "NATIVE_CHAT_WINDOW_STATE_CHANGED" &&
        key !== "NATIVE_CHAT_EDITOR_SURFACE_OPEN" &&
        key !== "NATIVE_CHAT_EDITOR_SVG_TEXT" &&
        key !== "NATIVE_CHAT_EDITOR_SVG_SELECTION"
    )) {
      expect(handlers).toMatch(
        new RegExp(`guarded\\(\\s*IPC_CHANNELS\\.${key}\\b`)
      );
      expect(handlers).not.toMatch(
        new RegExp(`ipcMain.handle\\(\\s*IPC_CHANNELS\\.${key}\\b`)
      );
    }
  });
});

describe("Welcome connection choices", () => {
  const WELCOME_URL = `${ORIGIN}/desktop/welcome`;
  const CHOICE = {
    id: "f".repeat(64),
    connection: "OpenRouter",
    model: "Fixture",
  };

  function welcomeIpc(
    welcome: () => Promise<{ choices: (typeof CHOICE)[] }>,
    disabled = false
  ) {
    const list = vi.fn<() => Promise<never>>();
    const select = vi.fn<() => Promise<void>>(async () => {});
    const ensure = vi.fn<() => Promise<void>>(async () => {});
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      { admits: () => true, ensure },
      undefined,
      undefined,
      { list, select, welcome },
      undefined,
      disabled
    );
    return { ipc, list, select, ensure };
  }

  it("lists choices for the Welcome frame without starting or selecting anything", async () => {
    const welcome = vi.fn<() => Promise<{ choices: (typeof CHOICE)[] }>>(
      async () => ({ choices: [CHOICE] })
    );
    const { ipc, list, select, ensure } = welcomeIpc(welcome);
    const frame = windowAt(WELCOME_URL);
    await expect(ipc.welcomeProfiles(frame.event)).resolves.toEqual({
      active: null,
      saved: [],
      choices: [CHOICE],
    });
    expect(welcome).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });

  it("maps a recognized prior Home choice through the admitted frame without starting a worker", async () => {
    const oldProfileId = "a".repeat(64);
    const modelId = "fixture-model";
    const current = {
      ...CHOICE,
      connection: "ChatGPT Subscription",
      subscriptionModelId: modelId,
    };
    const saved = {
      ...current,
      id: oldProfileId,
      available: true,
      subscriptionPreferenceId: current.id,
    };
    const welcomeSaved = vi.fn<
      NonNullable<NativeChatProfileOwner["welcomeSaved"]>
    >(async () => saved);
    const select = vi.fn<NativeChatProfileOwner["select"]>();
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      undefined,
      undefined,
      undefined,
      {
        list: vi.fn<NativeChatProfileOwner["list"]>(),
        select,
        welcome: async () => ({ choices: [current] }),
        welcomeSaved,
      }
    );
    const { event } = windowAt(WELCOME_URL);
    const prior = { profileId: oldProfileId, modelId };
    await expect(ipc.welcomeProfiles(event, prior)).resolves.toEqual({
      active: null,
      choices: [current],
      saved: [saved],
    });
    await expect(
      ipc.welcomeProfiles(event, { ...prior, accountId: "private" })
    ).rejects.toThrow("native_chat_profiles_invalid");
    expect(welcomeSaved).toHaveBeenCalledExactlyOnceWith({
      connectionId: oldProfileId,
      model: modelId,
    });
    expect(select).not.toHaveBeenCalled();
  });

  it("keeps the normalized Home choice visible while signed out", async () => {
    const oldProfileId = "a".repeat(64);
    const modelId = "fixture-model";
    const preferred = {
      ...CHOICE,
      connection: "ChatGPT Subscription",
      subscriptionModelId: modelId,
      available: false,
      subscriptionIssue: "disconnected" as const,
    };
    const prior = {
      ...preferred,
      id: oldProfileId,
      subscriptionPreferenceId: preferred.id,
    };
    const select = vi.fn<NativeChatProfileOwner["select"]>();
    const ipc = new NativeChatIpc(
      ORIGIN,
      () => null,
      undefined,
      undefined,
      undefined,
      {
        list: vi.fn<NativeChatProfileOwner["list"]>(),
        select,
        welcome: async () => ({
          choices: [],
          subscriptionIssue: "disconnected" as const,
        }),
        welcomeSaved: async () => prior,
      }
    );

    await expect(
      ipc.welcomeProfiles(windowAt(WELCOME_URL).event, {
        profileId: oldProfileId,
        modelId,
      })
    ).resolves.toMatchObject({
      choices: [],
      saved: expect.arrayContaining([prior, preferred]),
    });
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    WORKSPACE_URL,
    `${ORIGIN}/desktop/welcome/extra`,
    `${ORIGIN}/desktop/settings`,
    "https://elsewhere.invalid/desktop/welcome",
  ])("refuses the choices outside the Welcome frame (%s)", async (url) => {
    const welcome = vi.fn<() => Promise<{ choices: (typeof CHOICE)[] }>>(
      async () => ({ choices: [CHOICE] })
    );
    const { ipc } = welcomeIpc(welcome);
    await expect(ipc.welcomeProfiles(windowAt(url).event)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    expect(welcome).not.toHaveBeenCalled();
  });

  it("refuses a subframe and a loading Welcome frame", async () => {
    const welcome = vi.fn<() => Promise<{ choices: (typeof CHOICE)[] }>>(
      async () => ({ choices: [CHOICE] })
    );
    const { ipc } = welcomeIpc(welcome);
    const frame = windowAt(WELCOME_URL);
    const subframe = {
      sender: frame.sender,
      senderFrame: { url: WELCOME_URL },
    } as unknown as IpcMainInvokeEvent;
    await expect(ipc.welcomeProfiles(subframe)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    frame.setLoading(true);
    await expect(ipc.welcomeProfiles(frame.event)).rejects.toThrow(
      "native_chat_scope_changed"
    );
    expect(welcome).not.toHaveBeenCalled();
  });

  it("drops a listing the Welcome frame navigated away from", async () => {
    const pending = Promise.withResolvers<{ choices: (typeof CHOICE)[] }>();
    const { ipc } = welcomeIpc(() => pending.promise);
    const frame = windowAt(WELCOME_URL);
    const listing = ipc.welcomeProfiles(frame.event);
    frame.contents.emit("did-start-navigation", { isMainFrame: true });
    pending.resolve({ choices: [CHOICE] });
    await expect(listing).rejects.toThrow("native_chat_scope_changed");
  });

  it("offers no choices when native chat is disabled", async () => {
    const welcome = vi.fn<() => Promise<{ choices: (typeof CHOICE)[] }>>(
      async () => ({ choices: [CHOICE] })
    );
    const { ipc } = welcomeIpc(welcome, true);
    await expect(
      ipc.welcomeProfiles(windowAt(WELCOME_URL).event)
    ).resolves.toBeNull();
    expect(welcome).not.toHaveBeenCalled();
  });
});

describe("Welcome Full access review", () => {
  const WELCOME_URL = `${ORIGIN}/desktop/welcome`;
  const PROFILE = "b".repeat(64);
  const CHOICE = {
    workspaceId: WORKSPACE,
    profileId: PROFILE,
    effort: "high",
  } as const;
  const DIRECTORY = { device: "1", inode: "2", birthTimeNs: "3" };
  const OFFER = {
    status: "available",
    speeds: ["fast"],
    webSearch: true,
  } as const;

  async function welcomePermissionSetup() {
    const directory = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "welcome-native-chat-")
    );
    const { chat } = setup();
    const window = windowAt(WELCOME_URL);
    const create = vi.fn<NonNullable<typeof chat.createSelected>>(
      async ({ sessionId }) => ({ id: sessionId })
    );
    const choose = vi.fn<NativeChatProfileOwner["select"]>(async () => {});
    const turnCapabilities = vi.fn<
      NonNullable<NativeChatProfileOwner["turnCapabilities"]>
    >(async () => OFFER);
    const ensure = vi.fn<(id: string, check?: () => void) => Promise<void>>(
      async () => {}
    );
    const resolveWorkspace = vi.fn<
      (id: string) => Promise<NativeWelcomeWorkspace>
    >(async (id) => ({
      workspaceId: id,
      workspaceName: "Example project",
      directoryIdentity: DIRECTORY,
    }));
    const setPermission = vi.fn<NonNullable<typeof chat.setPermissionMode>>(
      async (session, revision, _request, mode) => ({
        sessionId: session.id,
        revision: revision + 1,
        mode,
        available: ["restricted", "full_access"],
      })
    );
    const permissionMode = vi.fn<NonNullable<typeof chat.permissionMode>>(
      async (session) => ({
        sessionId: session.id,
        revision: 0,
        mode: "restricted",
        available: ["restricted", "full_access"],
      })
    );
    Object.assign(chat, {
      acceptsSelection: true,
      acceptsPermissionMode: true,
      acceptsTurnCapabilities: true,
      createSelected: create,
      setPermissionMode: setPermission,
      permissionMode,
    });
    const submit = vi.spyOn(chat, "submit");
    const query = vi.fn<NativeChatSelections.Options["query"]>(
      async () => ({})
    );
    const selections = await NativeChatSelections.open({
      userDataPath: directory,
      choice: async (_workspaceId, connectionId) => ({
        connectionId,
        model: connectionId === null ? "default-model" : "fixture-model",
      }),
      query,
    });
    const resolveChat = vi.fn<
      (
        _sender: unknown,
        workspaceId: string,
        profileId?: string
      ) => ActiveNativeChat | null
    >((_sender, workspaceId, profileId) => ({
      workspaceId,
      directoryIdentity: DIRECTORY,
      profileId: profileId ?? null,
      chat,
    }));
    const ipc = new NativeChatIpc(
      ORIGIN,
      resolveChat,
      { admits: () => true, ensure },
      undefined,
      undefined,
      {
        list: async () => ({ choices: [], saved: [] }),
        select: choose,
        turnCapabilities,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      selections,
      undefined,
      resolveWorkspace
    );
    return {
      ...window,
      chat,
      ipc,
      create,
      choose,
      resolveChat,
      turnCapabilities,
      selections,
      ensure,
      resolveWorkspace,
      setPermission,
      permissionMode,
      submit,
      query,
      directory,
    };
  }

  it("previews the exact new chat choice without creating or selecting a chat", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.resolveChat.mockReturnValue(null);
      await expect(
        f.ipc.welcomeTurnCapabilities(f.event, WORKSPACE, PROFILE)
      ).resolves.toEqual({
        profileId: PROFILE,
        modelId: "fixture-model",
        ...OFFER,
      });
      await expect(
        f.ipc.welcomeTurnCapabilities(f.event, WORKSPACE, null)
      ).resolves.toEqual({
        profileId: null,
        modelId: "default-model",
        ...OFFER,
      });
      expect(f.turnCapabilities.mock.calls).toEqual([
        [WORKSPACE, PROFILE, "fixture-model"],
        [WORKSPACE, null, "default-model"],
      ]);
      expect(f.ensure).not.toHaveBeenCalled();
      expect(f.choose).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect(fs.readdirSync(f.directory)).toEqual([]);
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("withholds newer turn options when the running worker cannot use them", async () => {
    const f = await welcomePermissionSetup();
    try {
      Object.assign(f.chat, { acceptsTurnCapabilities: false });
      await expect(
        f.ipc.welcomeTurnCapabilities(f.event, WORKSPACE, PROFILE)
      ).resolves.toEqual({
        profileId: PROFILE,
        modelId: "fixture-model",
        status: "unsupported",
        speeds: [],
        webSearch: false,
      });
      expect(f.turnCapabilities).not.toHaveBeenCalled();
      const review = await confirmedReview(f);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, {
          ...CHOICE,
          speed: "fast",
        })
      ).rejects.toThrow("native_chat_selection_unsupported");
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("rejects previews outside the exact Welcome frame and drops replaced destinations", async () => {
    const f = await welcomePermissionSetup();
    try {
      await expect(
        f.ipc.welcomeTurnCapabilities(
          windowAt(WORKSPACE_URL).event,
          WORKSPACE,
          PROFILE
        )
      ).rejects.toThrow("native_chat_scope_changed");
      await expect(
        f.ipc.welcomeTurnCapabilities(f.event, WORKSPACE, "forged-profile")
      ).rejects.toThrow("native_chat_selection_invalid");
      expect(f.resolveWorkspace).not.toHaveBeenCalled();
      f.resolveWorkspace
        .mockResolvedValueOnce({
          workspaceId: WORKSPACE,
          workspaceName: "Example project",
          directoryIdentity: DIRECTORY,
        })
        .mockResolvedValueOnce({
          workspaceId: WORKSPACE,
          workspaceName: "Example project",
          directoryIdentity: { ...DIRECTORY, inode: "changed" },
        });
      await expect(
        f.ipc.welcomeTurnCapabilities(f.event, WORKSPACE, PROFILE)
      ).resolves.toBeNull();
      const reply = Promise.withResolvers<typeof OFFER>();
      f.turnCapabilities.mockReturnValueOnce(reply.promise);
      const preview = f.ipc.welcomeTurnCapabilities(
        f.event,
        WORKSPACE,
        PROFILE
      );
      await vi.waitFor(() =>
        expect(f.turnCapabilities).toHaveBeenCalledTimes(2)
      );
      f.contents.emit("did-start-navigation", { isMainFrame: true });
      reply.resolve(OFFER);
      await expect(preview).rejects.toThrow("native_chat_scope_changed");
      expect(f.ensure).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("binds the Welcome automatic review choice to the reserved chat", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.permissionMode.mockImplementation(async (session) => ({
        sessionId: session.id,
        revision: 0,
        mode: "restricted",
        available: ["restricted", "approve_for_me", "full_access"],
      }));
      const review = await f.ipc.prepareWelcomePermission(
        f.event,
        WORKSPACE,
        "approve_for_me"
      );
      await f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, true);
      const { sessionId } = await f.ipc.startWelcomeFullAccess(
        f.event,
        review.reviewId,
        CHOICE
      );
      expect(f.setPermission).toHaveBeenCalledExactlyOnceWith(
        { id: sessionId },
        0,
        review.reviewId,
        "approve_for_me"
      );
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  async function confirmedReview(
    f: Awaited<ReturnType<typeof welcomePermissionSetup>>
  ) {
    const review = await f.ipc.prepareWelcomeFullAccess(f.event, WORKSPACE);
    await f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, true);
    return review;
  }

  function navigateWelcome(
    f: Awaited<ReturnType<typeof welcomePermissionSetup>>,
    url: string,
    isSameDocument: boolean
  ) {
    f.contents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument,
      url,
    });
    f.frame.url = url;
    if (isSameDocument) f.contents.emit("did-navigate-in-page", {}, url, true);
    else f.contents.emit("did-navigate", {}, url);
  }

  it("uses the original approved reservation across Welcome preset navigation", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.frame.url = `${WELCOME_URL}?onboardingWorkspace=${WORKSPACE}`;
      const originalUrl = f.frame.url;
      const review = await confirmedReview(f);
      navigateWelcome(f, `${originalUrl}&preset=workflows`, true);
      navigateWelcome(f, `${originalUrl}&preset=slides`, true);
      navigateWelcome(f, originalUrl, true);
      navigateWelcome(f, `${originalUrl}&preset=workflows`, true);
      expect(f.create).not.toHaveBeenCalled();

      const started = await f.ipc.startWelcomeFullAccess(
        f.event,
        review.reviewId,
        CHOICE
      );
      expect(f.setPermission).toHaveBeenCalledExactlyOnceWith(
        { id: started.sessionId },
        0,
        review.reviewId,
        "full_access"
      );
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it.each([
    [`${WELCOME_URL}?preset=workflows`, false],
    [`${WELCOME_URL}?preset=workflows&onboardingWorkspace=other`, true],
    [`${WELCOME_URL}?preset=workflows#changed`, true],
    [`${WELCOME_URL}?preset=workflows&preset=slides`, true],
    [WORKSPACE_URL, true],
  ])(
    "revokes the Welcome reservation on navigation to %s (same document: %s)",
    async (url, isSameDocument) => {
      const f = await welcomePermissionSetup();
      try {
        const review = await confirmedReview(f);
        navigateWelcome(f, url, isSameDocument);
        await expect(
          f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
        ).rejects.toThrow("native_chat_permission_mode_review_changed");
        expect(f.create).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
      }
    }
  );

  it("approves without creating a chat and starts once with the model, effort, and speed supplied at send time", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await f.ipc.prepareWelcomeFullAccess(f.event, WORKSPACE);
      expect(review).toEqual({
        reviewId: expect.any(String),
        workspaceName: "Example project",
        chatTitle: "New chat",
      });
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      await f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, true);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.choose).not.toHaveBeenCalled();
      expect(f.ensure).not.toHaveBeenCalled();
      expect(fs.readdirSync(f.directory)).toEqual([]);
      const longDraft = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.now() + 600_000);
      const result = await f.ipc
        .startWelcomeFullAccess(f.event, review.reviewId, {
          ...CHOICE,
          speed: "fast",
        })
        .finally(() => longDraft.mockRestore());
      expect(result).toEqual({
        sessionId: expect.any(String),
        profileId: PROFILE,
      });
      expect(f.choose).toHaveBeenCalledExactlyOnceWith(
        WORKSPACE,
        { kind: "new", id: PROFILE },
        expect.any(Function)
      );
      expect(f.create).toHaveBeenCalledExactlyOnceWith({
        sessionId: result!.sessionId,
        firstInputId: expect.any(String),
        requestId: expect.any(String),
        selection: {
          connectionId: PROFILE,
          model: "fixture-model",
          effort: "high",
          speed: "fast",
        },
      });
      expect(f.selections.readDefaults()).toEqual({
        connectionId: PROFILE,
        model: "fixture-model",
        effort: "high",
      });
      expect(f.setPermission).toHaveBeenCalledExactlyOnceWith(
        { id: result!.sessionId },
        0,
        expect.any(String),
        "full_access"
      );
      expect(f.submit).not.toHaveBeenCalled();
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      await expect(f.ipc.create(f.event)).rejects.toThrow(
        "native_chat_unavailable"
      );
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("does not let another window answer and consumes cancellation without creating a chat", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await f.ipc.prepareWelcomeFullAccess(f.event, WORKSPACE);
      await expect(
        f.ipc.answerWelcomeFullAccess(
          windowAt(WELCOME_URL).event,
          review.reviewId,
          true
        )
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      await expect(
        f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, false)
      ).resolves.toBeUndefined();
      await expect(
        f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, true)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      expect(f.choose).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("rejects another window's start and revokes a confirmed reservation when access returns to Default", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await confirmedReview(f);
      await expect(
        f.ipc.startWelcomeFullAccess(
          windowAt(WELCOME_URL).event,
          review.reviewId,
          CHOICE
        )
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      await f.ipc.answerWelcomeFullAccess(f.event, review.reviewId, false);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("consumes the confirmation if a different workspace tries to start", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await confirmedReview(f);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, {
          ...CHOICE,
          workspaceId: "other-workspace",
        })
      ).rejects.toThrow("native_chat_scope_changed");
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("refuses the review if the workspace directory changes", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await confirmedReview(f);
      f.resolveWorkspace.mockResolvedValueOnce({
        workspaceId: WORKSPACE,
        workspaceName: "Example project",
        directoryIdentity: { ...DIRECTORY, inode: "changed" },
      });
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_scope_changed");
      expect(f.choose).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it.each([
    { ...CHOICE, effort: "very-high" },
    { ...CHOICE, effort: undefined },
    { ...CHOICE, speed: "unknown" },
    { ...CHOICE, speed: undefined },
    { ...CHOICE, sessionId: "caller-supplied" },
    { ...CHOICE, workspaceId: "/arbitrary/path" },
  ])(
    "refuses malformed Welcome starts before looking up a workspace again",
    async (request) => {
      const f = await welcomePermissionSetup();
      try {
        const review = await confirmedReview(f);
        await expect(
          f.ipc.startWelcomeFullAccess(f.event, review.reviewId, request)
        ).rejects.toThrow(
          /native_chat_(permission_mode|effort|selection)_invalid/
        );
        expect(f.resolveWorkspace).toHaveBeenCalledOnce();
        expect(f.create).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
      }
    }
  );

  it("revokes an in-flight start on navigation", async () => {
    const f = await welcomePermissionSetup();
    try {
      const review = await confirmedReview(f);
      const ready = Promise.withResolvers<void>();
      f.ensure.mockReturnValueOnce(ready.promise);
      const answer = f.ipc.startWelcomeFullAccess(f.event, review.reviewId, {
        ...CHOICE,
        profileId: null,
      });
      await vi.waitFor(() => expect(f.ensure).toHaveBeenCalledOnce());
      f.contents.emit("did-start-navigation", { isMainFrame: true });
      ready.resolve();
      await expect(answer).rejects.toThrow(
        "native_chat_permission_mode_review_changed"
      );
      expect(f.create).not.toHaveBeenCalled();
      expect(f.setPermission).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("retires an unverified creation without applying permission or resending", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.create.mockRejectedValueOnce(new Error("native_agent_request_timeout"));
      const review = await confirmedReview(f);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_agent_request_timeout");
      const [{ sessionId, requestId }] = f.create.mock.calls[0];
      expect(f.query).toHaveBeenCalledExactlyOnceWith(
        WORKSPACE,
        sessionId,
        "ack",
        { operationId: requestId }
      );
      expect(f.setPermission).not.toHaveBeenCalled();
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("recovers an unverified grant on the original Welcome chat", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.setPermission.mockRejectedValueOnce(
        new Error("native_agent_request_timeout")
      );
      const review = await confirmedReview(f);
      const choice = { ...CHOICE, speed: "fast" } as const;
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, choice)
      ).rejects.toThrow("native_chat_permission_mode_unverified");
      const [{ sessionId }] = f.create.mock.calls[0];
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, {
          ...choice,
          effort: "low",
        })
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, {
          ...choice,
          speed: "ultrafast",
        })
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      f.permissionMode.mockResolvedValueOnce({
        sessionId,
        revision: 1,
        mode: "full_access",
        available: ["restricted", "full_access"],
      });
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, choice)
      ).resolves.toEqual({ sessionId, profileId: PROFILE });
      expect(f.create).toHaveBeenCalledOnce();
      expect(f.setPermission.mock.calls).toEqual([
        [{ id: sessionId }, 0, review.reviewId, "full_access"],
        [{ id: sessionId }, 0, review.reviewId, "full_access"],
      ]);
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("revokes permission reconciliation when the Welcome frame navigates", async () => {
    const f = await welcomePermissionSetup();
    try {
      f.setPermission.mockRejectedValueOnce(
        new Error("native_agent_request_timeout")
      );
      const review = await confirmedReview(f);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_unverified");
      f.contents.emit("did-navigate-in-page", {}, WELCOME_URL, true);
      await expect(
        f.ipc.startWelcomeFullAccess(f.event, review.reviewId, CHOICE)
      ).rejects.toThrow("native_chat_permission_mode_review_changed");
      expect(f.setPermission).toHaveBeenCalledOnce();
      expect(f.create).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it("rechecks the original review after finalizing the blank chat", async () => {
    const f = await welcomePermissionSetup();
    const finalizing = Promise.withResolvers<unknown>();
    try {
      const review = await confirmedReview(f);
      f.query.mockReturnValueOnce(finalizing.promise);
      const answer = f.ipc.startWelcomeFullAccess(
        f.event,
        review.reviewId,
        CHOICE
      );
      await vi.waitFor(() => expect(f.query).toHaveBeenCalledOnce());
      f.contents.emit("did-start-navigation", { isMainFrame: true });
      finalizing.resolve(null);
      await expect(answer).rejects.toThrow(
        "native_chat_permission_mode_review_changed"
      );
      expect(f.create).toHaveBeenCalledOnce();
      expect(f.setPermission).not.toHaveBeenCalled();
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      finalizing.resolve(null);
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  });
});

describe("background processes", () => {
  const PROCESS = {
    processId: 3,
    command: "pnpm dev",
    cwd: "/fixture/workspace",
    terminal: true,
    startedAt: 1_700_000_000_000,
    state: "running",
    exitCode: null,
  } as const;

  function processSetup(accepts = true) {
    const f = setup();
    const list = vi.fn<
      NonNullable<ActiveNativeChat["chat"]["listBackgroundProcesses"]>
    >(async () => [PROCESS]);
    const stop = vi.fn<
      NonNullable<ActiveNativeChat["chat"]["stopBackgroundProcesses"]>
    >(async (_session, ids) => (Array.isArray(ids) ? ids : [3]));
    Object.defineProperty(f.chat, "acceptsBackgroundProcesses", {
      value: accepts,
    });
    f.chat.listBackgroundProcesses = list;
    f.chat.stopBackgroundProcesses = stop;
    return { ...f, list, stop };
  }

  it("lists and stops processes only for an attachment the current frame owns", async () => {
    const { ipc, first, second, list, stop } = processSetup();
    expect(ipc.acceptsBackgroundProcesses(first.event)).toBe(true);
    const attachment = await ipc.create(first.event);
    const id = attachment.attachmentId;
    await expect(ipc.backgroundProcesses(second.event, id)).rejects.toThrow(
      "native_chat_attachment_unavailable"
    );
    await expect(
      ipc.stopBackgroundProcesses(second.event, id, [3])
    ).rejects.toThrow("native_chat_attachment_unavailable");
    expect(list).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await ipc.backgroundProcesses(first.event, id)).toEqual([PROCESS]);
    expect(list.mock.calls[0]?.[0]).toEqual({ id: attachment.sessionId });
    expect(await ipc.stopBackgroundProcesses(first.event, id, [3])).toEqual([
      3,
    ]);
    expect(stop).toHaveBeenLastCalledWith({ id: attachment.sessionId }, [3]);
    await ipc.stopBackgroundProcesses(first.event, id);
    expect(stop).toHaveBeenLastCalledWith(
      { id: attachment.sessionId },
      undefined
    );
  });

  it("reports the capability only when the chat negotiated it", () => {
    const { ipc, first } = processSetup(false);
    expect(ipc.acceptsBackgroundProcesses(first.event)).toBe(false);
  });

  it("forwards the live process list to the subscribed frame", async () => {
    const { ipc, first, second, emit } = processSetup();
    const attachment = await ipc.create(first.event);
    const subscriptionId = randomUUID();
    ipc.subscribe(first.event, attachment.attachmentId, subscriptionId);
    const update = { kind: "processes", processes: [PROCESS] } as const;
    emit(attachment.sessionId, update);
    expect(first.frame.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.NATIVE_CHAT_UPDATE,
      { subscriptionId, attachmentId: attachment.attachmentId, update }
    );
    expect(second.frame.send).not.toHaveBeenCalled();
  });

  it("stops a chat's processes when its window closes, not when it switches chats", async () => {
    const { ipc, first, second, stop } = processSetup();
    const one = await ipc.create(first.event);
    ipc.detach(first.event, one.attachmentId);
    const two = await ipc.create(first.event);
    const side = await ipc.openSideChat(first.event, two.attachmentId);
    // Switching chats keeps processes running.
    expect(stop).not.toHaveBeenCalled();
    // Another window still shows the second chat.
    await ipc.load(second.event, two.sessionId);
    first.contents.emit("destroyed");
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    const stopped = stop.mock.calls.map(([session]) => session.id);
    expect(stopped).toContain(one.sessionId);
    // A side chat is shown only by the window that opened it.
    expect(stopped).toContain(side.sessionId);
    expect(stopped).not.toContain(two.sessionId);
    // A closing window stops all of each chat's processes.
    expect(stop.mock.calls.every((call) => call.length === 1)).toBe(true);
    stop.mockClear();
    second.contents.emit("destroyed");
    await vi.waitFor(() =>
      expect(stop).toHaveBeenCalledExactlyOnceWith({ id: two.sessionId })
    );
  });

  it("keeps processes through a reload, navigation or renderer crash", async () => {
    const { ipc, first, stop } = processSetup();
    const chat = await ipc.create(first.event);
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    first.contents.emit("did-navigate");
    first.contents.emit("did-navigate-in-page", {}, first.frame.url, true);
    first.contents.emit("render-process-gone");
    // The released frame re-attaches in the same window.
    const again = await ipc.load(first.event, chat.sessionId);
    expect(again.sessionId).toBe(chat.sessionId);
    expect(stop).not.toHaveBeenCalled();
    first.contents.emit("destroyed");
    await vi.waitFor(() =>
      expect(stop).toHaveBeenCalledExactlyOnceWith({ id: chat.sessionId })
    );
  });

  it("does not stop processes when the frame's scope is replaced in place", async () => {
    const { ipc, first, stop, scopes, chat } = processSetup();
    await ipc.create(first.event);
    scopes.set(first.sender, { workspaceId: WORKSPACE, chat: { ...chat } });
    await expect(ipc.create(first.event)).resolves.toBeDefined();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("saved selection IPC", () => {
  const profile = "a".repeat(64);
  const state = (sessionId = "fork/0123456789abcdef0123456789abcdef") => ({
    target: { sessionId },
    revision: 2,
    selection: {
      profileId: profile,
      modelId: "model-a",
      effort: "high" as const,
    },
    available: true,
  });
  function owner(
    read = vi.fn<NativeChatSelections["read"]>(async () => state())
  ) {
    return {
      read,
      prepareInput: vi.fn<NativeChatSelections["prepareInput"]>(
        async (workspaceId, sessionId, revision, check) =>
          preparedTestSelection(
            await read(workspaceId, sessionId),
            revision,
            check
          )
      ),
      update: vi.fn<NativeChatSelections["update"]>(async () => state()),
      readDefaults: () => null,
      prepareCreation: vi.fn<NativeChatSelections["prepareCreation"]>(),
      finishCreation: vi.fn<NativeChatSelections["finishCreation"]>(),
    } as unknown as NativeChatSelections;
  }

  it("opens a draft only from the frame presenting that draft", async () => {
    const id = randomUUID();
    const draft = {
      draftId: id,
      checkpoint: { document: randomUUID(), attachment: null },
    };
    const selections = owner(
      vi.fn<NativeChatSelections["read"]>(async () => ({
        ...state(),
        target: { draftId: id },
      }))
    );
    const { first, second, ipc } = setup(
      undefined,
      undefined,
      undefined,
      undefined,
      selections
    );
    const open = vi.fn<
      (
        workspace: string,
        target: NativeChatWindowTarget,
        current: () => boolean
      ) => boolean
    >((_workspace, _target, current) => current());
    await ipc.selection(first.event, { draftId: id });
    await expect(
      ipc.openWindow(first.event, open, { ...draft, draftId: randomUUID() })
    ).rejects.toThrow("native_chat_window_unavailable");
    await expect(ipc.openWindow(second.event, open, draft)).rejects.toThrow(
      "native_chat_window_unavailable"
    );
    await ipc.openWindow(first.event, open, draft);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      { ...draft, profileId: profile },
      expect.any(Function)
    );
  });

  it.each([true, false])(
    "opens the saved selection without switching the workspace's live connection (target running: %s)",
    async (running) => {
      const selections = owner(
        vi.fn<NativeChatSelections["read"]>(async (_, sessionId) =>
          state(sessionId!)
        )
      );
      const select = vi.fn<NativeChatProfileOwner["select"]>();
      const { first, chat, scopes, routes, ipc } = setup(
        undefined,
        undefined,
        undefined,
        { list: vi.fn<NativeChatProfileOwner["list"]>(), select },
        selections
      );
      const active = "b".repeat(64);
      scopes.set(first.sender, {
        workspaceId: WORKSPACE,
        chat,
        profileId: active,
      });
      const saved = await ipc.load(first.event, "saved-chat");
      const target = { id: saved.sessionId };
      const load = vi
        .fn<ActiveNativeChat["chat"]["load"]>()
        .mockResolvedValue(target);
      const targetRoute = {
        workspaceId: WORKSPACE,
        chat: { ...chat, load },
        profileId: profile,
      };
      if (running) routes.set(profile, targetRoute);
      const open = vi.fn<
        (workspaceId: string, target: NativeChatWindowTarget) => boolean
      >(() => true);
      const opening = ipc.openWindow(first.event, open, saved.attachmentId);
      const result = await opening.catch((error: unknown) => error);
      expect(result).toEqual(
        running ? undefined : new Error("native_chat_window_unavailable")
      );
      expect(select).not.toHaveBeenCalled();
      expect(load.mock.calls).toEqual(running ? [[saved.sessionId]] : []);
      const opened = open.mock.calls[0]?.[1];
      expect(opened && "session" in opened ? opened.session : undefined).toBe(
        running ? target : undefined
      );
      ipc.setPresented(first.event, saved.attachmentId, true);
      expect(selections.read).toHaveBeenCalledExactlyOnceWith(
        WORKSPACE,
        saved.sessionId,
        undefined,
        expect.any(Function)
      );
    }
  );

  it("withdraws a chat window launch when the originating frame navigates during selection lookup", async () => {
    const read = vi.fn<NativeChatSelections["read"]>();
    const pending = Promise.withResolvers<NativeChatSelections.View>();
    read.mockReturnValue(pending.promise);
    const { first, ipc } = setup(
      undefined,
      undefined,
      undefined,
      undefined,
      owner(read)
    );
    const saved = await ipc.load(first.event, "saved-chat");
    const open = vi.fn<
      (workspaceId: string, target: NativeChatWindowTarget) => boolean
    >(() => true);
    const opening = ipc.openWindow(first.event, open, saved.attachmentId);
    expect(read).toHaveBeenCalledOnce();
    first.contents.emit("did-start-navigation", { isMainFrame: true });
    pending.resolve(state(saved.sessionId));
    await expect(opening).rejects.toThrow("native_chat_attachment_unavailable");
    expect(open).not.toHaveBeenCalled();
  });

  it("withdraws a chat window launch when the source stops presenting its attachment during popup loading", async () => {
    const { first, ipc } = setup();
    const saved = await ipc.load(first.event, "saved-chat");
    ipc.setPresented(first.event, saved.attachmentId, true);
    const loading = Promise.withResolvers<void>();
    const open = vi.fn<
      (
        id: string,
        target: NativeChatWindowTarget,
        current: () => boolean
      ) => Promise<boolean>
    >(async (_id, _target, current) => {
      expect(current()).toBe(true);
      await loading.promise;
      return current();
    });
    const opening = ipc.openWindow(first.event, open, saved.attachmentId);
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    ipc.setPresented(first.event, saved.attachmentId, false);
    loading.resolve();
    await expect(opening).rejects.toThrow("native_chat_window_unavailable");
  });

  function draftPromotion() {
    const selections = owner();
    const draftId = randomUUID();
    const creation = {
      requestId: randomUUID(),
      sessionId: randomUUID(),
      firstInputId: randomUUID(),
      selection: {
        connectionId: null,
        model: "model-a",
        effort: "medium" as const,
      },
    };
    vi.mocked(selections.prepareCreation).mockImplementation(
      async (_workspaceId, _draftId, _check, initialApproval) => ({
        ...creation,
        ...(initialApproval === "automatic" && {
          initialPermissionMode: "approve_for_me" as const,
        }),
      })
    );
    const f = setup(undefined, undefined, undefined, undefined, selections);
    const permission = {
      sessionId: creation.sessionId,
      revision: 0,
      mode: "restricted",
      available: ["restricted", "approve_for_me", "full_access"],
    } as const;
    const auto = {
      ...permission,
      revision: 1,
      mode: "approve_for_me",
    } as const;
    const readPermission = vi.fn<NonNullable<typeof f.chat.permissionMode>>(
      async () => permission
    );
    const changePermission = vi.fn<
      NonNullable<typeof f.chat.setPermissionMode>
    >(async () => auto);
    const create = vi.fn<NonNullable<typeof f.chat.createSelected>>(
      async () => ({ id: creation.sessionId })
    );
    Object.assign(f.chat, {
      createSelected: create,
      acceptsPermissionMode: true,
      permissionMode: readPermission,
      setPermissionMode: changePermission,
    });
    return {
      ...f,
      selections,
      creation,
      draftId,
      permission,
      auto,
      readPermission,
      changePermission,
      create,
    };
  }

  it("initializes Auto before issuing the new project chat's attachment", async () => {
    const f = draftPromotion();
    const pending = Promise.withResolvers<typeof f.auto>();
    f.changePermission.mockReturnValueOnce(pending.promise);
    const creation = f.ipc.createFromDraft(f.first.event, f.draftId);
    await vi.waitFor(() => expect(f.changePermission).toHaveBeenCalledOnce());
    expect(f.changePermission).toHaveBeenCalledWith(
      { id: f.creation.sessionId },
      0,
      f.creation.requestId,
      "approve_for_me"
    );
    expect(f.selections.finishCreation).not.toHaveBeenCalled();
    pending.resolve(f.auto);
    await expect(creation).resolves.toMatchObject({
      sessionId: f.creation.sessionId,
      firstInputId: f.creation.firstInputId,
    });
    expect(f.selections.finishCreation).toHaveBeenCalledOnce();
  });

  it("keeps explicit Manual, unavailable Auto, and an already selected mode", async () => {
    const f = draftPromotion();
    await expect(
      f.ipc.createFromDraft(f.first.event, f.draftId, "full_access")
    ).rejects.toThrow("native_chat_selection_invalid");
    expect(f.create).not.toHaveBeenCalled();
    await f.ipc.createFromDraft(f.first.event, f.draftId, true);
    expect(f.readPermission).not.toHaveBeenCalled();
    f.readPermission.mockResolvedValueOnce({
      ...f.permission,
      available: ["restricted", "full_access"],
    });
    await f.ipc.createFromDraft(f.first.event, f.draftId);
    f.readPermission.mockResolvedValueOnce({ ...f.permission, revision: 2 });
    await f.ipc.createFromDraft(f.first.event, f.draftId);
    expect(f.changePermission).not.toHaveBeenCalled();
  });

  it("keeps an unverified creation retry on the same permission operation", async () => {
    const f = draftPromotion();
    const missing = new Error("native_agent_request_timeout");
    f.changePermission.mockRejectedValueOnce(missing);
    await expect(
      f.ipc.createFromDraft(f.first.event, f.draftId)
    ).rejects.toThrow(missing);
    expect(f.selections.finishCreation).not.toHaveBeenCalled();
    f.changePermission.mockRejectedValueOnce(missing);
    f.readPermission
      .mockResolvedValueOnce(f.permission)
      .mockResolvedValueOnce(f.auto);
    await expect(
      f.ipc.createFromDraft(f.first.event, f.draftId)
    ).resolves.toMatchObject({ sessionId: f.creation.sessionId });
    expect(f.changePermission.mock.calls).toEqual([
      [{ id: f.creation.sessionId }, 0, f.creation.requestId, "approve_for_me"],
      [{ id: f.creation.sessionId }, 0, f.creation.requestId, "approve_for_me"],
    ]);
    expect(f.selections.finishCreation).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "keeps Ask on the same unresolved promotion when Auto commits first: %s",
    async (autoCommitted) => {
      const f = draftPromotion();
      const missing = new Error("native_agent_request_timeout");
      f.changePermission.mockRejectedValueOnce(missing);
      await expect(
        f.ipc.createFromDraft(f.first.event, f.draftId)
      ).rejects.toThrow(missing);
      vi.mocked(f.selections.prepareCreation).mockResolvedValueOnce({
        ...f.creation,
        initialPermissionMode: "restricted",
      });
      const revision = autoCommitted ? 1 : 0;
      if (autoCommitted) {
        f.changePermission.mockRejectedValueOnce(
          new Error("permission_mode_revision_changed")
        );
        f.readPermission
          .mockResolvedValueOnce(f.permission)
          .mockResolvedValueOnce(f.auto);
      }
      f.changePermission.mockResolvedValueOnce({
        ...f.permission,
        revision: revision + 1,
      });
      await expect(
        f.ipc.createFromDraft(f.first.event, f.draftId, true)
      ).resolves.toMatchObject({
        sessionId: f.creation.sessionId,
        firstInputId: f.creation.firstInputId,
      });
      expect(f.changePermission.mock.calls[1]).toEqual([
        { id: f.creation.sessionId },
        0,
        `manual/${f.creation.requestId}/0`,
        "restricted",
      ]);
      expect(f.changePermission).toHaveBeenLastCalledWith(
        { id: f.creation.sessionId },
        revision,
        `manual/${f.creation.requestId}/${revision}`,
        "restricted"
      );
      expect(f.selections.finishCreation).toHaveBeenCalledOnce();
    }
  );

  it("checks the existing permission on completed promotions retried as Ask", async () => {
    const f = draftPromotion();
    vi.mocked(f.selections.prepareCreation).mockResolvedValue({
      ...f.creation,
      verifyManualApproval: true,
    });
    f.readPermission.mockResolvedValueOnce(f.auto);
    await expect(
      f.ipc.createFromDraft(f.first.event, f.draftId, true)
    ).rejects.toThrow("native_chat_permission_mode_initial_choice_changed");
    expect(f.selections.finishCreation).not.toHaveBeenCalled();
    f.readPermission.mockResolvedValueOnce({ ...f.permission, revision: 2 });
    await expect(
      f.ipc.createFromDraft(f.first.event, f.draftId, true)
    ).resolves.toMatchObject({ sessionId: f.creation.sessionId });
    expect(f.changePermission).not.toHaveBeenCalled();
  });

  it("keeps Standard chat available when an older attached worker lacks optional turn capabilities", async () => {
    const read = vi.fn<NativeChatSelections["read"]>(async () => state());
    const turnCapabilities =
      vi.fn<NonNullable<NativeChatProfileOwner["turnCapabilities"]>>();
    const f = setup(
      undefined,
      undefined,
      undefined,
      {
        list: vi.fn<NativeChatProfileOwner["list"]>(),
        select: vi.fn<NativeChatProfileOwner["select"]>(),
        turnCapabilities,
      },
      owner(read)
    );
    f.scopes.set(f.first.sender, {
      workspaceId: WORKSPACE,
      chat: { ...f.chat, acceptsTurnCapabilities: false },
    });
    expect(await f.ipc.turnCapabilities(f.first.event, state().target)).toEqual(
      { status: "unsupported", speeds: [], webSearch: false }
    );
    expect(read).not.toHaveBeenCalled();
    expect(turnCapabilities).not.toHaveBeenCalled();
  });

  it("reads only the saved target's capability offer and discards a changed selection", async () => {
    const offered = {
      status: "available" as const,
      speeds: ["fast" as const],
      webSearch: false,
    };
    const current = state();
    const read = vi.fn<NativeChatSelections["read"]>(async () => current);
    const turnCapabilities = vi.fn<
      NonNullable<NativeChatProfileOwner["turnCapabilities"]>
    >(async () => offered);
    const f = setup(
      undefined,
      undefined,
      undefined,
      {
        list: vi.fn<NativeChatProfileOwner["list"]>(),
        select: vi.fn<NativeChatProfileOwner["select"]>(),
        turnCapabilities,
      },
      owner(read)
    );
    expect(await f.ipc.turnCapabilities(f.first.event, current.target)).toEqual(
      offered
    );
    expect(turnCapabilities).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      profile,
      "model-a"
    );
    read
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ ...current, revision: 3 });
    expect(await f.ipc.turnCapabilities(f.first.event, current.target)).toEqual(
      { status: "unavailable", speeds: [], webSearch: false }
    );
    await expect(
      f.ipc.turnCapabilities(f.first.event, {
        ...current.target,
        accountId: "forged",
      })
    ).rejects.toThrow("native_chat_selection_invalid");
  });

  it("reads and edits fork selection metadata without opening a chat or provider", async () => {
    const selections = owner();
    const f = setup(undefined, undefined, undefined, undefined, selections);
    const create = vi.spyOn(f.chat, "create"),
      load = vi.spyOn(f.chat, "load");
    const target = state().target;
    expect(await f.ipc.selection(f.first.event, target)).toEqual(state());
    const operation = randomUUID();
    await f.ipc.updateSelection(f.first.event, target, 2, operation, {
      profileId: profile,
      effort: "high",
    });
    expect(selections.update).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      target,
      2,
      operation,
      { profileId: profile, effort: "high" },
      expect.any(Function)
    );
    expect(create).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    await expect(
      f.ipc.selection(f.first.event, { ...target, draftId: randomUUID() })
    ).rejects.toThrow("selection_invalid");
  });

  it("does not lend a delayed settings response to a navigated frame", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof state>>();
    const selections = owner(
      vi.fn<NativeChatSelections["read"]>(() => pending.promise)
    );
    const f = setup(undefined, undefined, undefined, undefined, selections);
    const request = f.ipc.selection(f.first.event, state().target);
    f.first.frame.url = `${ORIGIN}/desktop/settings`;
    pending.resolve(state());
    await expect(request).rejects.toThrow("native_chat_scope_changed");
  });

  it("refuses fresh input on a different actual route even when the window remembers that profile", async () => {
    const selections = owner();
    const f = setup(undefined, undefined, undefined, undefined, selections);
    f.scopes.set(f.first.sender, {
      workspaceId: WORKSPACE,
      chat: f.chat,
      profileId: "b".repeat(64),
    });
    f.chat.inputReceipt = vi.fn<typeof f.chat.inputReceipt>(async () => {
      throw new Error("input_unavailable");
    });
    const attachment = await f.ipc.create(f.first.event);
    const submit = vi.spyOn(f.chat, "submit");
    await expect(
      f.ipc.submit(
        f.first.event,
        attachment.attachmentId,
        "input",
        "Hello",
        "act",
        "high",
        undefined,
        2
      )
    ).rejects.toThrow("selection_revision_changed");
    expect(submit).not.toHaveBeenCalled();
  });

  it("observes an accepted input before consulting newer settings or route", async () => {
    const read = vi.fn<NativeChatSelections["read"]>(async () => state());
    const selections = owner(read);
    const f = setup(undefined, undefined, undefined, undefined, selections);
    f.scopes.set(f.first.sender, {
      workspaceId: WORKSPACE,
      chat: f.chat,
      profileId: "b".repeat(64),
    });
    const attachment = await f.ipc.create(f.first.event);
    const accepted = {
      sessionId: attachment.sessionId,
      inputId: "original",
      disposition: "completed" as const,
      inputPosition: 1,
      turnId: "old-turn",
    };
    f.chat.inputReceipt = vi.fn<typeof f.chat.inputReceipt>(
      async () => accepted
    );
    const submit = vi.spyOn(f.chat, "submit");
    expect(
      await f.ipc.submit(
        f.first.event,
        attachment.attachmentId,
        "original",
        "Hello",
        "act",
        "high",
        undefined,
        1
      )
    ).toEqual(accepted);
    expect(read).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["submit", "enqueue", "submitWithLibrarySelection"] as const)(
    "checks the original search permission on a routed %s retry before newer settings",
    async (action) => {
      const selections = owner();
      const f = setup(undefined, undefined, undefined, undefined, selections);
      const attachment = await f.ipc.create(f.first.event);
      const receipt = {
        sessionId: attachment.sessionId,
        inputId: "original",
        disposition: "completed" as const,
        inputPosition: 1,
        turnId: "old-turn",
      };
      const accepted = vi.fn<typeof f.chat.inputReceipt>(
        async (_session, _inputId, expected) => {
          if (expected !== true)
            throw new Error("submission_web_search_changed");
          return receipt;
        }
      );
      f.chat.inputReceipt = accepted;
      const retry = (permission?: true) =>
        action === "submitWithLibrarySelection"
          ? f.ipc[action](
              f.first.event,
              attachment.attachmentId,
              "original",
              "Hello",
              "act",
              undefined,
              1,
              undefined,
              permission
            )
          : f.ipc[action](
              f.first.event,
              attachment.attachmentId,
              "original",
              "Hello",
              "act",
              undefined,
              undefined,
              1,
              undefined,
              undefined,
              permission
            );
      await expect(retry()).rejects.toThrow("submission_web_search_changed");
      await expect(retry(true)).resolves.toEqual(receipt);
      expect(selections.read).not.toHaveBeenCalled();
    }
  );

  it("lets the native host verify a routed retry when its capture or regime changed", async () => {
    const selections = owner();
    const f = setup(undefined, undefined, undefined, undefined, selections);
    Object.defineProperty(f.chat, "acceptsEditorToolContext", { value: true });
    const attachment = await f.ipc.create(f.first.event);
    const accepted = {
      sessionId: attachment.sessionId,
      inputId: "original",
      disposition: "completed" as const,
      inputPosition: 1,
      turnId: "old-turn",
    };
    f.chat.inputReceipt = vi.fn<typeof f.chat.inputReceipt>(
      async () => accepted
    );
    const submit = vi
      .spyOn(f.chat, "submit")
      .mockRejectedValueOnce(
        new Error("submission_editor_tool_context_changed")
      )
      .mockRejectedValueOnce(new Error("submission_operating_regime_changed"))
      .mockRejectedValueOnce(
        new Error("submission_editor_tool_context_changed")
      )
      .mockRejectedValueOnce(new Error("submission_browser_tools_changed"));
    const retry = (mode: "act" | "plan" | undefined) =>
      f.ipc.submit(
        f.first.event,
        attachment.attachmentId,
        "original",
        "Hello",
        mode,
        "high",
        undefined,
        1
      );
    await expect(retry("act")).rejects.toThrow(
      "submission_editor_tool_context_changed"
    );
    await expect(retry("plan")).rejects.toThrow(
      "submission_operating_regime_changed"
    );
    await expect(retry(undefined)).rejects.toThrow(
      "submission_editor_tool_context_changed"
    );
    await expect(retry("act")).resolves.toEqual(accepted);
    expect(submit).toHaveBeenCalledTimes(4);
    expect(selections.read).not.toHaveBeenCalled();
  });

  it.each(["submit", "enqueue"] as const)(
    "does not %s a captured SVG input after the frame navigates during admission",
    async (action) => {
      const { ipc, chat, first } = setup();
      Object.defineProperty(chat, "acceptsEditorToolContext", { value: true });
      const attachment = await ipc.create(first.event);
      const send = vi.spyOn(chat, action);
      const pending = ipc[action](
        first.event,
        attachment.attachmentId,
        "input",
        "Adjust opacity",
        "act",
        undefined,
        undefined,
        undefined,
        undefined,
        randomUUID()
      );
      first.contents.emit("did-start-navigation", { isMainFrame: true });
      await expect(pending).rejects.toThrow(
        "native_chat_attachment_unavailable"
      );
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    "forwards a validated fresh selection revision (per-input routes: %s)",
    async (inputRoutes) => {
      const selections = owner(
        vi.fn<NativeChatSelections["read"]>(async () => state("session-0"))
      );
      const f = setup(undefined, undefined, undefined, undefined, selections);
      f.scopes.set(f.first.sender, {
        workspaceId: WORKSPACE,
        chat: f.chat,
        profileId: inputRoutes ? "b".repeat(64) : profile,
      });
      Object.defineProperty(f.chat, "acceptsInputRoutes", {
        value: inputRoutes,
      });
      f.chat.inputReceipt = vi.fn<typeof f.chat.inputReceipt>(async () => {
        throw new Error("input_unavailable");
      });
      const attachment = await f.ipc.create(f.first.event);
      const submit = vi.spyOn(f.chat, "submit");
      await f.ipc.submit(
        f.first.event,
        attachment.attachmentId,
        "fresh",
        "Hello",
        "act",
        "high",
        undefined,
        2
      );
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: attachment.sessionId }),
        "fresh",
        "Hello",
        "act",
        undefined,
        "high",
        2
      );
    }
  );
});

function preparedTestSelection(
  state: NativeChatSelections.View,
  revision: number | undefined,
  check: () => void
) {
  check();
  if (state.revision !== revision || !state.selection)
    throw new Error("native_chat_selection_revision_changed");
  if (!state.available) throw new Error("native_chat_selection_unavailable");
  return {
    revision,
    selection: {
      connectionId: state.selection.profileId,
      model: state.selection.modelId,
      effort: state.selection.effort,
      speed: state.selection.speed,
    },
    check,
  };
}

it("uses the verified fixed route's image capability for a default-profile subscription", async () => {
  const selections = {
    read: async () => ({
      target: { sessionId: "fixed-chat" },
      revision: 1,
      selection: { profileId: null, modelId: "gpt-6.1-sol", effort: "medium" },
      available: true,
    }),
    readDefaults: () => null,
  } as unknown as NativeChatSelections;
  const f = setup(undefined, undefined, undefined, undefined, selections);
  Object.defineProperties(f.chat, {
    modelId: { value: "gpt-6.1-sol" },
    supportsSelectedImage: { value: true },
    acceptsSelectedImage: { value: true },
  });
  f.scopes.set(f.first.sender, {
    workspaceId: WORKSPACE,
    chat: f.chat,
    profileId: null,
  });
  await f.ipc.selection(f.first.event, { sessionId: "fixed-chat" });
  expect(await f.ipc.acceptsSelectedImage(f.first.event)).toBe(true);
});

describe("Full access selection IPC", () => {
  function permissionSetup() {
    const f = setup();
    const modes = new Map<
      string,
      { revision: number; mode: NativeChatPermissionMode }
    >();
    const receipts = new Map<
      string,
      Awaited<ReturnType<NonNullable<typeof f.chat.setPermissionMode>>>
    >();
    Object.defineProperty(f.chat, "acceptsPermissionMode", { value: true });
    f.chat.permissionMode = vi.fn<NonNullable<typeof f.chat.permissionMode>>(
      async (session) => ({
        sessionId: session.id,
        ...(modes.get(session.id) ?? {
          revision: 0,
          mode: "restricted" as const,
        }),
        available: ["restricted", "full_access"],
      })
    );
    f.chat.setPermissionMode = vi.fn<
      NonNullable<typeof f.chat.setPermissionMode>
    >(async (session, revision, request, mode) => {
      const key = `${session.id}/${request}`;
      if (receipts.has(key)) return receipts.get(key)!;
      if ((modes.get(session.id)?.revision ?? 0) !== revision)
        throw new Error("permission_mode_revision_changed");
      const next = { revision: revision + 1, mode };
      modes.set(session.id, next);
      const state = {
        sessionId: session.id,
        ...next,
        available: ["restricted", "full_access"] as const,
      };
      receipts.set(key, state);
      return state;
    });
    f.scopes.set(f.first.sender, {
      workspaceId: WORKSPACE,
      workspaceName: "Example project",
      chat: f.chat,
    });
    return f;
  }

  it("requires an exact app confirmation intent and returns readable chat/project names", async () => {
    const f = permissionSetup();
    const first = await f.ipc.create(f.first.event);
    const second = await f.ipc.create(f.first.event);
    expect(f.ipc.acceptsPermissionMode(f.first.event)).toBe(true);
    const id = randomUUID();
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        first.attachmentId,
        0,
        id,
        "full_access"
      )
    ).rejects.toThrow("confirmation_required");
    expect(f.chat.setPermissionMode).not.toHaveBeenCalled();
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      first.attachmentId,
      0,
      id
    );
    expect(review.chatTitle).toBe("New chat");
    expect(review.workspaceName).toBe("Example project");
    const result = await f.ipc.setPermissionMode(
      f.first.event,
      first.attachmentId,
      0,
      id,
      "full_access",
      { reviewId: review.reviewId, confirmed: true }
    );
    expect(f.chat.setPermissionMode).toHaveBeenCalledExactlyOnceWith(
      { id: first.sessionId },
      0,
      id,
      "full_access"
    );
    expect(result?.mode).toBe("full_access");
    expect(
      (await f.ipc.permissionMode(f.first.event, second.attachmentId)).mode
    ).toBe("restricted");
    await f.ipc.setPermissionMode(
      f.first.event,
      first.attachmentId,
      1,
      randomUUID(),
      "restricted"
    );
    expect(f.chat.setPermissionMode).toHaveBeenCalledTimes(2);
  });

  it("revokes a cancelled intent and refuses foreign or reused confirmation tokens", async () => {
    const f = permissionSetup();
    const chat = await f.ipc.create(f.first.event);
    const id = randomUUID();
    await expect(
      f.ipc.reviewPermissionMode(f.second.event, chat.attachmentId, 0, id)
    ).rejects.toThrow("attachment_unavailable");
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id
    );
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        randomUUID(),
        "full_access",
        { reviewId: review.reviewId, confirmed: true }
      )
    ).rejects.toThrow("review_changed");
    expect(
      await f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        id,
        "full_access",
        { reviewId: review.reviewId, confirmed: false }
      )
    ).toBeNull();
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        id,
        "full_access",
        { reviewId: review.reviewId, confirmed: true }
      )
    ).rejects.toThrow("review_changed");
    expect(f.chat.setPermissionMode).not.toHaveBeenCalled();
  });

  it("revokes pending app confirmation when the frame navigates", async () => {
    const f = permissionSetup();
    const chat = await f.ipc.create(f.first.event);
    const id = randomUUID();
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id
    );
    f.first.contents.emit("did-start-navigation", { isMainFrame: true });
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        id,
        "full_access",
        { reviewId: review.reviewId, confirmed: true }
      )
    ).rejects.toThrow("attachment_unavailable");
    expect(f.chat.setPermissionMode).not.toHaveBeenCalled();
  });

  it("reconciles a lost committed reply with the native exact receipt even after consuming the app intent", async () => {
    const f = permissionSetup();
    const chat = await f.ipc.create(f.first.event);
    const id = randomUUID();
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id
    );
    const answer = { reviewId: review.reviewId, confirmed: true };
    const first = await f.ipc.setPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id,
      "full_access",
      answer
    );
    const retried = await f.ipc.setPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id,
      "full_access",
      answer
    );
    expect(retried).toEqual(first);
    expect(vi.mocked(f.chat.setPermissionMode!).mock.calls[1]).toEqual(
      vi.mocked(f.chat.setPermissionMode!).mock.calls[0]
    );
  });

  it("refuses a future revision as a shortcut around Full access confirmation", async () => {
    const f = permissionSetup();
    const chat = await f.ipc.create(f.first.event);
    const id = randomUUID();
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id
    );
    await f.ipc.setPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id,
      "full_access",
      { reviewId: review.reviewId, confirmed: true }
    );
    vi.mocked(f.chat.setPermissionMode!).mockClear();
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        2,
        randomUUID(),
        "full_access"
      )
    ).rejects.toThrow("revision_changed");
    expect(f.chat.setPermissionMode).not.toHaveBeenCalled();
  });

  it("requires fresh app confirmation after its review expires", async () => {
    const f = permissionSetup();
    const chat = await f.ipc.create(f.first.event);
    const id = randomUUID();
    const review = await f.ipc.reviewPermissionMode(
      f.first.event,
      chat.attachmentId,
      0,
      id
    );
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 6 * 60_000);
    try {
      await expect(
        f.ipc.setPermissionMode(
          f.first.event,
          chat.attachmentId,
          0,
          id,
          "full_access",
          { reviewId: review.reviewId, confirmed: true }
        )
      ).rejects.toThrow("review_changed");
      expect(f.chat.setPermissionMode).not.toHaveBeenCalled();
      const renewed = await f.ipc.reviewPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        id
      );
      await f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        id,
        "full_access",
        { reviewId: renewed.reviewId, confirmed: true }
      );
      expect(f.chat.setPermissionMode).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("withholds Full access on older native hosts and rejects invalid selections", async () => {
    const f = setup();
    const chat = await f.ipc.create(f.first.event);
    expect(f.ipc.acceptsPermissionMode(f.first.event)).toBe(false);
    await expect(
      f.ipc.setPermissionMode(
        f.first.event,
        chat.attachmentId,
        0,
        randomUUID(),
        "full_access"
      )
    ).rejects.toThrow("unavailable");
    const enabled = permissionSetup();
    const attached = await enabled.ipc.create(enabled.first.event);
    await expect(
      enabled.ipc.setPermissionMode(
        enabled.first.event,
        attached.attachmentId,
        0,
        randomUUID(),
        "auto_review"
      )
    ).rejects.toThrow("invalid");
  });
});

it
  .runIf(
    process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES &&
      process.platform !== "win32"
  )
  .each(["model lookup", "provider authorization"] as const)(
  "revokes a native prediction during %s, even after re-enabling",
  async (stage) => {
    const directory = await fs.promises.mkdtemp(
      path.join(await fs.promises.realpath(os.tmpdir()), "grida-prediction-")
    );
    const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES!;
    const configHome = path.join(directory, "config");
    const preference = new DesktopPersonalization(
      path.join(configHome, "config.toml"),
      new NativeAgentConfig(configHome, () =>
        NativeAgentProcess.executable(resourcesPath)
      )
    );
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pendingPrediction = false;
    const hold = async () => {
      waiting.resolve();
      await resume.promise;
    };
    const dispatch = vi.fn<() => Response>(() => {
      const response = {
        id: "fixture",
        choices: [
          {
            index: 0,
            delta: { content: "Write the speaker notes." },
            finish_reason: "stop",
          },
        ],
      };
      return new Response(
        `data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        }
      );
    });
    let chat: NativeAgentChat | undefined;
    try {
      await preference.set(true);
      chat = await NativeAgentChat.start({
        resourcesPath,
        configHome,
        stateDirectory: path.join(directory, "state"),
        cwd: directory,
        processCwd: directory,
        provider: "openai-compatible",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "fixture-model",
        providerNetwork: {
          prepare: () => async (_body, signal) => {
            if (pendingPrediction && stage === "provider authorization")
              await hold();
            return signal.aborted ? null : dispatch();
          },
        },
        lookupPredictionRoute: async (source) => {
          if (pendingPrediction && stage === "model lookup") await hold();
          return source;
        },
      });
      const { ipc, first, scopes } = setup(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        preference
      );
      scopes.set(first.sender, { workspaceId: WORKSPACE, chat });
      const { attachmentId } = await ipc.create(first.event);
      ipc.setPresented(first.event, attachmentId, true);
      const send = async (input: string) => {
        const inputId = randomUUID();
        await ipc.submit(first.event, attachmentId, inputId, input, "act");
        return vi.waitFor(
          async () => {
            const receipt = await ipc.inputReceipt(
              first.event,
              attachmentId,
              inputId
            );
            expect(receipt.disposition).toBe("completed");
            return ipc.observe(first.event, attachmentId);
          },
          { timeout: 5000 }
        );
      };
      const firstReply = await send("Outline the slide.");
      pendingPrediction = true;
      const pending = ipc.predictPrompt(
        first.event,
        attachmentId,
        firstReply.observationId
      );
      await waiting.promise;
      await preference.set(false);
      await preference.set(true);
      resume.resolve();
      expect(await pending).toBeNull();
      expect(dispatch).toHaveBeenCalledTimes(1);

      pendingPrediction = false;
      const nextReply = await send("Revise the outline.");
      expect(
        await ipc.predictPrompt(
          first.event,
          attachmentId,
          nextReply.observationId
        )
      ).toBe("Write the speaker notes.");
      expect(dispatch).toHaveBeenCalledTimes(3);
    } finally {
      resume.resolve();
      await chat?.close();
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  },
  15_000
);
