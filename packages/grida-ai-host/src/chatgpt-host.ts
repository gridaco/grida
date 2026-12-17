// GRIDA-SEC-008 — host-only OAuth ceremony and subscription inference custody.
import { AuthStore } from "@grida/daemon/server";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ChatGptAuthStart,
  ChatGptSubscriptionStatus,
} from "./protocol/chatgpt";
import {
  ChatGptCredentialError,
  ChatGptCredentialManager,
} from "./providers/chatgpt-credentials";
import {
  ChatGptImages,
  type ChatGptImageResult,
} from "./providers/chatgpt-images";
import {
  ChatGptProvider,
  type ChatGptModelBinding,
  type ChatGptPreference,
  type ChatGptProviderConfig,
  type ChatGptProviderRuntime,
} from "./providers/chatgpt";
import {
  ChatGptModels,
  noSubscriptionFeatures,
} from "./providers/chatgpt-models";
import { ProviderHttp } from "./providers/http";

export type {
  ChatGptModelBinding,
  ChatGptModelInventory,
  ChatGptPreference,
  ChatGptProviderConfig,
} from "./providers/chatgpt";
export type { ChatGptImageResult } from "./providers/chatgpt-images";

const MAX_CEREMONY_BYTES = 32 * 1024;
const IMAGE_TIMEOUT_MS = 120_000;

type PrepareImage = (
  headers: Headers
) => ((body: Buffer, signal: AbortSignal) => Promise<Response>) | null;

type HostOptions = Readonly<{
  userDataPath: string;
  configuration: ChatGptProviderConfig;
  catalogClientVersion?: () => string;
  turnPreferences?: ChatGptProviderRuntime["turnPreferences"];
  onCredentialRejected?: () => void;
  beforePreferenceRetirement?: (proof: ChatGptPreference) => Promise<void>;
  getModels?: (
    target: string,
    headers: Headers,
    signal: AbortSignal
  ) => Promise<Response | null>;
  /** Dedicated fixed Images operation. The Responses transport never receives it. */
  prepareImage?: PrepareImage;
  prepareImageEdit?: PrepareImage;
  post: (
    target: string,
    headers: Headers,
    body: Buffer,
    signal: AbortSignal
  ) => Promise<Response | null>;
}>;

/** One native process owns the ceremony and all subscription requests. */
export class ChatGptSubscriptionHost {
  private readonly credentials: ChatGptCredentialManager;
  private readonly runtime: ChatGptProviderRuntime;
  private readonly http: ProviderHttp;
  private readonly prepareImage?: PrepareImage;
  private readonly prepareImageEdit?: PrepareImage;
  private readonly inFlight = new Set<Promise<unknown>>();
  private closed = false;

  constructor({
    userDataPath,
    configuration,
    catalogClientVersion,
    post,
    getModels,
    prepareImage,
    prepareImageEdit,
    turnPreferences,
    onCredentialRejected,
    beforePreferenceRetirement,
  }: HostOptions) {
    if (
      !path.isAbsolute(userDataPath) ||
      path.resolve(userDataPath) !== userDataPath
    )
      throw new Error("chatgpt_host_directory_invalid");
    const fixed = structuredClone(configuration);
    const config = {
      ...fixed,
      get catalog_client_version() {
        return catalogClientVersion?.() ?? fixed.catalog_client_version;
      },
    };
    ChatGptProvider.validate(config);
    const token = new URL(config.oauth.token_url).href;
    const responses = new URL(config.responses_url).href;
    this.prepareImage = prepareImage;
    this.prepareImageEdit = prepareImageEdit;
    this.http = new ProviderHttp({
      request: async (target, init) => {
        if (
          init?.method === "GET" &&
          typeof target === "string" &&
          target === ChatGptProvider.modelsUrl(config) &&
          init.signal &&
          init.body == null
        ) {
          return (
            (await getModels?.(
              target,
              new Headers(init.headers),
              init.signal
            )) ?? new Response(null, { status: 503 })
          );
        }
        if (
          typeof target !== "string" ||
          init?.method !== "POST" ||
          !init.signal
        )
          throw new Error("chatgpt_host_request_invalid");
        const url = new URL(target).href;
        const body =
          url === token && init.body instanceof URLSearchParams
            ? Buffer.from(init.body.toString())
            : url === responses && init.body instanceof ArrayBuffer
              ? Buffer.from(init.body)
              : null;
        if (!body) throw new Error("chatgpt_host_request_invalid");
        return (
          (await post(url, new Headers(init.headers), body, init.signal)) ??
          new Response(null, { status: 503 })
        );
      },
      download: async () => {
        throw new Error("chatgpt_host_download_unavailable");
      },
    });
    this.credentials = new ChatGptCredentialManager(
      new AuthStore(userDataPath),
      this.http,
      config.oauth,
      {
        onCredentialRejected,
        beforePreferenceRetirement:
          beforePreferenceRetirement &&
          ((proof) =>
            beforePreferenceRetirement(
              ChatGptProvider.routePreference(config, proof)
            )),
      }
    );
    this.runtime = {
      config,
      credentials: this.credentials,
      catalog: new ChatGptModels(),
      turnPreferences,
    };
  }

