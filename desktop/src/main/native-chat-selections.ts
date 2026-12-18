// GRIDA-SEC-004 / GRIDA-SEC-014 — Main owns drafts and default-selection intents.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { NativeChatEffort, NativeChatSpeed } from "@grida/desktop-bridge";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DRAFTS = 128;
const MAX_COMPLETED = 128;
const MAX_ACKNOWLEDGMENTS = 256;
const fileQueues = new Map<string, Promise<void>>();
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PROFILE = /^[a-f0-9]{64}$/;
const BUILTIN_EXTENSION_ID = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "ultra"]);

export namespace NativeChatSelections {
  export type Selection = Readonly<{
    connectionId: string | null;
    model: string;
    effort: NativeChatEffort;
    speed?: NativeChatSpeed;
  }>;
  export type Target = Readonly<{ sessionId: string } | { draftId: string }>;
  export type View = Readonly<{
    target: Target;
    revision: number;
    selection: Readonly<{
      profileId: string | null;
      modelId: string;
      effort: NativeChatEffort;
      speed?: NativeChatSpeed;
    }> | null;
    available: boolean;
  }>;
  export type Snapshot = {
    sessionId: string;
    revision: number;
    selection: Selection | null;
    deliveryPending?: true;
    legacy?: {
      model: string;
      effort: NativeChatEffort;
      speed?: NativeChatSpeed;
      principal: string | null;
      scope: string | null;
      matchesCurrent?: boolean;
    };
  };
  export type Receipt = {
    sessionId: string;
    operationId: string;
    revision: number;
    selection: Selection;
  };
  export type Operation = "inspect" | "update" | "receipt" | "ack";
  export type Options = {
    userDataPath: string;
    /** Resolve current configured identity without starting a worker. */
    choice(
      workspaceId: string,
      profileId: string | null
    ): Promise<{
      connectionId: string | null;
      model: string;
    }>;
    /** Identify the stable preference of a historical connection using local records. */
    normalize?(
      workspaceId: string | undefined,
      selected: Pick<Selection, "connectionId" | "model">
    ): Promise<{ connectionId: string; model: string } | null>;
    initial?(
      workspaceId: string
    ): Promise<{ connectionId: string | null; model: string; fixed?: true }>;
    /** Active native owner or a providerless metadata command, never a second writer. */
    query(
      workspaceId: string,
      sessionId: string,
      operation: Operation,
      body?: Record<string, unknown>
    ): Promise<unknown>;
    legacy?(
      workspaceId: string,
      value: NonNullable<Snapshot["legacy"]>
    ): Promise<Selection | { selection: Selection; persist: true } | null>;
  };
}

type Selection = NativeChatSelections.Selection;
type Promotion = {
  sessionId: string;
  requestId: string;
  firstInputId: string;
  extensionId?: string;
};
type Draft = {
  workspaceId: string;
  revision: number;
  selection: Selection;
  operationId?: string;
  /** Exact basis for replay of a local draft edit recorded before migration. */
  legacyOperationSelection?: Selection;
  promotion?: Promotion;
  welcome?: true;
};
type Intent = {
  preserveDefault?: true;
  renewal?: true;
  migration?: true;
  workspaceId: string;
  sessionId: string;
  expectedRevision: number;
  operationId: string;
  selection: Selection;
};
type State = {
  version: 1;
  defaults: Selection | null;
  drafts: Record<string, Draft>;
  current: Record<string, string>;
  pending: Intent | null;
  /** Finalized native outcomes still needing their cleanup acknowledgment. */
  acknowledgments: {
    workspaceId: string;
    sessionId: string;
    operationId: string;
  }[];
  /** Bounded completed promotions; native retirement remains authoritative. */
  completed?: string[];
};

/** Durable UI intent; native sessions remain the owner of saved-chat settings. */
export class NativeChatSelections {
  private queue: Promise<void> = Promise.resolve();
  private readonly creatingWelcome = new Set<string>();
  private unsynced = false;
  private confirmedDefaults: Selection | null;
  private constructor(
    private readonly options: NativeChatSelections.Options,
    private readonly filename: string,
    private state: State,
    private persisted: string | null
  ) {
    this.confirmedDefaults = state.defaults;
  }

  static async open(
    options: NativeChatSelections.Options
  ): Promise<NativeChatSelections> {
    const directory = await fs.realpath(options.userDataPath);
    await safeDirectory(directory);
    const filename = path.join(directory, "chat-selections.json");
    const bytes = await readPrivate(filename);
    let state: State = {
      version: 1,
      defaults: null,
      drafts: {},
      current: {},
      pending: null,
      acknowledgments: [],
    };
    if (bytes !== null) {
      try {
        state = parseState(JSON.parse(bytes));
      } catch {
        throw new Error("native_chat_selection_storage_invalid");
      }
    }
    if (bytes !== null) await syncDirectory(directory);
    return new NativeChatSelections(options, filename, state, bytes);
  }

  /** A snapshot only; opening Welcome never mutates the default preference. */
  readDefaults(): Selection | null {
    return this.confirmedDefaults && { ...this.confirmedDefaults };
  }

