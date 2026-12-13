// GRIDA-SEC-004 — typed public identities and renderer-owned File input only.
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  isValidNativeChatRevisionText,
  parseNativeChatMessageContext,
} from "./index";
import type {
  DesktopNativeChat,
  NativeChatAcceptance,
  NativeChatAttachment,
  NativeChatAttachmentInput,
  NativeChatFollowUpInput,
  NativeChatSnapshot,
  NativeChatDraftAttachment,
  NativeChatEffort,
  NativeChatSpeed,
  NativeChatFileInput,
  NativeChatFileReferenceInput,
  NativeChatGoal,
  NativeChatGoalRequest,
  NativeChatImageInput,
  NativeChatProfileChoice,
  NativeChatProfileCatalog,
  NativeChatQueuedMessage,
  NativeChatQueueItem,
  NativeChatQueueAction,
  NativeChatMessageAttachment,
  NativeChatSelectedImageInput,
  NativeChatSelection,
  NativeChatSelectionState,
  NativeChatSelectionTarget,
  NativeChatActivity,
  NativeChatToolImage,
} from "./index";

it("offers an optional exact turn and returns the original follow-up outcome on recovery", () => {
  const older: Pick<DesktopNativeChat, "steerFollowUp"> = {};
  expect(older.steerFollowUp).toBeUndefined();
  expectTypeOf<NativeChatSnapshot["steerTarget"]>().toEqualTypeOf<
    Readonly<{ turnId: string; images: boolean }> | undefined
  >();
  expectTypeOf<NonNullable<DesktopNativeChat["steerFollowUp"]>>().toEqualTypeOf<
    (
      attachmentId: string,
      input: NativeChatFollowUpInput
    ) => Promise<NativeChatAcceptance>
  >();
  expectTypeOf<NativeChatFollowUpInput>().toEqualTypeOf<
    Readonly<{
      expectedTurnId: string;
      inputId: string;
      text: string;
      attachments?: readonly NativeChatAttachmentInput[];
      effort?: NativeChatEffort;
      selectionRevision?: number;
      webSearch?: true;
    }>
  >();
  type Receipt = Awaited<ReturnType<DesktopNativeChat["inputReceipt"]>>;
  expectTypeOf<Receipt["outcome"]>().toEqualTypeOf<
    | Readonly<{ kind: "steered"; turnId: string }>
    | Readonly<{
        kind: "queued";
        reason?: "target_unavailable" | "attachment_unsupported";
      }>
    | undefined
  >();
});

it("bounds revision text by both authored and encoded UTF-8 bytes", () => {
  const limit = 512 * 1024;
  const overhead = JSON.stringify([{ kind: "text", text: "" }]).length;
  const largestSimpleText = "a".repeat(limit - overhead);
  const escapedText = '"'.repeat(Math.floor((limit - overhead) / 2));

  expect(isValidNativeChatRevisionText(largestSimpleText)).toBe(true);
  expect(isValidNativeChatRevisionText(largestSimpleText + "a")).toBe(false);
  expect(isValidNativeChatRevisionText(escapedText)).toBe(true);
  expect(isValidNativeChatRevisionText(escapedText + '"')).toBe(false);
  expect(isValidNativeChatRevisionText("🧩".repeat(limit / 4 + 1))).toBe(false);
  expect(isValidNativeChatRevisionText(" \n")).toBe(false);
  expect(isValidNativeChatRevisionText(undefined)).toBe(false);
});

