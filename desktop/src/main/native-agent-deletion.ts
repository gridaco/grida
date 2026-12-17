// GRIDA-SEC-004 — the private client sends only an exact, confirmed retirement.
import { NativeAgentFingerprint } from "./native-agent-fingerprint";
import { NativeChatRoutes } from "./native-chat-routes";

export type NativeSavedChatDeletion = Readonly<{
  sessionId: string;
  cwd: string;
  requestId: string;
  expectedSessionRevision: number;
  expectedCatalogRevision: number;
  expectedOwnedChildren?: string;
}>;

type Target = Pick<NativeSavedChatDeletion, "sessionId" | "cwd">;

export type NativeArchivedChatDeletion = Readonly<{
  cwd: string;
  ownerId: string;
  threadId: string;
  requestId: string;
  expectedSessionRevision: number;
  expectedCatalogRevision: number;
  expectedOwnedChildren: string;
}>;

export type NativeSavedChatDeletionPreview = Readonly<{
  ownedChildren: number;
  ownedChildrenBasis: string;
}>;

const UNVERIFIED = "native_chat_deletion_unverified";
const RETRYABLE_RECEIPT = new Set([
  "native_agent_request_timeout",
  "sqlite_commit_unconfirmed",
  "session_deletion_unverified",
]);
const UNVERIFIED_RECEIPT = new Set([
  UNVERIFIED,
  ...RETRYABLE_RECEIPT,
  "native_agent_disconnected",
  "native_agent_input_failed",
  "native_agent_output_failed",
  "native_agent_invalid_response",
  "native_agent_request_failed",
  "store_task_interrupted",
  "control_worker_interrupted",
]);

export class NativeAgentDeletion {
  static readonly capability = "co.grida/session/delete";
  static readonly previewCapability = "co.grida/session/delete-preview";

  constructor(
    private readonly request: (
      method: string,
      params: unknown
    ) => Promise<unknown>
  ) {}

  static isUnverified(error: unknown): boolean {
    return error instanceof Error && UNVERIFIED_RECEIPT.has(error.message);
  }

  async preview({
    sessionId: expectedSession,
    cwd,
  }: Target): Promise<NativeSavedChatDeletionPreview> {
    const invalid = () => new Error("native_chat_deletion_preview_invalid");
    const response = await this.request(
      `_${NativeAgentDeletion.previewCapability}`,
      { sessionId: expectedSession, cwd }
    );
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw invalid();
    const { sessionId, ownedChildren, ownedChildrenBasis } = response as Record<
      string,
      unknown
    >;
    if (
      Object.keys(response).length !== 3 ||
      sessionId !== expectedSession ||
      typeof ownedChildren !== "number" ||
      !Number.isInteger(ownedChildren) ||
      ownedChildren < 0 ||
      ownedChildren > 128 ||
      !NativeAgentFingerprint.is(ownedChildrenBasis)
    )
      throw invalid();
    return Object.freeze({ ownedChildren, ownedChildrenBasis });
  }

  async retire(deletion: NativeSavedChatDeletion): Promise<void> {
    const request = Object.freeze({ ...deletion });
    await this.reconcile(() => this.verifyReceipt(request));
  }

  async retireArchived(deletion: NativeArchivedChatDeletion): Promise<void> {
    const request = Object.freeze({ action: "delete", ...deletion });
    await this.reconcile(async () => {
      const value = await this.request(NativeChatRoutes.lifecycle, request);
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).length !== 4 ||
        !("cwd" in value && value.cwd === request.cwd) ||
        !("ownerId" in value && value.ownerId === request.ownerId) ||
        !("threadId" in value && value.threadId === request.threadId) ||
        !("requestId" in value && value.requestId === request.requestId)
      )
        throw new Error(UNVERIFIED);
    });
  }

  private async reconcile(verify: () => Promise<void>): Promise<void> {
    try {
      await verify();
    } catch (error) {
      if (!(error instanceof Error) || !RETRYABLE_RECEIPT.has(error.message))
        throw error;
      try {
        await verify();
      } catch (cause) {
        // A refusal of the replay cannot settle an earlier unobserved request.
        throw new Error(UNVERIFIED, { cause });
      }
    }
  }

  private async verifyReceipt(request: NativeSavedChatDeletion): Promise<void> {
    const response = await this.request(
      `_${NativeAgentDeletion.capability}`,
      request
    );
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw new Error(UNVERIFIED);
    const receipt = response as Record<string, unknown>;
    if (
      Object.keys(receipt).length !== 2 ||
      receipt.sessionId !== request.sessionId ||
      receipt.requestId !== request.requestId
    )
      throw new Error(UNVERIFIED);
  }
}