  /** Project the durable preference, including a recognized historical default. */
  presentedDefaults(workspaceId?: string): Promise<Selection | null> {
    return this.exclusive(async () => {
      await this.normalizeDefaults(workspaceId);
      return this.readDefaults();
    });
  }

  /** Snapshot a default for the first acceptance of a cross-chat create. */
  async defaultForInput(workspaceId: string, check: () => void) {
    return this.exclusive(async () => {
      check();
      await this.normalizeDefaults(workspaceId, check);
      check();
      const selected = this.confirmedDefaults;
      const stillDefault = () => {
        check();
        if (this.confirmedDefaults !== selected) throw conflict();
      };
      return selected
        ? this.currentChoice(workspaceId, selected, stillDefault)
        : { selection: null, check: stillDefault };
    });
  }

  /** Migrate a historical preference before admitting a fresh input. */
  prepareInput(
    workspaceId: string,
    sessionId: string,
    expectedRevision: number | undefined,
    check: () => void,
    allowMigration = true
  ): Promise<{
    revision: number;
    selection: Selection;
    migrated?: true;
    check(): void;
  }> {
    return this.exclusive(async () => {
      check();
      workspace(workspaceId);
      sessionIdentity(sessionId);
      const head = readSnapshot(
        await this.options.query(workspaceId, sessionId, "inspect"),
        sessionId
      );
      check();
      if (expectedRevision !== undefined && head.revision !== expectedRevision)
        throw conflict();
      const saved = await this.sessionChoice(
        workspaceId,
        head,
        check,
        allowMigration
      );
      if (!saved.selection) throw unavailable();
      const current = await this.currentChoice(
        workspaceId,
        saved.selection,
        check
      );
      return {
        ...current,
        revision: saved.revision,
        ...(saved.migrated && { migrated: true as const }),
      };
    });
  }

  read(
    workspaceId: string,
    sessionId: string | null,
    draftId?: string,
    check: () => void = () => {},
    allowMigration = true
  ): Promise<NativeChatSelections.View> {
    return this.exclusive(async () => {
      check();
      workspace(workspaceId);
      if (sessionId !== null) {
        sessionIdentity(sessionId);
        const snapshot = readSnapshot(
          await this.options.query(workspaceId, sessionId, "inspect"),
          sessionId
        );
        check();
        let selected;
        try {
          selected = await this.sessionChoice(
            workspaceId,
            snapshot,
            check,
            allowMigration
          );
        } catch (error) {
          if (!deliveryPending(error)) throw error;
          // A native preparation may bind the exact head during migration.
          const current = readSnapshot(
            await this.options.query(workspaceId, sessionId, "inspect"),
            sessionId
          );
          selected = await this.sessionChoice(
            workspaceId,
            current,
            check,
            false
          );
        }
        return this.view(
          workspaceId,
          { sessionId },
          selected.revision,
          selected.selection
        );
      }
      let id =
        draftId ??
        (Object.hasOwn(this.state.current, workspaceId)
          ? this.state.current[workspaceId]
          : undefined);
      if (id !== undefined) identity(id);
      let draft = id ? this.state.drafts[id] : undefined;
      if (draft && draft.workspaceId !== workspaceId) throw invalid();
      if (!draft) {
        if (
          Object.keys(this.state.drafts).length -
            (this.state.completed?.length ?? 0) >=
          MAX_DRAFTS
        )
          throw new Error("native_chat_draft_limit");
        id ??= randomUUID();
        const initial = await this.options.initial?.(workspaceId);
        if (!initial?.fixed && allowMigration)
          await this.normalizeDefaults(workspaceId, check);
        const route =
          initial ??
          (await (this.state.defaults
            ? Promise.resolve(this.state.defaults)
            : this.options.choice(workspaceId, null)));
        const selected = initial?.fixed
          ? {
              connectionId: initial.connectionId,
              model: initial.model,
              effort: this.state.defaults?.effort ?? ("medium" as const),
            }
          : (this.state.defaults ?? {
              connectionId: route.connectionId,
              model: route.model,
              effort: "medium" as const,
            });
        draft = { workspaceId, revision: 1, selection: { ...selected } };
        check();
        await this.save({
          ...this.state,
          drafts: { ...this.state.drafts, [id]: draft },
          current: { ...this.state.current, [workspaceId]: id },
        });
      } else if (allowMigration && !draft.promotion) {
        draft = await this.normalizeDraft(id!, draft, check);
      }
      return this.view(
        workspaceId,
        { draftId: id! },
        draft.revision,
        draft.selection
      );
    });
  }