describe("Native chat message context", () => {
  it("accepts Library reference-only input and reserves its display projection to the host", () => {
    const id = "2869f043-e4ee-41bd-8965-1d5b739e0542";
    const libraryReferences = [
      {
        id,
        title: "Paper",
        mime: "image/png",
        href: `https://grida.test/library/o/${id}`,
      },
    ];
    const input = { modelText: "", displayParts: [], libraryReferences };
    expect(parseNativeChatMessageContext(input)).toEqual(input);
    expect(
      parseNativeChatMessageContext({
        ...input,
        libraryReferences: [...libraryReferences, ...libraryReferences],
      })
    ).toBeNull();
    expect(
      parseNativeChatMessageContext({
        ...input,
        displayParts: [
          {
            kind: "library.references",
            version: 1,
            data: { references: libraryReferences },
          },
        ],
      })
    ).toBeNull();
  });

  it("preserves bounded text and ordered versioned display data", () => {
    const context = {
      modelText: "<sample>Reference evidence</sample>",
      displayParts: [
        { kind: "sample.reference", version: 1, data: { label: ["First", 1] } },
        { kind: "sample.reference", version: 2, data: { label: ["Next", 2] } },
      ],
    };
    expect(parseNativeChatMessageContext(context)).toEqual(context);
  });

  it("refuses non-JSON data, bad identifiers, and byte overflow", () => {
    const valid = { modelText: "Reference evidence", displayParts: [] };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const part of [
      { kind: "UPPER", version: 1, data: {} },
      { kind: "sample.reference", version: 65536, data: {} },
      { kind: "sample.reference", version: 1, data: cycle },
      { kind: "sample.reference", version: 1, data: { value: Infinity } },
    ]) {
      expect(
        parseNativeChatMessageContext({ ...valid, displayParts: [part] })
      ).toBeNull();
    }
    expect(
      parseNativeChatMessageContext({ ...valid, modelText: "🧩".repeat(4096) })
    ).toBeNull();
  });
});

describe("DesktopNativeChat retained tool images", () => {
  it("keeps the dedicated reader optional and carries only opaque display metadata", () => {
    const older: Pick<DesktopNativeChat, "readToolImage"> = {};
    expect(older.readToolImage).toBeUndefined();
    expectTypeOf<
      NonNullable<NativeChatActivity["output"]>["images"]
    >().toEqualTypeOf<readonly NativeChatToolImage[] | undefined>();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["readToolImage"]>>
    >().toEqualTypeOf<[attachmentId: string, previewId: string]>();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["readToolImage"]>>>
    >().toEqualTypeOf<ArrayBuffer>();
  });
});

