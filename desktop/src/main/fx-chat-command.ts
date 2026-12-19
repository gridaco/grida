// GRIDA-SEC-004 / GRIDA-SEC-014 — retain each authorized FX operation under its originating command.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  Fx,
  FxHostFileTransfer,
  FxHostOperation,
  FxHostReceipt,
  FxHostDelivery,
  FxHostOperationStatus,
  FxHostOutput,
  FxHostSession,
  HostedCapability,
  HostedRouteEntry,
} from "@grida/fx";
import { DatabaseSync } from "node:sqlite";
import { noAcl } from "./native-agent-files";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeChatOutputs } from "./native-chat-outputs";
import type { ImageGenerationProvider } from "./native-image-generation";

export type FxCommandScope = Readonly<{
  sessionId: string;
  turnId: string;
  callId: string;
  imageBinding: string;
  toolCallId: string;
}>;
export type FxByokFunding = Readonly<{
  provider: ImageGenerationProvider;
  fundingId: string;
}>;
export type FxSubscriptionFunding = Readonly<{
  provider: "chatgpt-subscription";
  fundingId: string;
}>;
export type FxFunding = FxByokFunding | FxSubscriptionFunding;
export type FxCommandOutput = Awaited<
  ReturnType<NativeChatOutputs["publishFile"]>
> & { name: string };
export type FxMediaCapability = HostedCapability | "image.edit";
export type FxCommandActivity = Readonly<{
  id: string;
  kind: "call" | "workflow";
  status: FxHostOperationStatus | "authorized" | "accepted";
  capability?: FxMediaCapability;
  provider?: FxFunding["provider"];
  prompt?: string;
  placement?: "pending" | "unavailable";
  outputs?: readonly FxCommandOutput[];
}>;
export type FxCommandHooks = Readonly<{
  onActivity?: () => void;
  allowNewGeneration?: () => boolean;
  checkAuthoredImageTurn?: () => Promise<boolean>;
  authorizeFiles?: (
    transfer: FxHostFileTransfer,
    route: { provider: ImageGenerationProvider; model: string }
  ) => Promise<boolean>;
  authorizeSpend?: (operation: FxHostOperation) => Promise<number | undefined>;
  placeFile?: (
    output: FxHostOutput,
    retained: FxCommandOutput
  ) => Promise<string>;
}>;
export type FxCommandPolicy = FxFunding &
  Readonly<{
    routes: readonly {
      entry: HostedRouteEntry<FxMediaCapability>;
      maxUsd: number;
      funding?: FxFunding;
    }[];
    defaults: Readonly<Record<string, HostedRouteEntry["route"]>>;
  }>;
type EditInput = Readonly<{
  digest: string;
  size: number;
  prompt: string;
  stage?: string;
}>;
type Entry = Readonly<{
  kind: "call" | "workflow";
  planId: string;
  maxUsd: number;
  capability?: FxMediaCapability;
  provider?: FxFunding["provider"];
  edit?: EditInput;
}>;
const OPERATION = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
export const EDIT_STAGE =
  /^image-edit-([1-9][0-9]{0,9})-([0-9a-f]{64})-[A-Za-z0-9]{6}$/;

function stageForSession(stage: unknown, sessionId: string): stage is string {
  return (
    typeof stage === "string" &&
    EDIT_STAGE.exec(stage)?.[2] ===
      createHash("sha256").update(sessionId).digest("hex")
  );
}

export class FxReconciliationBusy extends Error {
  constructor() {
    super("fx_chat_reconciliation_busy");
  }
}

type RecoverySession = Pick<FxHostSession, "status" | "collect" | "deliver">;

/** A single private journal links native tool rows and FX receipts before spend. */
export class FxChatJournal {
  // FX 0.15 does not expose cancellation for session status/collect/deliver.
  // Keep each outstanding SDK subprocess accounted for even when its caller
  // times out. A later caller can inspect the journal without starting another.
  private static readonly running = new Set<string>();

  private constructor(
    readonly db: DatabaseSync,
    private readonly file: string
  ) {}