  update(
    workspaceId: string,
    target: NativeChatSelections.Target,
    expectedRevision: number,
    operationId: string,
    choice: {
      profileId: string | null;
      effort: NativeChatEffort;
      speed?: NativeChatSpeed;
    },
    check: () => void = () => {}
  ): Promise<NativeChatSelections.View> {
    return this.exclusive(async () => {
      check();
      workspace(workspaceId);
      identity(operationId);
      advancingRevision(expectedRevision);
      validateTarget(target);
      profile(choice.profileId);
      const chosenEffort =
        choice.effort === "standard" ? "medium" : choice.effort;
      effort(chosenEffort);
      await this.recoverPending();
      if (choice.speed !== undefined) validateSpeed(choice.speed);
      const resolvePair = async () => {
        const pair = {
          ...(await this.options.choice(workspaceId, choice.profileId)),
          effort: chosenEffort,
        };
        check();
        if (pair.connectionId !== choice.profileId) throw invalid();
        return pair;
      };
      const selectedWithSpeed = (
        pair: Selection,
        previous: Selection | null
      ): Selection => {
        const speed = choice.speed ?? previous?.speed;
        return { ...pair, ...(speed && speed !== "standard" && { speed }) };
      };
      if ("draftId" in target) {
        identity(target.draftId);
        const old = this.state.drafts[target.draftId];
        if (!old || old.workspaceId !== workspaceId) throw invalid();
        if (old.promotion)
          throw new Error("native_chat_draft_creation_pending");
        if (old.operationId === operationId) {
          check();
          if (old.revision !== expectedRevision + 1) throw invalid();
          const original = old.legacyOperationSelection;
          if (original) {
            if (
              original.connectionId !== choice.profileId ||
              original.effort !== chosenEffort ||
              (choice.speed !== undefined &&
                (original.speed ?? "standard") !== choice.speed)
            )
              throw invalid();
          } else {
            const selected = selectedWithSpeed(
              await resolvePair(),
              old.selection
            );
            if (!same(old.selection, selected)) throw invalid();
          }
          return this.view(workspaceId, target, old.revision, old.selection);
        }
        if (old.revision !== expectedRevision) throw conflict();
        const pair = await resolvePair();
        const selected = selectedWithSpeed(pair, old.selection);
        selection(selected);
        const next = {
          workspaceId,
          revision: old.revision + 1,
          selection: selected,
          operationId,
        };
        await this.save(
          {
            ...this.state,
            defaults: speedOnly(old.selection, selected)
              ? this.state.defaults
              : pair,
            drafts: { ...this.state.drafts, [target.draftId]: next },
          },
          check
        );
        return this.view(workspaceId, target, next.revision, selected);
      }
      sessionIdentity(target.sessionId);
      // An operation already committed before this invocation is an observation,
      // not another explicit edit. It must not become the newest app default.
      const old = record(
        await this.options.query(workspaceId, target.sessionId, "receipt", {
          operationId,
        })
      );
      if (old.status === "retired")
        throw new Error("native_chat_selection_retired");
      const head = readSnapshot(
        await this.options.query(workspaceId, target.sessionId, "inspect"),
        target.sessionId
      );
      const selected = selectedWithSpeed(await resolvePair(), head.selection);
      selection(selected);
      const pending: Intent = {
        workspaceId,
        sessionId: target.sessionId,
        expectedRevision,
        operationId,
        selection: selected,
        ...(head.selection &&
          speedOnly(head.selection, selected) && { preserveDefault: true }),
      };
      if (old.status === "committed") {
        const receipt = readReceipt(old.receipt, pending);
        if (
          head.revision !== receipt.revision ||
          !head.selection ||
          !same(head.selection, selected)
        )
          throw conflict();
        return this.view(workspaceId, target, head.revision, head.selection);
      }
      if (old.status !== "missing") throw invalid();
      this.requireReceiptCapacity();
      check();
      await this.save({ ...this.state, pending }, check);
      const committed = await this.recoverPending();
      if (!committed || committed.operationId !== operationId)
        throw new Error("native_chat_selection_retired");
      return this.view(
        workspaceId,
        target,
        committed.revision,
        committed.selection
      );
    });
  }

  /** Resolve a Welcome choice without creating or updating a draft. */
  async resolveNewChatChoice(workspaceId: string, profileId: string | null) {
    workspace(workspaceId);
    profile(profileId);
    const selected = await this.options.choice(workspaceId, profileId);
    if (selected.connectionId !== profileId) throw invalid();
    return selected;
  }

  /** Persist stable creation and first-input identities before creating a session. */
  prepareNewChat(
    workspaceId: string,
    draftId: string,
    choice: {
      profileId: string | null;
      effort: NativeChatEffort;
      speed?: NativeChatSpeed;
    },
    check: () => void
  ) {
    return this.exclusive(async () => {
      check();
      workspace(workspaceId);
      identity(draftId);
      profile(choice.profileId);
      const chosenEffort =
        choice.effort === "standard" ? "medium" : choice.effort;
      effort(chosenEffort);
      if (choice.speed !== undefined) validateSpeed(choice.speed);
      await this.recoverPending();
      await this.recoverWelcomeCreations();
      this.requireReceiptCapacity();
      if (this.state.drafts[draftId]) throw invalid();
      if (
        Object.keys(this.state.drafts).length -
          (this.state.completed?.length ?? 0) >=
        MAX_DRAFTS
      )
        throw new Error("native_chat_draft_limit");
      const submitted = {
        ...(await this.resolveNewChatChoice(workspaceId, choice.profileId)),
        effort: chosenEffort,
        ...(choice.speed &&
          choice.speed !== "standard" && {
            speed: choice.speed,
          }),
      };
      const selected =
        (await this.normalized(workspaceId, submitted)) ?? submitted;
      selection(selected);
      const promotion = chatCreation(draftId);
      check();
      await this.save({
        ...this.state,
        defaults: defaultPair(selected),
        drafts: {
          ...this.state.drafts,
          [draftId]: {
            workspaceId,
            revision: 1,
            selection: selected,
            promotion,
            welcome: true,
          },
        },
      });
      this.creatingWelcome.add(draftId);
      return { ...promotion, selection: selected };
    });
  }