  /** Mint PKCE state for one sign-in through the given loopback callback. */
  start(redirectUri: string): Promise<ChatGptAuthStart> {
    return this.ceremony([redirectUri], () =>
      this.credentials.start(redirectUri)
    );
  }

  /** Exchange one callback code for the exact pending attempt. */
  complete(input: {
    attempt_id: string;
    code: string;
    state: string;
  }): Promise<ChatGptSubscriptionStatus> {
    const { attempt_id, code, state } = input;
    return this.ceremony([attempt_id, code, state], () =>
      this.credentials.complete({ attempt_id, code, state })
    );
  }

  cancel(attemptId: string): Promise<boolean> {
    return this.ceremony([attemptId], () => this.credentials.cancel(attemptId));
  }

  status(): Promise<ChatGptSubscriptionStatus> {
    return this.ceremony([], () => this.credentials.status());
  }

  signOut(): Promise<void> {
    return this.ceremony([], () => this.credentials.signOut());
  }

  scope() {
    return this.ceremony([], () =>
      ChatGptProvider.scope(this.runtime, this.http)
    );
  }

  inventory() {
    return this.ceremony([], () =>
      ChatGptProvider.inventory(this.runtime, this.http)
    );
  }

  /** An opt-in, account-bound offer. This read never discovers models or refreshes OAuth. */
  imageScope(): Promise<string | null> {
    return this.readImageScope(this.prepareImage);
  }

  imageEditScope(): Promise<string | null> {
    return this.readImageScope(this.prepareImageEdit);
  }

  private async readImageScope(prepare?: PrepareImage): Promise<string | null> {
    if (this.closed || !prepare) return null;
    return this.track(
      (async () => {
        const connection = await this.credentials.captureConnection();
        await connection.validate();
        return this.closed
          ? null
          : ChatGptImages.scope(
              connection.scope,
              this.runtime.config.originator
            );
      })()
    ).catch(() => null);
  }

  generateImage(
    scope: string,
    prompt: string,
    signal: AbortSignal,
    check?: () => void | Promise<void>,
    current?: () => boolean
  ): Promise<ChatGptImageResult> {
    return this.requestImage(
      this.prepareImage,
      scope,
      ChatGptImages.request(prompt),
      signal,
      check,
      current
    );
  }

  editImage(
    scope: string,
    prompt: string,
    reference: Uint8Array,
    signal: AbortSignal,
    check?: () => void | Promise<void>,
    current?: () => boolean
  ): Promise<ChatGptImageResult> {
    return this.requestImage(
      this.prepareImageEdit,
      scope,
      ChatGptImages.editRequest(prompt, reference),
      signal,
      check,
      current
    );
  }