describe("DesktopNativeChat queued inspection", () => {
  it("keeps read-only queued inspection optional for older hosts", () => {
    const older: Pick<
      DesktopNativeChat,
      | "queuedMessage"
      | "readQueuedAttachmentPreview"
      | "acceptsQueuedTextReplacement"
    > = {};
    expect(older.queuedMessage).toBeUndefined();
    expect(older.readQueuedAttachmentPreview).toBeUndefined();
    expect(older.acceptsQueuedTextReplacement).toBeUndefined();
    const olderItem: NativeChatQueueItem = {
      inputId: "input",
      preview: "Text",
    };
    expect(olderItem.attachments).toBeUndefined();
    expect(olderItem.textOnly).toBeUndefined();
    expect(olderItem.textEditable).toBeUndefined();
    expectTypeOf<NativeChatQueueItem["textOnly"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<NativeChatQueuedMessage["attachments"]>().toEqualTypeOf<
      readonly NativeChatMessageAttachment[] | undefined
    >();
  });

  it("separates text-preserving queue replacement from strict text-only operations", () => {
    const image: NativeChatQueueItem = {
      inputId: "image",
      preview: "Caption",
      textOnly: false,
      textEditable: true,
      attachments: [{ name: "original.png", mimeType: "image/png" }],
    };
    const edit: NativeChatQueueAction = {
      action: "replaceText",
      inputId: image.inputId,
      text: "",
    };
    expect(edit.text).toBe("");
    expect(image.textOnly).toBe(false);
    expect(image.textEditable).toBe(true);
    expectTypeOf<NativeChatQueuedMessage["textEditable"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["acceptsQueuedTextReplacement"]>>
    >().toEqualTypeOf<[]>();
    expectTypeOf<
      Awaited<
        ReturnType<
          NonNullable<DesktopNativeChat["acceptsQueuedTextReplacement"]>
        >
      >
    >().toEqualTypeOf<boolean>();
  });

  it("binds full text and byte reads to an attachment, observation and exact queued input", () => {
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["queuedMessage"]>>
    >().toEqualTypeOf<
      [attachmentId: string, observationId: string, inputId: string]
    >();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["queuedMessage"]>>>
    >().toEqualTypeOf<NativeChatQueuedMessage>();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["readQueuedAttachmentPreview"]>>
    >().toEqualTypeOf<
      [
        attachmentId: string,
        observationId: string,
        inputId: string,
        previewId: string,
      ]
    >();
    expectTypeOf<
      Awaited<
        ReturnType<
          NonNullable<DesktopNativeChat["readQueuedAttachmentPreview"]>
        >
      >
    >().toEqualTypeOf<ArrayBuffer>();
  });
});

describe("DesktopNativeChat saved selection", () => {
  it("keeps the saved new-chat default optional and distinct from offered recommendations", () => {
    expectTypeOf<NativeChatProfileCatalog["newChatDefault"]>().toEqualTypeOf<
      NativeChatSelection | undefined
    >();
    const old: NativeChatProfileCatalog = {
      active: null,
      choices: [],
      saved: [],
    };
    const unavailable: NativeChatProfileCatalog = {
      ...old,
      newChatDefault: {
        profileId: "saved",
        modelId: "wire-model",
        effort: "high",
      },
    };
    expect(old.newChatDefault).toBeUndefined();
    expect(unavailable.choices).toEqual([]);
    expect(unavailable.newChatDefault?.profileId).toBe("saved");
  });
  it("keeps selection, durable draft creation, and selected-image intake optional", () => {
    const older: Pick<
      DesktopNativeChat,
      | "selection"
      | "updateSelection"
      | "createFromDraft"
      | "acceptsSelectedImage"
      | "submitSelectedImage"
    > = {};
    expect(older.selection).toBeUndefined();
    expect(older.updateSelection).toBeUndefined();
    expect(older.createFromDraft).toBeUndefined();
    expect(older.acceptsSelectedImage).toBeUndefined();
    expect(older.submitSelectedImage).toBeUndefined();
  });

  it("addresses exactly one saved chat or stable draft using public identities", () => {
    const chat: NativeChatSelectionTarget = { sessionId: "saved-chat" };
    const draft: NativeChatSelectionTarget = { draftId: "stable-draft" };
    const selection: NativeChatSelection = {
      profileId: null,
      modelId: "wire-model",
      effort: "high",
    };
    const unavailable: NativeChatSelectionState = {
      target: chat,
      revision: 3,
      selection,
      available: false,
    };
    const unresolved: NativeChatSelectionState = {
      target: draft,
      revision: 0,
      selection: null,
      available: false,
    };
    expect(unavailable.selection).toEqual(selection);
    expect(unresolved.selection).toBeNull();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["selection"]>>
    >().toEqualTypeOf<[target: NativeChatSelectionTarget]>();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["selection"]>>>
    >().toEqualTypeOf<NativeChatSelectionState>();
    // @ts-expect-error A target cannot name both a saved chat and a draft.
    const ambiguous: NativeChatSelectionTarget = {
      sessionId: "chat",
      draftId: "draft",
    };
    // @ts-expect-error A target must name a chat or a draft.
    const missing: NativeChatSelectionTarget = {};
    const invalid = { ...selection, effort: "maximum" } as const;
    // @ts-expect-error Effort is a closed set, not a settings bag.
    const invalidEffort: NativeChatSelection = invalid;
    void [ambiguous, missing, invalidEffort];
  });

  it("requires explicit compare-and-save identity and lets Main resolve the model", () => {
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["updateSelection"]>>
    >().toEqualTypeOf<
      [
        target: NativeChatSelectionTarget,
        expectedRevision: number,
        operationId: string,
        choice: Readonly<{
          profileId: string | null;
          effort: NativeChatEffort;
          speed?: NativeChatSpeed;
        }>,
      ]
    >();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["updateSelection"]>>>
    >().toEqualTypeOf<NativeChatSelectionState>();
  });

  it("returns the native-bound first-input identity with the draft attachment", () => {
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["createFromDraft"]>>
    >().toEqualTypeOf<[draftId: string, manualApproval?: true]>();
    expectTypeOf<
      DesktopNativeChat["defaultsToAutomaticReview"]
    >().toEqualTypeOf<true | undefined>();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["createFromDraft"]>>>
    >().toEqualTypeOf<NativeChatDraftAttachment>();
    expectTypeOf<NativeChatDraftAttachment>().toEqualTypeOf<
      NativeChatAttachment & Readonly<{ firstInputId: string }>
    >();
    // @ts-expect-error A draft attachment must carry the durable first input.
    const missingInput: NativeChatDraftAttachment = {
      attachmentId: "a",
      sessionId: "s",
    };
    void missingInput;
  });
});

describe("DesktopNativeChat input capture", () => {
  it("keeps exact-binding image eligibility optional and factual", () => {
    expectTypeOf<NativeChatProfileChoice["imageInput"]>().toEqualTypeOf<
      true | undefined
    >();
    const older: NativeChatProfileChoice = {
      id: "profile",
      connection: "Connection",
      model: "Model",
    };
    const supported: NativeChatProfileChoice = { ...older, imageInput: true };
    expect(older.imageInput).toBeUndefined();
    expect(supported.imageInput).toBe(true);
  });
  it("adds optional selection revisions while preserving older request shapes", () => {
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["submitInRegime"]>>[7]
    >().toEqualTypeOf<number | undefined>();
    expectTypeOf<
      Parameters<
        NonNullable<DesktopNativeChat["submitWithLibrarySelection"]>
      >[5]
    >().toEqualTypeOf<number | undefined>();
    type Request =
      | NativeChatImageInput
      | NativeChatSelectedImageInput
      | NativeChatFileInput
      | NativeChatFileReferenceInput
      | NativeChatGoalRequest;
    expectTypeOf<Request["selectionRevision"]>().toEqualTypeOf<
      number | undefined
    >();
    const legacy: NativeChatImageInput = {
      action: "submit",
      inputId: "input",
      text: "Inspect this",
      png: new ArrayBuffer(0),
      operatingRegime: "act",
    };
    expect(legacy.selectionRevision).toBeUndefined();
    expectTypeOf<
      Extract<keyof NativeChatGoal, "selectionRevision">
    >().toEqualTypeOf<never>();
  });

  it("accepts the selected File independently from inline PNG and exposes no source path", () => {
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["acceptsSelectedImage"]>>
    >().toEqualTypeOf<[attachmentId?: string]>();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["acceptsPng"]>>
    >().toEqualTypeOf<[attachmentId?: string]>();
    expectTypeOf<
      Awaited<
        ReturnType<NonNullable<DesktopNativeChat["acceptsSelectedImage"]>>
      >
    >().toEqualTypeOf<boolean>();
    expectTypeOf<
      Parameters<NonNullable<DesktopNativeChat["submitSelectedImage"]>>
    >().toEqualTypeOf<
      [attachmentId: string, input: NativeChatSelectedImageInput]
    >();
    expectTypeOf<
      Awaited<ReturnType<NonNullable<DesktopNativeChat["submitSelectedImage"]>>>
    >().toEqualTypeOf<NativeChatAcceptance>();
    expectTypeOf<NativeChatSelectedImageInput["file"]>().toEqualTypeOf<File>();
    expectTypeOf<NativeChatSelectedImageInput["originalFile"]>().toEqualTypeOf<
      File | undefined
    >();
    expectTypeOf<
      Extract<
        keyof NativeChatSelectedImageInput,
        "path" | "bytes" | "png" | "preview"
      >
    >().toEqualTypeOf<never>();
  });
});