  /** Persist stable creation and first-input identities before creating a session. */
  prepareCreation(
    workspaceId: string,
    draftId: string,
    check: () => void = () => {},
    initialApproval?: "automatic" | "manual",
    extensionId?: string,
    expectedRevision?: number
  ): Promise<
    Promotion & {
      selection: Selection;
      initialPermissionMode?: "approve_for_me" | "restricted";
      verifyManualApproval?: true;
    }
  > {
    return this.exclusive(async () => {
      check();
      workspace(workspaceId);
      identity(draftId);
      let draft = this.state.drafts[draftId];
      if (!draft || draft.workspaceId !== workspaceId || draft.welcome)
        throw invalid();
      if (extensionId !== undefined && !BUILTIN_EXTENSION_ID.test(extensionId))
        throw invalid();
      // Resume ordinary promotions with their original binding, including
      // promotions saved before built-in instructions were supported.
      if (
        draft.promotion?.extensionId !== undefined &&
        draft.promotion.extensionId !== extensionId
      )
        throw new Error("native_chat_extension_scope_changed");
      if (!draft.promotion) {
        if (
          expectedRevision !== undefined &&
          expectedRevision !== draft.revision
        )
          throw conflict();
        await this.recoverPending();
        this.requireReceiptCapacity();
        draft = await this.normalizeDraft(draftId, draft, check);
        const current = await this.currentChoice(
          workspaceId,
          draft.selection,
          check
        );
        const promotion: Promotion = {
          ...chatCreation(draftId, initialApproval === "automatic"),
          ...(extensionId !== undefined && { extensionId }),
        };
        draft = { ...draft, selection: current.selection, promotion };
        await this.save(
          {
            ...this.state,
            drafts: { ...this.state.drafts, [draftId]: draft },
          },
          current.check
        );
        current.check();
      }
      const promotion = this.state.drafts[draftId].promotion!;
      // Old and Manual promotions keep their original IDs. An Auto promotion
      // binds that decision to its native creation request without changing
      // the on-disk draft format or reinterpreting an in-flight legacy draft.
      const automaticReview =
        promotion.requestId === creationIdentity(draftId, "request-auto");
      const completed = this.state.completed?.includes(draftId);
      return {
        ...promotion,
        selection: { ...draft.selection },
        ...(automaticReview &&
          !completed && {
            initialPermissionMode:
              initialApproval === "manual" ? "restricted" : "approve_for_me",
          }),
        ...(completed &&
          initialApproval === "manual" && {
            verifyManualApproval: true as const,
          }),
      };
    });
  }

  finishCreation(workspaceId: string, draftId: string): Promise<void> {
    return this.exclusive(async () => {
      workspace(workspaceId);
      identity(draftId);
      await this.completeCreation(workspaceId, draftId);
      await this.acknowledge();
    }).finally(() => this.creatingWelcome.delete(draftId));
  }

  /** Safe at startup or before another explicit mutation; never starts a model. */
  recover(): Promise<void> {
    return this.exclusive(async () => {
      await this.recoverPending();
      await this.recoverWelcomeCreations();
    });
  }

  private async recoverWelcomeCreations(): Promise<void> {
    const abandoned = Object.entries(this.state.drafts).filter(
      ([id, draft]) =>
        draft.welcome &&
        !this.creatingWelcome.has(id) &&
        !this.state.completed?.includes(id)
    );
    // A Welcome review cannot survive its owner. Release abandoned draft slots
    // and settle the original receipts, without creating or granting a session.
    for (const [id, draft] of abandoned)
      await this.completeCreation(draft.workspaceId, id);
    if (abandoned.length) await this.acknowledge();
  }

  private async completeCreation(workspaceId: string, draftId: string) {
    const draft = this.state.drafts[draftId];
    if (!draft || draft.workspaceId !== workspaceId || !draft.promotion)
      throw invalid();
    const completed = this.state.completed ?? [];
    if (completed.includes(draftId)) return;
    // Keep the stable receipt for a lost response. A subsequent blank chat
    // gets a fresh identity rather than reusing the promoted draft.
    const current = { ...this.state.current };
    if (current[workspaceId] === draftId) delete current[workspaceId];
    const next = [...completed, draftId];
    const drafts = { ...this.state.drafts };
    for (const evicted of next.splice(
      0,
      Math.max(0, next.length - MAX_COMPLETED)
    ))
      delete drafts[evicted];
    await this.save({
      ...this.state,
      current,
      drafts,
      completed: next,
      acknowledgments: addAcknowledgment(this.state.acknowledgments, {
        workspaceId,
        sessionId: draft.promotion.sessionId,
        operationId: draft.promotion.requestId,
      }),
    });
  }