  async operation(
    session: RecoverySession,
    verb: "status" | "collect" | "deliver",
    id: string,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const key = this.file + ":" + id;
    if (FxChatJournal.running.has(key) || FxChatJournal.running.size >= 32)
      throw new FxReconciliationBusy();
    FxChatJournal.running.add(key);
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const pending = Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return session[verb](id);
        })
        .finally(() => FxChatJournal.running.delete(key));
      return await Promise.race([pending, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  static async open(root: string) {
    await requirePrivateDirectory(root);
    const file = path.join(root, "commands.sqlite");
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const location = file + suffix;
      const handle = await fs
        .open(
          location,
          constants.O_RDWR |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK |
            (suffix ? 0 : constants.O_CREAT),
          0o600
        )
        .catch((error: NodeJS.ErrnoException) => {
          if (suffix && error.code === "ENOENT") return;
          throw error;
        });
      if (!handle) continue;
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.uid !== process.geteuid?.() ||
          (stat.mode & 0o7777) !== 0o600
        )
          throw new Error("fx_chat_journal_invalid");
        await noAcl(location);
      } finally {
        await handle.close();
      }
    }
    const db = new DatabaseSync(file, { allowExtension: false });
    try {
      db.exec(`
        PRAGMA trusted_schema=OFF;
        PRAGMA foreign_keys=ON;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS direct_calls (id TEXT PRIMARY KEY, session TEXT NOT NULL, details TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS commands (
          authority TEXT PRIMARY KEY, session TEXT NOT NULL, turn TEXT NOT NULL, tool TEXT NOT NULL,
          invocation TEXT NOT NULL, binding TEXT NOT NULL, policy TEXT NOT NULL, owner TEXT NOT NULL,
          UNIQUE(session,turn,tool)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS operations (
          id TEXT PRIMARY KEY, authority TEXT NOT NULL REFERENCES commands(authority) ON DELETE CASCADE,
          kind TEXT NOT NULL, plan TEXT NOT NULL, ceiling REAL NOT NULL,
          status TEXT NOT NULL, outputs TEXT, delivered INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX IF NOT EXISTS operation_command ON operations(authority);
        CREATE TABLE IF NOT EXISTS media_calls (
          id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE CASCADE,
          capability TEXT NOT NULL, prompt TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS media_call_providers (
          id TEXT PRIMARY KEY REFERENCES media_calls(id) ON DELETE CASCADE,
          provider TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS subscription_edit_inputs (
          id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE CASCADE,
          digest TEXT NOT NULL, size INTEGER NOT NULL, call_key TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS prepared_reference_inputs (
          id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE CASCADE,
          digest TEXT NOT NULL, size INTEGER NOT NULL, call_key TEXT,
          stage TEXT UNIQUE, dispatch_started INTEGER NOT NULL DEFAULT 0,
          terminal INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS subscription_edit_intents (
          authority TEXT PRIMARY KEY, session TEXT NOT NULL,
          declined INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS native_reference_calls (
          authority TEXT PRIMARY KEY,
          session TEXT NOT NULL, turn TEXT NOT NULL, output_id TEXT NOT NULL,
          outcome TEXT NOT NULL DEFAULT 'uncertain'
        ) STRICT;
        CREATE INDEX IF NOT EXISTS native_reference_turn ON native_reference_calls(session,turn);
        CREATE TABLE IF NOT EXISTS subscription_images (
          session TEXT NOT NULL, turn TEXT NOT NULL,
          id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE CASCADE,
          dispatch_started INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(session,turn)
        ) STRICT;
      `);
      return new FxChatJournal(db, file);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  forget(sessionId: string) {
    this.db.prepare("DELETE FROM commands WHERE session=?").run(sessionId);
    this.db.prepare("DELETE FROM direct_calls WHERE session=?").run(sessionId);
    this.db
      .prepare("DELETE FROM subscription_edit_intents WHERE session=?")
      .run(sessionId);
    this.db
      .prepare("DELETE FROM native_reference_calls WHERE session=?")
      .run(sessionId);
  }

  editStages(sessionId?: string, unfinishedOnly = false) {
    return this.db
      .prepare(`
      SELECT p.stage,c.session FROM prepared_reference_inputs p JOIN operations o USING(id)
      JOIN commands c USING(authority)
      WHERE p.stage IS NOT NULL AND ($session IS NULL OR c.session=$session)
      AND ($unfinishedOnly=0 OR p.terminal=0)`)
      .all({
        session: sessionId ?? null,
        unfinishedOnly: Number(unfinishedOnly),
      })
      .flatMap(({ stage, session }) =>
        stageForSession(stage, String(session)) ? [stage] : []
      );
  }

  scope(
    session: string,
    turn: string,
    tool: string,
    id: string,
    kind: FxCommandActivity["kind"]
  ): FxCommandScope | undefined {
    const row = this.db
      .prepare(`
      SELECT c.invocation,c.binding FROM commands c JOIN operations o USING(authority)
      LEFT JOIN subscription_edit_inputs e ON e.id=o.id
      LEFT JOIN prepared_reference_inputs p ON p.id=o.id
      WHERE c.session=? AND c.turn=? AND c.tool=? AND o.id=?
      AND (CASE WHEN e.id IS NULL AND p.id IS NULL THEN o.kind ELSE 'call' END)=?`)
      .get(session, turn, tool, id, kind);
    return (
      row && {
        sessionId: session,
        turnId: turn,
        toolCallId: tool,
        callId: String(row.invocation),
        imageBinding: String(row.binding),
      }
    );
  }

  activity(
    session: string,
    turn: string,
    tool: string,
    page?: { authority: string; id: string }
  ): FxCommandActivity[] {
    return this.db
      .prepare(`
      SELECT o.id,CASE WHEN r.id IS NULL THEN o.kind ELSE 'call' END AS kind,
        o.status,o.outputs,m.capability,m.prompt,
        coalesce(p.provider, json_extract(c.policy,'$.provider')) AS provider
      FROM commands c JOIN operations o USING(authority) LEFT JOIN media_calls m ON m.id=o.id
      LEFT JOIN media_call_providers p ON p.id=m.id
      LEFT JOIN prepared_reference_inputs r ON r.id=o.id
      WHERE c.session=$session AND c.turn=$turn AND c.tool=$tool
      AND ($id IS NULL OR (c.authority=$authority AND o.id=$id)) ORDER BY o.rowid`)
      .all({
        session,
        turn,
        tool,
        id: page?.id ?? null,
        authority: page?.authority ?? null,
      })
      .map((row) => ({
        id: String(row.id),
        kind: row.kind as FxCommandActivity["kind"],
        status:
          row.status === "awaiting_placement"
            ? "recoverable"
            : (row.status as FxCommandActivity["status"]),
        ...(row.status === "awaiting_placement" && {
          placement: "pending" as const,
        }),
        ...((row.capability === "image.generate" ||
          row.capability === "video.generate" ||
          row.capability === "image.edit") && {
          capability: row.capability,
          ...((row.provider === "chatgpt-subscription" ||
            row.provider === "openrouter" ||
            row.provider === "vercel") && {
            provider: row.provider,
          }),
        }),
        ...(typeof row.prompt === "string" && { prompt: row.prompt }),
        ...(typeof row.outputs === "string" && {
          outputs: JSON.parse(row.outputs) as FxCommandOutput[],
        }),
      }));
  }
}