  private requestImage(
    prepare: PrepareImage | undefined,
    scope: string,
    body: Buffer | null,
    signal: AbortSignal,
    check?: () => void | Promise<void>,
    current?: () => boolean
  ): Promise<ChatGptImageResult> {
    if (this.closed || !prepare || !body || signal.aborted)
      return Promise.resolve({ status: "unavailable" });
    return this.track(
      this.dispatchImage(prepare, scope, body, signal, check, current)
    );
  }

  private async dispatchImage(
    prepare: PrepareImage,
    scope: string,
    body: Buffer,
    callerSignal: AbortSignal,
    check: (() => void | Promise<void>) | undefined,
    current: (() => boolean) | undefined
  ): Promise<ChatGptImageResult> {
    const signal = AbortSignal.any([
      callerSignal,
      AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    ]);
    const active = () =>
      !this.closed && !signal.aborted && (current?.() ?? true);
    let started = false;
    try {
      if (!active()) return { status: "unavailable" };
      const connection = await this.credentials.captureConnection();
      const { originator } = this.runtime.config;
      if (
        ChatGptImages.scope(connection.scope, originator) !== scope ||
        !active()
      )
        return { status: "unavailable" };
      const credential = await connection.access();
      if (!active()) return { status: "unavailable" };
      await check?.();
      await connection.validate();
      if (!active()) return { status: "unavailable" };
      const dispatch = prepare(
        new Headers({
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${credential.access_token}`,
          "chatgpt-account-id": credential.account_id,
          "x-codex-image-turn-id": randomUUID(),
          originator,
        })
      );
      if (!dispatch) return { status: "unavailable" };
      // Even a non-success status can follow a charged or completed submission.
      started = true;
      const response = await dispatch(body, signal);
      const bytes = await ChatGptImages.read(response, signal);
      return bytes ? { status: "complete", bytes } : { status: "uncertain" };
    } catch {
      return { status: started ? "uncertain" : "unavailable" };
    }
  }

  /** Read an opaque preference locally, without discovering offers or rotating credentials. */
  preference(): Promise<
    (ChatGptPreference & { isCurrent(): Promise<boolean> }) | null
  > {
    return this.ceremony([], async () => {
      try {
        const connection = await this.credentials.captureConnection();
        if (this.closed || !connection.preferenceIdentity) return null;
        const proof = ChatGptProvider.routePreference(this.runtime.config, {
          scope: connection.scope,
          identity: connection.preferenceIdentity,
        });
        return Object.freeze({
          ...proof,
          isCurrent: async () => {
            if (this.closed) return false;
            const current = await this.track(
              connection.validatePreference()
            ).catch(() => false);
            return current && !this.closed;
          },
        });
      } catch {
        return null;
      }
    });
  }

  async capture(modelId: string, binding?: ChatGptModelBinding) {
    if (this.closed) throw new Error("chatgpt_host_closed");
    const connection = await this.track(
      ChatGptProvider.captureNative(this.runtime, modelId, this.http, binding)
    );
    if (this.closed) throw new Error("chatgpt_host_closed");
    return Object.freeze({
      ...connection,
      capabilities: () =>
        this.closed
          ? Promise.resolve(noSubscriptionFeatures("unavailable"))
          : this.track(connection.capabilities()),
      request: (body: Uint8Array, signal: AbortSignal) =>
        this.closed
          ? Promise.resolve(null)
          : this.track(connection.request(body, signal)),
    });
  }

  /** The supervisor closes its work admission before joining owned custody. */
  async drain(): Promise<void> {
    await Promise.allSettled(this.inFlight);
  }

  close(): Promise<void> {
    this.closed = true;
    return this.drain();
  }

  /** Bounded, non-empty string inputs; closed hosts admit no ceremony work. */
  private ceremony<T>(
    inputs: readonly string[],
    run: () => Promise<T>
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("chatgpt_host_closed"));
    if (
      inputs.some((value) => typeof value !== "string" || value.length === 0) ||
      inputs.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) >
        MAX_CEREMONY_BYTES
    )
      return Promise.reject(
        new ChatGptCredentialError("chatgpt_oauth_attempt_invalid")
      );
    return this.track(run());
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    return task.finally(() => this.inFlight.delete(task));
  }
}