  private async recoverPending(
    admitMigration?: () => void
  ): Promise<NativeChatSelections.Receipt | null> {
    const pending = this.state.pending;
    if (pending) {
      const { workspaceId, sessionId, operationId } = pending;
      let outcome: Record<string, unknown>;
      try {
        outcome = record(
          await this.options.query(workspaceId, sessionId, "receipt", {
            operationId,
          })
        );
      } catch (error) {
        if (!retired(error)) throw error;
        await this.cancelPending(pending);
        return null;
      }
      if (outcome.status === "retired") {
        await this.cancelPending(pending);
        return null;
      }
      let committed: NativeChatSelections.Receipt;
      if (outcome.status === "committed")
        committed = readReceipt(outcome.receipt, pending);
      else if (outcome.status === "missing") {
        if (pending.renewal || pending.migration) {
          // Recovery may observe and clean up a receipt, but fresh approval
          // from the same call is required to publish this automatic update.
          if (!admitMigration) {
            await this.cancelPending(pending);
            return null;
          }
          try {
            admitMigration();
          } catch (error) {
            await this.cancelPending(pending);
            throw error;
          }
        }
        try {
          committed = readReceipt(
            await this.options.query(workspaceId, sessionId, "update", {
              expectedRevision: pending.expectedRevision,
              operationId,
              selection: pending.selection,
              ...(pending.migration && { migration: true }),
            }),
            pending
          );
        } catch (error) {
          // Only a definitive conflict/retirement cancels the durable intent.
          // Timeout/unknown outcome remains recoverable with this exact ID.
          if (terminal(error)) {
            await this.save({ ...this.state, pending: null });
          }
          throw error;
        }
      } else throw invalid();
      // An older outcome proves that operation committed, not that it is the
      // current selection. Another client may have superseded it while Main
      // was disconnected. It cannot become a new app-default edit on recovery.
      let head: NativeChatSelections.Snapshot;
      try {
        head = readSnapshot(
          await this.options.query(workspaceId, sessionId, "inspect"),
          sessionId
        );
      } catch (error) {
        if (!retired(error)) throw error;
        await this.cancelPending(pending);
        return null;
      }
      if (
        head.revision !== committed.revision ||
        !head.selection ||
        !same(head.selection, committed.selection)
      ) {
        await this.cancelPending(pending);
        throw conflict();
      }
      await this.save({
        ...this.state,
        defaults: pending.preserveDefault
          ? this.state.defaults
          : defaultPair(committed.selection),
        pending: null,
        acknowledgments: addAcknowledgment(this.state.acknowledgments, {
          workspaceId,
          sessionId,
          operationId,
        }),
      });
      // Cleanup failure cannot roll back a finalized pair. Keep its ack intent
      // for recovery; it never reapplies an old selection or default.
      await this.acknowledge();
      return committed;
    }
    await this.acknowledge();
    return null;
  }

  private async cancelPending(pending: Intent): Promise<void> {
    const { workspaceId, sessionId, operationId } = pending;
    await this.save({
      ...this.state,
      pending: null,
      acknowledgments: addAcknowledgment(this.state.acknowledgments, {
        workspaceId,
        sessionId,
        operationId,
      }),
    });
    await this.acknowledge();
  }

  private requireReceiptCapacity(): void {
    const completed = new Set(this.state.completed);
    const promotions = Object.entries(this.state.drafts).filter(
      ([id, draft]) => draft.promotion && !completed.has(id)
    ).length;
    if (this.state.acknowledgments.length + promotions >= MAX_ACKNOWLEDGMENTS)
      throw new Error("native_chat_selection_receipt_limit");
  }

  private async acknowledge(): Promise<void> {
    for (const item of this.state.acknowledgments) {
      try {
        await this.options.query(item.workspaceId, item.sessionId, "ack", {
          operationId: item.operationId,
        });
      } catch {
        continue;
      }
      await this.save({
        ...this.state,
        acknowledgments: this.state.acknowledgments.filter(
          (candidate) => candidate !== item
        ),
      });
    }
  }

  private async view(
    workspaceId: string,
    target: NativeChatSelections.Target,
    revision: number,
    selected: Selection | null
  ): Promise<NativeChatSelections.View> {
    const current =
      selected &&
      (await this.currentChoice(workspaceId, selected, () => {}).catch(
        () => null
      ));
    return {
      target,
      revision,
      selection: selected && {
        profileId: selected.connectionId,
        modelId: selected.model,
        effort: selected.effort,
        ...(selected.speed && { speed: selected.speed }),
      },
      available: !!current,
    };
  }

  private async sessionChoice(
    workspaceId: string,
    snapshot: NativeChatSelections.Snapshot,
    check: () => void,
    allowMigration: boolean
  ) {
    const legacy =
      !snapshot.selection && snapshot.legacy
        ? await this.options.legacy?.(workspaceId, snapshot.legacy)
        : null;
    const proven = legacy && "persist" in legacy ? legacy.selection : null;
    const selection =
      snapshot.selection ??
      (legacy && "persist" in legacy ? legacy.selection : legacy) ??
      null;
    check();
    if (!selection || !allowMigration || snapshot.deliveryPending)
      return { revision: snapshot.revision, selection };
    const normalized =
      proven ?? (await this.normalized(workspaceId, selection));
    check();
    if (!normalized) return { revision: snapshot.revision, selection };
    await this.recoverPending();
    this.requireReceiptCapacity();
    advancingRevision(snapshot.revision);
    const pending: Intent = {
      workspaceId,
      sessionId: snapshot.sessionId,
      expectedRevision: snapshot.revision,
      operationId: randomUUID(),
      selection: normalized,
      preserveDefault: true,
      migration: true,
    };
    check();
    await this.save({ ...this.state, pending }, check);
    const committed = await this.recoverPending(check);
    check();
    if (!committed || committed.operationId !== pending.operationId)
      throw new Error("native_chat_selection_retired");
    return {
      revision: committed.revision,
      selection: committed.selection,
      migrated: true as const,
    };
  }