export class FxChatCommand {
  readonly authority: string;
  private readonly owner = randomUUID();

  constructor(
    private readonly journal: FxChatJournal,
    readonly scope: FxCommandScope,
    private readonly outputs: NativeChatOutputs
  ) {
    if (
      !ID.test(scope.sessionId) ||
      !ID.test(scope.turnId) ||
      !ID.test(scope.callId) ||
      !ID.test(scope.toolCallId) ||
      !HASH.test(scope.imageBinding)
    )
      throw new Error("fx_chat_command_invalid");
    this.authority = hash([
      "desktop-fx-command-v1",
      scope.sessionId,
      scope.turnId,
      scope.callId,
      scope.toolCallId,
      scope.imageBinding,
    ]);
  }

  policy(): FxCommandPolicy | undefined {
    const row = this.journal.db
      .prepare("SELECT policy FROM commands WHERE authority=?")
      .get(this.authority);
    return row && (JSON.parse(String(row.policy)) as FxCommandPolicy);
  }

  private authorize(id: string, entry: Entry, policy: FxCommandPolicy) {
    const { sessionId, turnId, toolCallId, callId, imageBinding } = this.scope;
    const { db } = this.journal;
    db.exec("BEGIN IMMEDIATE");
    try {
      const subscription = entry.provider === "chatgpt-subscription";
      const imagesBlocked = subscription
        ? this.turnHasImage()
        : (entry.capability === "image.generate" ||
            entry.kind === "workflow") &&
          this.turnHasSubscriptionImage();
      if (imagesBlocked || (entry.edit && this.editIntent()?.declined !== 0)) {
        db.exec("ROLLBACK");
        return false;
      }
      const admitted = db
        .prepare(
          "INSERT INTO commands VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(authority) DO UPDATE SET owner=excluded.owner WHERE commands.owner=excluded.owner"
        )
        .run(
          this.authority,
          sessionId,
          turnId,
          toolCallId,
          callId,
          imageBinding,
          JSON.stringify(policy),
          this.owner
        );
      if (!admitted.changes) throw new Error("fx_command_already_launched");
      db.prepare(
        "INSERT INTO operations(id,authority,kind,plan,ceiling,status) VALUES(?,?,?,?,?,'authorized')"
      ).run(id, this.authority, entry.kind, entry.planId, entry.maxUsd);
      if (entry.capability)
        db.prepare(
          "INSERT INTO media_calls(id,capability,prompt) VALUES(?,?,?)"
        ).run(id, entry.capability, entry.edit?.prompt ?? null);
      if (entry.capability && entry.provider)
        db.prepare(
          "INSERT INTO media_call_providers(id,provider) VALUES(?,?)"
        ).run(id, entry.provider);
      if (entry.edit?.stage)
        db.prepare(
          "INSERT INTO prepared_reference_inputs(id,digest,size,stage) VALUES(?,?,?,?)"
        ).run(id, entry.edit.digest, entry.edit.size, entry.edit.stage);
      else if (entry.edit)
        db.prepare(
          "INSERT INTO subscription_edit_inputs(id,digest,size) VALUES(?,?,?)"
        ).run(id, entry.edit.digest, entry.edit.size);
      if (subscription)
        db.prepare(
          "INSERT INTO subscription_images(session,turn,id) VALUES(?,?,?)"
        ).run(sessionId, turnId, id);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  private turnHasImage() {
    const { sessionId, turnId } = this.scope;
    const { db } = this.journal;
    return !!(
      db
        .prepare(
          "SELECT 1 FROM native_reference_calls WHERE session=? AND turn=? LIMIT 1"
        )
        .get(sessionId, turnId) ??
      db
        .prepare(`
        SELECT 1 FROM commands c JOIN operations o USING(authority)
        LEFT JOIN media_calls m ON m.id=o.id
        WHERE c.session=? AND c.turn=? AND (m.capability IN ('image.generate','image.edit') OR o.kind='workflow')
        LIMIT 1`)
        .get(sessionId, turnId)
    );
  }

  private turnHasSubscriptionImage() {
    return !!this.journal.db
      .prepare("SELECT 1 FROM subscription_images WHERE session=? AND turn=?")
      .get(this.scope.sessionId, this.scope.turnId);
  }

  editIntent() {
    return this.journal.db
      .prepare(
        "SELECT declined FROM subscription_edit_intents WHERE authority=?"
      )
      .get(this.authority);
  }

  reserveEditIntent(byok = false) {
    if (byok ? this.turnHasSubscriptionImage() : this.turnHasImage())
      return false;
    // One intent fences review and dispatch for this tool invocation.
    return !!this.journal.db
      .prepare(
        "INSERT OR IGNORE INTO subscription_edit_intents(authority,session) VALUES(?,?)"
      )
      .run(this.authority, this.scope.sessionId).changes;
  }

  declineEditIntent() {
    this.journal.db
      .prepare(
        "UPDATE subscription_edit_intents SET declined=1 WHERE authority=?"
      )
      .run(this.authority);
  }

  nativeReference() {
    const row = this.journal.db
      .prepare(
        "SELECT output_id,outcome FROM native_reference_calls WHERE authority=?"
      )
      .get(this.authority);
    return (
      row && { outputId: String(row.output_id), outcome: String(row.outcome) }
    );
  }

  editOperation() {
    const row = this.journal.db
      .prepare(`
      SELECT o.id,o.status,p.stage,p.terminal,p.id AS prepared,
        coalesce(p.dispatch_started,s.dispatch_started) AS dispatch_started
      FROM operations o LEFT JOIN subscription_edit_inputs e USING(id)
      LEFT JOIN subscription_images s USING(id) LEFT JOIN prepared_reference_inputs p USING(id)
      WHERE o.authority=? AND (e.id IS NOT NULL OR p.id IS NOT NULL)`)
      .get(this.authority);
    return (
      row && {
        id: String(row.id),
        status: row.status,
        dispatched: row.dispatch_started === 1,
        prepared: row.prepared !== null,
        terminal: row.terminal === 1,
        stage: stageForSession(row.stage, this.scope.sessionId)
          ? row.stage
          : undefined,
      }
    );
  }

  clearEditStage(stage: string) {
    this.journal.db
      .prepare(`
      UPDATE prepared_reference_inputs SET stage=NULL
      WHERE terminal=1 AND stage=? AND id IN (SELECT id FROM operations WHERE authority=?)`)
      .run(stage, this.authority);
  }

  private finishEditStage(id: string) {
    this.journal.db
      .prepare(`
      UPDATE prepared_reference_inputs SET terminal=1
      WHERE id=? AND id IN (SELECT id FROM operations WHERE authority=?)`)
      .run(id, this.authority);
  }

  settleUnpublishedEdit(hooks: FxCommandHooks) {
    const result = this.journal.db
      .prepare(`
      WITH edits(id,dispatched,prepared) AS (
        SELECT s.id,s.dispatch_started,0 FROM subscription_images s
        JOIN subscription_edit_inputs e USING(id)
        UNION ALL
        SELECT id,dispatch_started,1 FROM prepared_reference_inputs
      )
      UPDATE operations SET status=CASE edits.dispatched WHEN 1 THEN 'uncertain' ELSE 'failed' END
      FROM edits WHERE operations.id=edits.id AND operations.authority=?
      AND operations.outputs IS NULL AND (
        operations.status IN ('authorized','accepted') OR
        (edits.prepared=0 AND operations.status='pending')
      )
    `)
      .run(this.authority);
    this.journal.db
      .prepare(`
      UPDATE prepared_reference_inputs SET terminal=1
      WHERE terminal=0 AND dispatch_started=0 AND EXISTS(
        SELECT 1 FROM operations o WHERE o.authority=? AND o.id=prepared_reference_inputs.id
        AND o.status IN ('failed','cancelled') AND o.outputs IS NULL)
      `)
      .run(this.authority);
    if (result.changes) hooks.onActivity?.();
  }

  async authorizeEdit(
    operation: FxHostOperation,
    planId: string,
    policy: FxCommandPolicy,
    edit: EditInput,
    hooks: FxCommandHooks,
    signal: AbortSignal,
    price?: { low_usd: number; high_usd: number }
  ) {
    const { stage } = edit;
    const byok = stage !== undefined;
    const route = policy.routes[0];
    const maxUsd = byok ? route?.maxUsd : 0;
    if (
      !OPERATION.test(operation.id) ||
      operation.kind !== "workflow" ||
      operation.planId !== planId ||
      maxUsd === undefined ||
      !Number.isFinite(maxUsd) ||
      maxUsd < 0 ||
      operation.forecast.highUsd !== (price?.high_usd ?? maxUsd) ||
      operation.forecast.lowUsd !== (price?.low_usd ?? maxUsd) ||
      operation.forecast.highUsd > maxUsd ||
      operation.forecast.unpricedCalls !== 0 ||
      operation.ceilingUsd !== maxUsd ||
      (byok &&
        (policy.provider !== "openrouter" ||
          policy.routes.length !== 1 ||
          route?.entry.capability !== "image.generate" ||
          !stageForSession(stage, this.scope.sessionId)))
    )
      throw new Error("fx_image_edit_plan_invalid");
    await this.outputs.checkCapacity(
      await this.outputs.existing(this.scope.sessionId)
    );
    signal.throwIfAborted();
    if (
      !this.authorize(
        operation.id,
        {
          kind: "workflow",
          planId,
          maxUsd,
          provider: byok ? "openrouter" : "chatgpt-subscription",
          capability: byok ? "image.generate" : "image.edit",
          edit,
        },
        policy
      )
    )
      throw new Error("fx_image_edit_turn_used");
    hooks.onActivity?.();
  }

  authorizeEditFile(id: string, callKey: string, digest: string, size: number) {
    const inputs = this.editOperation()?.prepared
      ? "prepared_reference_inputs"
      : "subscription_edit_inputs";
    return !!this.journal.db
      .prepare(`
      UPDATE ${inputs} SET call_key=?
      WHERE id=? AND digest=? AND size=? AND call_key IS NULL AND EXISTS(
        SELECT 1 FROM operations o JOIN commands c USING(authority)
        WHERE o.id=? AND o.authority=? AND c.owner=? AND o.status='accepted'
      )`)
      .run(callKey, id, digest, size, id, this.authority, this.owner).changes;
  }

  claimEditDispatch(callKey: string, digest: string, size: number) {
    if (this.editOperation()?.prepared)
      return !!this.journal.db
        .prepare(`
        UPDATE prepared_reference_inputs SET dispatch_started=1
        WHERE dispatch_started=0 AND call_key=? AND digest=? AND size=? AND id IN (
          SELECT o.id FROM operations o JOIN commands c USING(authority)
          WHERE o.authority=? AND c.owner=? AND o.status='accepted'
        )`)
        .run(callKey, digest, size, this.authority, this.owner).changes;
    return !!this.journal.db
      .prepare(`
      UPDATE subscription_images SET dispatch_started=1
      WHERE dispatch_started=0 AND id IN (
        SELECT o.id FROM operations o JOIN commands c USING(authority)
        JOIN subscription_edit_inputs e ON e.id=o.id
        WHERE o.authority=? AND c.owner=? AND o.status='accepted'
        AND e.call_key=? AND e.digest=? AND e.size=?
      )`)
      .run(this.authority, this.owner, callKey, digest, size).changes;
  }

  claimSubscriptionDispatch() {
    return !!this.journal.db
      .prepare(`
      UPDATE subscription_images SET dispatch_started=1
      WHERE dispatch_started=0 AND id IN (
        SELECT o.id FROM operations o JOIN commands c USING(authority)
        WHERE o.authority=? AND c.owner=? AND o.status='accepted'
      )`)
      .run(this.authority, this.owner).changes;
  }

  clearUnsentSubscriptionDispatch() {
    this.journal.db
      .prepare(`
      UPDATE subscription_images SET dispatch_started=0
      WHERE id IN (
        SELECT o.id FROM operations o JOIN commands c USING(authority)
        WHERE o.authority=? AND c.owner=?
      )`)
      .run(this.authority, this.owner);
  }

  /** Adapter calls carry the validated prompt but no enclosing operation ID. */
  notePrompt(
    capability: HostedCapability,
    prompt: string,
    hooks: FxCommandHooks
  ) {
    const updated = this.journal.db
      .prepare(`
      UPDATE media_calls SET prompt=? WHERE prompt IS NULL AND id=(
        SELECT min(o.id) FROM operations o LEFT JOIN media_calls m ON m.id=o.id
        WHERE o.authority=? AND o.delivered=0 AND (o.kind='workflow' OR m.capability=?)
        HAVING count(*)=1
      )`)
      .run(prompt, this.authority, capability);
    if (updated.changes) hooks.onActivity?.();
  }

  private entry(id: string) {
    const row = this.journal.db
      .prepare(`
      SELECT kind,plan,ceiling,delivered,provider,p.id AS prepared,
        coalesce(p.dispatch_started,s.dispatch_started) AS dispatch_started
      FROM operations LEFT JOIN subscription_images s USING(id)
      LEFT JOIN prepared_reference_inputs p USING(id) LEFT JOIN media_call_providers USING(id)
      WHERE authority=? AND operations.id=?`)
      .get(this.authority, id);
    return (
      row && {
        kind: row.kind as FxCommandActivity["kind"],
        planId: String(row.plan),
        maxUsd: Number(row.ceiling),
        delivered: row.delivered === 1,
        dispatched: row.dispatch_started === 1,
        prepared: row.prepared !== null,
        provider: row.provider as FxFunding["provider"] | undefined,
      }
    );
  }

  async listen(
    client: Fx,
    policy: FxCommandPolicy,
    hooks: FxCommandHooks,
    signal: AbortSignal,
    mode: "launch" | "status" | "collect",
    workflowLimit = 0
  ) {
    let authorized = 0;
    return await client.listen({
      authorize: async (operation) => {
        if (
          mode !== "launch" ||
          signal.aborted ||
          hooks.allowNewGeneration?.() === false ||
          !OPERATION.test(operation.id)
        )
          return null;
        const route = policy.routes.find(
          ({ entry }) =>
            entry.route === operation.route &&
            entry.capability === operation.capability
        );
        const provider = route && (route.funding ?? policy).provider;
        const subscription = provider === "chatgpt-subscription";
        if (
          (subscription && !hooks.checkAuthoredImageTurn) ||
          (operation.kind === "workflow" &&
            policy.routes.some(
              (route) =>
                (route.funding ?? policy).provider === "chatgpt-subscription"
            ))
        )
          return null;
        let maximum =
          operation.kind === "workflow" ? workflowLimit : route?.maxUsd;
        const high = operation.forecast.highUsd;
        if (
          maximum === undefined ||
          high === null ||
          operation.forecast.unpricedCalls !== 0 ||
          !Number.isFinite(high) ||
          high < 0 ||
          (operation.ceilingUsd !== null && high > operation.ceilingUsd)
        )
          return null;
        if (operation.kind === "workflow" && high > maximum)
          maximum = await hooks.authorizeSpend?.(operation);
        if (
          maximum === undefined ||
          !Number.isFinite(maximum) ||
          high > maximum ||
          authorized >= (subscription ? 1 : 32)
        )
          return null;
        authorized++;
        await this.outputs.checkCapacity(
          await this.outputs.existing(this.scope.sessionId)
        );
        signal.throwIfAborted();
        if (hooks.allowNewGeneration?.() === false) return null;
        if (
          !this.authorize(
            operation.id,
            {
              kind: operation.kind,
              planId: operation.planId,
              maxUsd: high,
              capability:
                operation.kind === "call" ? route?.entry.capability : undefined,
              provider,
            },
            policy
          )
        )
          return null;
        hooks.onActivity?.();
        return { maxUsd: high };
      },
      authorizeFiles: async (transfer) => {
        const route = policy.routes.find(
          ({ entry }) =>
            entry.route === transfer.route &&
            entry.capability === transfer.capability
        );
        const provider = route && (route.funding ?? policy).provider;
        return (
          !!provider &&
          provider !== "chatgpt-subscription" &&
          mode === "launch" &&
          !signal.aborted &&
          !!route?.entry.model_id &&
          !!hooks.authorizeFiles &&
          !!this.entry(transfer.id) &&
          (await hooks.authorizeFiles(transfer, {
            provider,
            model: route.entry.model_id,
          })) &&
          !signal.aborted
        );
      },
      onAccepted: (receipt) => this.accept(receipt, hooks, signal),
      deliver: (delivery) => {
        if (mode === "status") throw new Error("fx_chat_delivery_unavailable");
        return this.publish(delivery, hooks, signal);
      },
    });
  }

  accept(receipt: FxHostReceipt, hooks: FxCommandHooks, signal: AbortSignal) {
    const entry = this.entry(receipt.id);
    if (
      !entry ||
      entry.kind !== receipt.kind ||
      entry.planId !== receipt.planId ||
      receipt.ceilingUsd > entry.maxUsd
    )
      return;
    signal.throwIfAborted();
    this.journal.db
      .prepare(
        "UPDATE operations SET status='accepted' WHERE authority=? AND id=? AND status='authorized'"
      )
      .run(this.authority, receipt.id);
    hooks.onActivity?.();
  }

  async publish(
    { id, outputs }: FxHostDelivery,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
    const entry = this.entry(id);
    if (!entry || outputs.length > 128)
      throw new Error("fx_chat_delivery_unavailable");
    signal.throwIfAborted();
    const scope = await this.outputs.existing(this.scope.sessionId);
    const retained: FxCommandOutput[] = [];
    for (const output of outputs) {
      signal.throwIfAborted();
      const artifact = output.reference.artifact;
      const file = await this.outputs.publishFile(
        scope,
        hash([id, output.name]).slice(0, 32),
        {
          path: output.localPath,
          mediaType: [
            "image/png",
            "image/gif",
            "image/webp",
            "image/jpeg",
            "video/mp4",
          ].includes(artifact.kind)
            ? artifact.kind
            : "application/octet-stream",
          bytes: artifact.size,
          sha256: artifact.digest,
        },
        signal
      );
      retained.push({ name: output.name, ...file });
    }
    signal.throwIfAborted();
    const serialized = JSON.stringify(retained);
    if (Buffer.byteLength(serialized) > 64 * 1024)
      throw new Error("fx_chat_output_receipt_too_large");
    const status = outputs.some((output) => output.requestedPath !== undefined)
      ? "awaiting_placement"
      : "recoverable";
    const stored = this.journal.db
      .prepare(`
            UPDATE operations SET outputs=$serialized,status=CASE WHEN delivered=1 THEN status ELSE $status END
            WHERE authority=$authority AND id=$id AND
            (outputs IS NULL OR (outputs=$serialized AND delivered=0 AND status!=$status))`)
      .run({ serialized, status, authority: this.authority, id });
    if (stored.changes) hooks.onActivity?.();
    else if (
      !this.journal.db
        .prepare(
          "SELECT 1 FROM operations WHERE authority=? AND id=? AND outputs=?"
        )
        .get(this.authority, id, serialized)
    )
      throw new Error("fx_chat_output_receipt_changed");
    const visible: [string, string][] = [];
    for (const [index, output] of outputs.entries()) {
      const file = retained[index]!;
      if (output.requestedPath !== undefined && !hooks.placeFile)
        throw new Error("fx_chat_destination_unavailable");
      visible.push([
        output.name,
        output.requestedPath !== undefined
          ? await hooks.placeFile!(output, file)
          : file.path,
      ]);
    }
    signal.throwIfAborted();
    const delivered = this.journal.db
      .prepare(
        "UPDATE operations SET status='ok',delivered=1 WHERE authority=? AND id=? AND delivered=0"
      )
      .run(this.authority, id);
    if (entry.prepared) this.finishEditStage(id);
    if (delivered.changes) hooks.onActivity?.();
    return Object.fromEntries(visible);
  }

  async recover(
    session: RecoverySession,
    mode: "status" | "collect",
    hooks: FxCommandHooks,
    signal: AbortSignal,
    canCollect: (provider: FxFunding["provider"] | undefined) => boolean = () =>
      true,
    operationId?: string
  ) {
    const { sessionId, turnId, toolCallId } = this.scope;
    const edit = this.editOperation();
    const current = () =>
      this.journal.activity(
        sessionId,
        turnId,
        toolCallId,
        operationId !== undefined && edit?.id === operationId
          ? { authority: this.authority, id: operationId }
          : undefined
      );
    for (const { id, outputs, capability } of current()) {
      if (operationId !== undefined && id !== operationId) continue;
      const entry = this.entry(id);
      if (!entry || entry.delivered) continue;
      signal.throwIfAborted();
      let status: FxHostOperationStatus = "uncertain";
      try {
        let result = await this.journal.operation(
          session,
          "status",
          id,
          signal
        );
        if (
          result.receipt.id !== id ||
          result.receipt.kind !== entry.kind ||
          result.receipt.planId !== entry.planId ||
          result.receipt.ceilingUsd > entry.maxUsd
        )
          throw new Error("fx_chat_receipt_invalid");
        if (
          mode === "collect" &&
          canCollect(entry.provider) &&
          (entry.kind === "call" || entry.prepared) &&
          result.status === "recoverable"
        )
          // A collect-only run can exit nonzero after recording a terminal provider failure.
          result = await this.journal
            .operation(session, "collect", id, signal)
            .catch((error) => {
              if (error instanceof FxReconciliationBusy) throw error;
              return this.journal.operation(session, "status", id, signal);
            });
        if (
          entry.prepared &&
          (result.status === "ok" ||
            result.status === "failed" ||
            result.status === "cancelled")
        )
          this.finishEditStage(id);
        status = result.status === "ok" ? "recoverable" : result.status;
        if (entry.dispatched && (status === "failed" || status === "cancelled"))
          status = "uncertain";
        if (
          (result.status === "ok" ||
            (mode === "collect" &&
              edit?.id === id &&
              result.status === "recoverable")) &&
          (mode === "collect" ||
            (entry.kind === "workflow" &&
              !entry.prepared &&
              capability !== "image.edit" &&
              !outputs?.length))
        ) {
          // FX returns an empty paths map without invoking the publisher for file-free workflows.
          const delivery = await this.journal
            .operation(session, "deliver", id, signal)
            .catch((error) => {
              if (error instanceof FxReconciliationBusy) throw error;
              return undefined;
            });
          signal.throwIfAborted();
          if (
            delivery?.status === "ok" &&
            delivery.paths &&
            !Object.keys(delivery.paths).length
          )
            status = "ok";
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof FxReconciliationBusy) throw error;
        // A failed status read cannot change an already accepted operation.
        continue;
      }
      signal.throwIfAborted();
      const updated = this.journal.db
        .prepare(`
          UPDATE operations SET status=$status,delivered=$delivered
          WHERE authority=$authority AND id=$id AND delivered=0 AND status!='awaiting_placement'
          AND (status!=$status OR delivered!=$delivered)`)
        .run({
          status,
          delivered: status === "ok" ? 1 : 0,
          authority: this.authority,
          id,
        });
      if (updated.changes) hooks.onActivity?.();
    }
    return current();
  }
}

function hash(value: readonly string[]) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