  private async normalized(
    workspaceId: string | undefined,
    selected: Selection
  ) {
    const current = await this.options.normalize?.(workspaceId, selected);
    if (
      !current ||
      current.model !== selected.model ||
      current.connectionId === selected.connectionId
    )
      return null;
    return { ...selected, connectionId: current.connectionId };
  }

  private async normalizeDefaults(workspaceId?: string, check?: () => void) {
    const defaults = this.state.defaults;
    const normalized =
      defaults &&
      ((await this.normalized(workspaceId, defaults)) ??
        (workspaceId ? await this.normalized(undefined, defaults) : null));
    check?.();
    if (normalized)
      await this.save({ ...this.state, defaults: normalized }, check);
  }

  private async normalizeDraft(id: string, draft: Draft, check: () => void) {
    const normalized = await this.normalized(
      draft.workspaceId,
      draft.selection
    );
    check();
    if (!normalized) return draft;
    const migrated = {
      ...draft,
      selection: normalized,
      ...(draft.operationId && {
        legacyOperationSelection:
          draft.legacyOperationSelection ?? draft.selection,
      }),
    };
    const defaults = this.state.defaults;
    await this.save(
      {
        ...this.state,
        defaults:
          defaults?.connectionId === draft.selection.connectionId &&
          defaults.model === draft.selection.model
            ? { ...defaults, connectionId: normalized.connectionId }
            : defaults,
        drafts: { ...this.state.drafts, [id]: migrated },
      },
      check
    );
    return migrated;
  }

  private async currentChoice(
    workspaceId: string,
    selected: Selection,
    check: () => void
  ) {
    const exact = await this.options
      .choice(workspaceId, selected.connectionId)
      .catch(() => null);
    check();
    if (
      exact?.connectionId === selected.connectionId &&
      exact.model === selected.model
    )
      return { selection: selected, check };
    throw unavailable();
  }

  private async save(next: State, check?: () => void): Promise<void> {
    parseState(next);
    const text = `${JSON.stringify(next)}\n`;
    if (Buffer.byteLength(text) > MAX_BYTES) throw invalid();
    await this.requireCurrent();
    await durableWrite(
      this.filename,
      text,
      async () => {
        await this.requireCurrent();
        check?.();
      },
      () => {
        // Rename may have succeeded even if the following directory sync fails.
        // Retain the exact published state, and require its durability before
        // another native mutation or acknowledgment is allowed.
        this.persisted = text;
        this.state = next;
        this.unsynced = true;
      }
    );
    this.unsynced = false;
    this.confirmedDefaults = next.defaults;
  }

  private async requireCurrent(): Promise<void> {
    if ((await readPrivate(this.filename)) !== this.persisted)
      throw new Error("native_chat_selection_storage_changed");
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() =>
      fileExclusive(this.filename, async () => {
        await this.requireCurrent();
        if (this.unsynced) {
          await syncDirectory(path.dirname(this.filename));
          this.unsynced = false;
          this.confirmedDefaults = this.state.defaults;
        }
        return run();
      })
    );
    this.queue = result.then(
      () => {},
      () => {}
    );
    return result;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  return value as Record<string, unknown>;
}
function keys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): void {
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(
      (key) => !required.includes(key) && !optional.includes(key)
    )
  )
    throw invalid();
}
function identity(value: unknown): asserts value is string {
  if (typeof value !== "string" || !UUID.test(value)) throw invalid();
}
function sessionIdentity(value: unknown): asserts value is string {
  if (typeof value !== "string" || !MODEL.test(value)) throw invalid();
}
function validateTarget(
  value: unknown
): asserts value is NativeChatSelections.Target {
  const target = record(value);
  if (Object.keys(target).length !== 1) throw invalid();
  if (Object.hasOwn(target, "sessionId")) sessionIdentity(target.sessionId);
  else identity(target.draftId);
}
function workspace(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw invalid();
}
function revision(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid();
}
function advancingRevision(value: unknown): asserts value is number {
  revision(value);
  if (value === Number.MAX_SAFE_INTEGER) throw invalid();
}
function profile(value: unknown): asserts value is string | null {
  if (value !== null && (typeof value !== "string" || !PROFILE.test(value)))
    throw invalid();
}
function effort(value: unknown): asserts value is NativeChatEffort {
  if (!EFFORTS.has(value as string)) throw invalid();
}
function selection(value: unknown): asserts value is Selection {
  const v = record(value);
  profile(v.connectionId);
  effort(v.effort);
  if (v.speed !== undefined) validateSpeed(v.speed);
  if (
    typeof v.model !== "string" ||
    !MODEL.test(v.model) ||
    Object.keys(v).length !== 3 + Number(v.speed !== undefined)
  )
    throw invalid();
}
export function validateSpeed(
  value: unknown
): asserts value is NativeChatSpeed {
  if (value !== "standard" && value !== "fast" && value !== "ultrafast")
    throw invalid();
}
function defaultPair({ connectionId, model, effort }: Selection): Selection {
  return { connectionId, model, effort };
}
function speedOnly(a: Selection, b: Selection): boolean {
  return samePair(a, b) && (a.speed ?? "standard") !== (b.speed ?? "standard");
}
function same(a: Selection, b: Selection): boolean {
  return samePair(a, b) && (a.speed ?? "standard") === (b.speed ?? "standard");
}
function samePair(a: Selection, b: Selection): boolean {
  return (
    a.connectionId === b.connectionId &&
    a.model === b.model &&
    a.effort === b.effort
  );
}
function readSnapshot(
  value: unknown,
  sessionId: string
): NativeChatSelections.Snapshot {
  const v = record(value);
  revision(v.revision);
  keys(
    v,
    ["sessionId", "revision", "selection"],
    ["legacy", "deliveryPending"]
  );
  if (v.sessionId !== sessionId) throw invalid();
  if (v.selection !== null) selection(v.selection);
  if ((v.revision === 0) !== (v.selection === null)) throw invalid();
  if (
    v.deliveryPending !== undefined &&
    (v.deliveryPending !== true || !v.selection)
  )
    throw invalid();
  if (v.legacy !== undefined) {
    const legacy = record(v.legacy);
    keys(
      legacy,
      ["model", "effort", "principal", "scope"],
      ["matchesCurrent", "speed"]
    );
    if (typeof legacy.model !== "string" || !MODEL.test(legacy.model))
      throw invalid();
    effort(legacy.effort);
    if (legacy.speed !== undefined) validateSpeed(legacy.speed);
    for (const name of ["principal", "scope"])
      if (
        legacy[name] !== null &&
        (typeof legacy[name] !== "string" || !MODEL.test(legacy[name]))
      )
        throw invalid();
    if (
      legacy.matchesCurrent !== undefined &&
      typeof legacy.matchesCurrent !== "boolean"
    )
      throw invalid();
  }
  return v as NativeChatSelections.Snapshot;
}
function readReceipt(
  value: unknown,
  intent: Intent
): NativeChatSelections.Receipt {
  const v = record(value);
  revision(v.revision);
  selection(v.selection);
  keys(v, ["sessionId", "operationId", "revision", "selection"]);
  if (
    v.sessionId !== intent.sessionId ||
    v.operationId !== intent.operationId ||
    v.revision !== intent.expectedRevision + 1 ||
    !same(v.selection, intent.selection)
  )
    throw invalid();
  return v as NativeChatSelections.Receipt;
}
function parseState(value: unknown): State {
  const v = record(value);
  keys(
    v,
    ["version", "defaults", "drafts", "current", "pending", "acknowledgments"],
    ["completed"]
  );
  if (v.version !== 1) throw invalid();
  if (v.defaults !== null) selection(v.defaults);
  const drafts = record(v.drafts),
    current = record(v.current);
  const completed = v.completed ?? [];
  if (
    !Array.isArray(completed) ||
    completed.length > MAX_COMPLETED ||
    new Set(completed).size !== completed.length ||
    Object.keys(drafts).length - completed.length > MAX_DRAFTS
  )
    throw invalid();
  for (const [id, raw] of Object.entries(drafts)) {
    identity(id);
    const draft = record(raw);
    workspace(draft.workspaceId);
    revision(draft.revision);
    selection(draft.selection);
    keys(
      draft,
      ["workspaceId", "revision", "selection"],
      ["operationId", "legacyOperationSelection", "promotion", "welcome"]
    );
    if (draft.revision === 0) throw invalid();
    if (
      draft.welcome !== undefined &&
      (draft.welcome !== true || !draft.promotion)
    )
      throw invalid();
    if (draft.operationId !== undefined) identity(draft.operationId);
    if (draft.legacyOperationSelection !== undefined) {
      selection(draft.legacyOperationSelection);
      if (
        !draft.operationId ||
        draft.legacyOperationSelection.connectionId ===
          draft.selection.connectionId ||
        !same(
          {
            ...draft.legacyOperationSelection,
            connectionId: draft.selection.connectionId,
          },
          draft.selection
        )
      )
        throw invalid();
    }
    if (draft.promotion !== undefined) {
      const promotion = record(draft.promotion);
      keys(
        promotion,
        ["sessionId", "requestId", "firstInputId"],
        ["extensionId"]
      );
      sessionIdentity(promotion.sessionId);
      identity(promotion.requestId);
      identity(promotion.firstInputId);
      if (
        promotion.extensionId !== undefined &&
        (typeof promotion.extensionId !== "string" ||
          !BUILTIN_EXTENSION_ID.test(promotion.extensionId))
      )
        throw invalid();
    }
  }
  for (const id of completed) {
    identity(id);
    if (!record(drafts[id]).promotion) throw invalid();
  }
  for (const [key, id] of Object.entries(current)) {
    workspace(key);
    identity(id);
    if (completed.includes(id) || record(drafts[id]).workspaceId !== key)
      throw invalid();
  }
  if (v.pending !== null) {
    const p = record(v.pending);
    workspace(p.workspaceId);
    sessionIdentity(p.sessionId);
    identity(p.operationId);
    advancingRevision(p.expectedRevision);
    selection(p.selection);
    if (
      (p.preserveDefault !== undefined && p.preserveDefault !== true) ||
      (p.renewal !== undefined &&
        (p.renewal !== true || p.preserveDefault !== true)) ||
      (p.migration !== undefined &&
        (p.migration !== true ||
          p.preserveDefault !== true ||
          p.renewal !== undefined))
    )
      throw invalid();
    keys(
      p,
      [
        "workspaceId",
        "sessionId",
        "expectedRevision",
        "operationId",
        "selection",
      ],
      ["preserveDefault", "renewal", "migration"]
    );
  }
  if (
    !Array.isArray(v.acknowledgments) ||
    v.acknowledgments.length > MAX_ACKNOWLEDGMENTS
  )
    throw invalid();
  for (const raw of v.acknowledgments) {
    const a = record(raw);
    workspace(a.workspaceId);
    sessionIdentity(a.sessionId);
    identity(a.operationId);
    keys(a, ["workspaceId", "sessionId", "operationId"]);
  }
  return v as unknown as State;
}
function creationIdentity(
  draftId: string,
  purpose: "session" | "request" | "request-auto" | "input"
): string {
  const bytes = createHash("sha256")
    .update(`grida.desktop.chat-draft.v1\0${draftId}\0${purpose}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function chatCreation(draftId: string, automaticReview = false) {
  return {
    sessionId: creationIdentity(draftId, "session"),
    requestId: creationIdentity(
      draftId,
      automaticReview ? "request-auto" : "request"
    ),
    firstInputId: creationIdentity(draftId, "input"),
  };
}
function addAcknowledgment(
  items: State["acknowledgments"],
  item: State["acknowledgments"][number]
): State["acknowledgments"] {
  if (
    items.some(
      (old) =>
        old.workspaceId === item.workspaceId &&
        old.sessionId === item.sessionId &&
        old.operationId === item.operationId
    )
  )
    return items;
  if (items.length >= MAX_ACKNOWLEDGMENTS)
    throw new Error("native_chat_selection_receipt_limit");
  return [...items, item];
}
function retired(error: unknown): boolean {
  return (
    error instanceof Error &&
    /(?:selection_retired|session_missing|session_identity_retired)\b/.test(
      error.message
    )
  );
}
function deliveryPending(error: unknown): boolean {
  return (
    error instanceof Error && /selection_delivery_pending\b/.test(error.message)
  );
}
function terminal(error: unknown): boolean {
  return (
    retired(error) ||
    deliveryPending(error) ||
    (error instanceof Error &&
      /selection_(?:revision_changed|conflict|invalid|operation_reused|receipt_limit)\b/.test(
        error.message
      ))
  );
}
function fileExclusive<T>(filename: string, run: () => Promise<T>): Promise<T> {
  const result = (fileQueues.get(filename) ?? Promise.resolve()).then(run);
  const settled = result.then(
    () => {},
    () => {}
  );
  fileQueues.set(filename, settled);
  void settled.then(() => {
    if (fileQueues.get(filename) === settled) fileQueues.delete(filename);
  });
  return result;
}
async function safeDirectory(directory: string): Promise<void> {
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o022) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw invalid();
}
async function syncDirectory(directory: string): Promise<void> {
  await safeDirectory(directory);
  const handle = await fs.open(
    directory,
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0)
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function durableWrite(
  filename: string,
  text: string,
  beforePublish: () => Promise<void>,
  published: () => void
): Promise<void> {
  const directory = path.dirname(filename);
  await safeDirectory(directory);
  const temporary = path.join(
    directory,
    `.chat-selections-${randomUUID()}.tmp`
  );
  let handle;
  let renamed = false;
  try {
    handle = await fs.open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600
    );
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await beforePublish();
    await fs.rename(temporary, filename);
    renamed = true;
    published();
    await syncDirectory(directory);
  } finally {
    await handle?.close();
    if (!renamed) await fs.unlink(temporary).catch(() => {});
  }
}
async function readPrivate(filename: string): Promise<string | null> {
  let before;
  try {
    before = await fs.lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw invalid();
  }
  if (!before.isFile() || before.isSymbolicLink()) throw invalid();
  let handle;
  try {
    handle = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw invalid();
  }
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > MAX_BYTES ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()) ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino
    )
      throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        length
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const current = await fs.lstat(filename);
    const after = await handle.stat();
    if (
      length !== stat.size ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs
    )
      throw invalid();
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, length)
    );
  } catch {
    throw invalid();
  } finally {
    await handle.close();
  }
}
function invalid(): Error {
  return new Error("native_chat_selection_invalid");
}
function conflict(): Error {
  return new Error("native_chat_selection_revision_changed");
}
function unavailable(): Error {
  return new Error("native_chat_selection_unavailable");
}
