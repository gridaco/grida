/** GRIDA-SEC-004 — sandbox-side provider transport over the private channel. */
import crypto from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type {
  ProviderHttpTransport,
  RetainedImageExecution,
  RetainedImageResult,
} from "@grida/ai-host/media-server";
import { RetainedImageOperation } from "@grida/ai-host/media-transport";
import { ProviderNetworkPolicy } from "./provider-network-policy";
import { ServicesSidecarChannel } from "./services-sidecar-channel";

const BOOTSTRAP_TIMEOUT_MS = 5_000;
const REQUEST_CHUNK_BYTES = 48 * 1024;
const RESPONSE_CREDIT_BYTES = 128 * 1024;
const MAX_CANCELLED_TOMBSTONES = 128;

type Bootstrap = Readonly<{
  password: string;
  daemonPort: number;
  revision: number;
  retainedImages?: true;
}>;

type PendingResponse = {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  sequence: number;
  credit: number;
  started: boolean;
  settled: boolean;
  abortCleanup: () => void;
};

/**
 * Sidecar half of the private host channel. It supplies provider HTTP and,
 * when the host advertises it, retained image execution. Spawned children
 * receive neither capability nor a channel address or token.
 */
export class ServicesSidecarNetwork {
  readonly providerHttp: ProviderHttpTransport;
  readonly retainedImageExecution: RetainedImageExecution = {
    generate: async ({ signal, ...image }) => {
      const response = await this.imageExchange(
        { type: "image.generate", image },
        signal
      );
      return response
        ? readImageResponse(response)
        : { kind: "uncertain" as const };
    },
    allowsFallback: async (operationId, signal) =>
      (
        await this.imageExchange(
          { type: "image.check-fallback", operationId },
          signal
        )
      )?.status === 204,
  };

  private async imageExchange(
    request:
      | Pick<ServicesSidecarChannel.ImageGenerateFrame, "type" | "image">
      | Pick<ServicesSidecarChannel.ImageFallbackFrame, "type" | "operationId">,
    signal: AbortSignal
  ): Promise<Response | undefined> {
    if (this.closed || !this.retainedImages || signal.aborted) return;
    const requestId = crypto.randomUUID();
    try {
      const response = this.beginResponse(requestId, signal);
      await this.send({ v: 1, requestId, ...request });
      return await response;
    } catch (error) {
      this.rejectPending(requestId, asError(error));
      return undefined;
    }
  }

  private readonly decoder = new ServicesSidecarChannel.Decoder();
  private readonly writer: ServicesSidecarChannel.Writer;
  private readonly pending = new Map<string, PendingResponse>();
  private readonly cancelled = new Set<string>();
  private grants: ServicesSidecarChannel.NetworkGrant[] = [];
  private revision = -1;
  private bootstrapped = false;
  private retainedImages = false;
  private bootstrapValue: Bootstrap | null = null;
  private closed = false;
  private bootstrapResolve: ((value: Bootstrap) => void) | null = null;
  private bootstrapReject: ((error: Error) => void) | null = null;
  private shutdownHandler: (() => void) | null = null;
  private shutdownRequested = false;
  private shutdownDelivered = false;
  private fatalHandler: ((error: Error) => void) | null = null;
  private fatalValue: Error | null = null;

  constructor(input: Readable, output: Writable) {
    this.writer = new ServicesSidecarChannel.Writer(output);
    this.providerHttp = Object.freeze({
      request: (input, init) => this.fetch("provider", input, init),
      download: (input, init) => this.fetch("download", input, init),
    });

    input.on("data", (chunk: Buffer | string) => {
      try {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        for (const frame of this.decoder.push(bytes)) this.onFrame(frame);
      } catch (error) {
        this.fail(asError(error));
      }
    });
    input.once("end", () =>
      this.fail(new Error("provider network host closed"))
    );
    input.once("error", (error) => this.fail(error));
    input.resume();
  }

  waitForBootstrap(): Promise<Bootstrap> {
    if (this.bootstrapValue) {
      const value = this.bootstrapValue;
      this.bootstrapValue = null;
      return Promise.resolve(value);
    }
    if (this.bootstrapped)
      return Promise.reject(new Error("bootstrap already consumed"));
    return new Promise<Bootstrap>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.bootstrapResolve = null;
        this.bootstrapReject = null;
        reject(new Error("services sidecar bootstrap timed out"));
      }, BOOTSTRAP_TIMEOUT_MS);
      this.bootstrapResolve = (value) => {
        clearTimeout(timeout);
        resolve(value);
      };
      this.bootstrapReject = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
    });
  }

  onShutdown(handler: () => void): void {
    this.shutdownHandler = handler;
    this.deliverShutdown();
  }

  onFatal(handler: (error: Error) => void): void {
    this.fatalHandler = handler;
    if (this.fatalValue) {
      const error = this.fatalValue;
      this.fatalValue = null;
      handler(error);
    }
  }

  async ready(port: number): Promise<void> {
    await this.send({ v: 1, type: "ready", port });
  }

  close(reason = "provider network channel closed"): void {
    this.fail(new Error(reason));
  }

  private async fetch(
    lane: ProviderNetworkPolicy.Lane,
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> {
    if (!this.bootstrapped || this.closed) {
      throw new Error("agent provider network is not available");
    }
    const request = new Request(input, init);
    const grant = this.grants.find(
      (candidate) =>
        candidate.lane === lane &&
        ProviderNetworkPolicy.grantAllowsUrl(candidate, new URL(request.url))
    );
    if (!grant) {
      throw new Error("provider destination has no host-issued grant");
    }
    if (request.signal.aborted) throw abortError(request.signal.reason);

    const maximumBodyBytes = ProviderNetworkPolicy.maxRequestBodyBytes({
      grant,
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
    });
    let body = Buffer.alloc(0);
    if (request.body) {
      const declared = Number(request.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maximumBodyBytes) {
        throw new Error("provider request body exceeds the Desktop limit");
      }
      const reader = request.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      // A pending read need not produce another chunk. Abort closes the reader
      // immediately; an uncooperative source's cancel promise cannot hold it open.
      const cancelBody = () => {
        void reader.cancel().catch(() => undefined);
      };
      request.signal.addEventListener("abort", cancelBody, { once: true });
      try {
        for (;;) {
          if (request.signal.aborted) throw abortError(request.signal.reason);
          const { done, value } = await reader.read();
          if (request.signal.aborted) throw abortError(request.signal.reason);
          if (done) break;
          size += value.byteLength;
          if (size > maximumBodyBytes)
            throw new Error("provider request body exceeds the Desktop limit");
          chunks.push(Buffer.from(value));
        }
        body = Buffer.concat(chunks, size);
      } catch (error) {
        cancelBody();
        throw error;
      } finally {
        request.signal.removeEventListener("abort", cancelBody);
        reader.releaseLock();
      }
    }
    // An AbortSignal does not replay an event to a listener installed after it
    // fired. Recheck after the awaited body read before any request frame can
    // create an incomplete host-side upload.
    if (request.signal.aborted) throw abortError(request.signal.reason);

    const requestId = crypto.randomUUID();
    const response = this.beginResponse(requestId, request.signal);

    try {
      await this.send({
        v: 1,
        type: "request.start",
        requestId,
        grantId: grant.id,
        method: request.method,
        url: request.url,
        headers: [...request.headers.entries()],
        hasBody: body.length > 0,
      });
      if (!this.pending.has(requestId)) return await response;

      let sequence = 0;
      for (
        let offset = 0;
        offset < body.length;
        offset += REQUEST_CHUNK_BYTES
      ) {
        if (request.signal.aborted) throw abortError(request.signal.reason);
        await this.send({
          v: 1,
          type: "request.chunk",
          requestId,
          sequence,
          data: body
            .subarray(offset, offset + REQUEST_CHUNK_BYTES)
            .toString("base64"),
        });
        sequence += 1;
        if (!this.pending.has(requestId)) return await response;
      }
      if (request.signal.aborted) throw abortError(request.signal.reason);
      await this.send({
        v: 1,
        type: "request.end",
        requestId,
        sequence,
      });
    } catch (error) {
      this.rejectPending(requestId, asError(error));
    }
    return await response;
  }

  private beginResponse(
    requestId: string,
    signal: AbortSignal
  ): Promise<Response> {
    const response = new Promise<Response>((resolve, reject) => {
      const abort = () => {
        if (!this.pending.has(requestId)) return;
        this.rememberCancelled(requestId);
        void this.send({
          v: 1,
          type: "request.abort",
          requestId,
          reason: "caller aborted",
        }).catch(() => undefined);
        this.rejectPending(requestId, abortError(signal.reason));
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(requestId, {
        resolve,
        reject,
        controller: null,
        sequence: 0,
        credit: 0,
        started: false,
        settled: false,
        abortCleanup: () => signal.removeEventListener("abort", abort),
      });
    });
    // A rejection can arrive before the caller finishes writing request frames.
    void response.catch(() => undefined);
    return response;
  }

  private onFrame(frame: ServicesSidecarChannel.Frame): void {
    switch (frame.type) {
      case "bootstrap": {
        if (this.bootstrapped || this.revision !== -1) {
          throw new Error("duplicate services sidecar bootstrap");
        }
        this.bootstrapped = true;
        this.retainedImages = frame.retainedImages === true;
        this.revision = frame.revision;
        this.grants = frame.grants.map((grant) => ({
          ...grant,
          origins: [...grant.origins],
        }));
        const resolve = this.bootstrapResolve;
        this.bootstrapResolve = null;
        this.bootstrapReject = null;
        const value = {
          password: frame.password,
          daemonPort: frame.daemonPort,
          revision: frame.revision,
          ...(frame.retainedImages && { retainedImages: true as const }),
        };
        if (resolve) resolve(value);
        else this.bootstrapValue = value;
        return;
      }
      case "grant.update":
        this.requireBootstrap();
        if (frame.revision <= this.revision) {
          throw new Error("stale provider-network grant revision");
        }
        this.revision = frame.revision;
        this.grants = frame.grants.map((grant) => ({
          ...grant,
          origins: [...grant.origins],
        }));
        void this.send({
          v: 1,
          type: "grant.applied",
          revision: frame.revision,
        }).catch((error) => this.fail(asError(error)));
        return;
      case "response.start":
        if (this.ignoreCancelledResponse(frame)) return;
        this.onResponseStart(frame);
        return;
      case "response.chunk":
        if (this.ignoreCancelledResponse(frame)) return;
        this.onResponseChunk(frame);
        return;
      case "response.end":
        if (this.ignoreCancelledResponse(frame)) return;
        this.onResponseEnd(frame);
        return;
      case "response.error":
        if (this.ignoreCancelledResponse(frame)) return;
        this.onResponseError(frame);
        return;
      case "shutdown":
        this.shutdownRequested = true;
        this.deliverShutdown();
        return;
      default:
        throw new Error(`unexpected host frame: ${frame.type}`);
    }
  }

  private onResponseStart(
    frame: ServicesSidecarChannel.ResponseStartFrame
  ): void {
    const pending = this.requirePending(frame.requestId);
    if (pending.started) throw new Error("duplicate response.start");
    pending.started = true;
    const headers = new Headers();
    for (const [name, value] of frame.headers) headers.append(name, value);

    let body: ReadableStream<Uint8Array> | null = null;
    if (frame.hasBody) {
      body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          pending.controller = controller;
        },
        pull: () => {
          if (pending.credit > 0 || !this.pending.has(frame.requestId)) return;
          pending.credit = RESPONSE_CREDIT_BYTES;
          void this.send({
            v: 1,
            type: "response.credit",
            requestId: frame.requestId,
            bytes: RESPONSE_CREDIT_BYTES,
          }).catch((error) =>
            this.rejectPending(frame.requestId, asError(error))
          );
        },
        cancel: () => {
          if (!this.pending.has(frame.requestId)) return;
          this.rememberCancelled(frame.requestId);
          void this.send({
            v: 1,
            type: "request.abort",
            requestId: frame.requestId,
            reason: "response body cancelled",
          }).catch(() => undefined);
          this.finishPending(frame.requestId);
        },
      });
    }
    pending.settled = true;
    pending.resolve(
      new Response(body, {
        status: frame.status,
        statusText: frame.statusText,
        headers,
      })
    );
  }

  private onResponseChunk(
    frame: ServicesSidecarChannel.ResponseChunkFrame
  ): void {
    const pending = this.requirePending(frame.requestId);
    if (!pending.started || !pending.controller) {
      throw new Error("response.chunk arrived before a body response");
    }
    if (frame.sequence !== pending.sequence) {
      throw new Error("response chunk sequence mismatch");
    }
    const chunk = Buffer.from(frame.data, "base64");
    if (chunk.length > pending.credit) {
      throw new Error("response exceeded sidecar credit");
    }
    pending.sequence += 1;
    pending.credit -= chunk.length;
    pending.controller.enqueue(chunk);
  }

  private onResponseEnd(frame: ServicesSidecarChannel.ResponseEndFrame): void {
    const pending = this.requirePending(frame.requestId);
    if (!pending.started || frame.sequence !== pending.sequence) {
      throw new Error("response end sequence mismatch");
    }
    pending.controller?.close();
    this.finishPending(frame.requestId);
  }

  private onResponseError(
    frame: ServicesSidecarChannel.ResponseErrorFrame
  ): void {
    const error = new Error(
      frame.message || `provider request failed: ${frame.code}`
    );
    if (frame.code === "aborted") error.name = "AbortError";
    if (frame.code === "overloaded")
      error.name = "ProviderNetworkOverloadedError";
    this.rejectPending(frame.requestId, error);
  }

  private requirePending(requestId: string): PendingResponse {
    const pending = this.pending.get(requestId);
    if (!pending) throw new Error("response names an unknown request");
    return pending;
  }

  private rejectPending(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    if (pending.started) pending.controller?.error(error);
    if (!pending.settled) pending.reject(error);
    this.finishPending(requestId);
  }

  private finishPending(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    pending.abortCleanup();
    this.pending.delete(requestId);
  }

  private rememberCancelled(requestId: string): void {
    this.cancelled.add(requestId);
    while (this.cancelled.size > MAX_CANCELLED_TOMBSTONES) {
      const oldest = this.cancelled.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cancelled.delete(oldest);
    }
  }

  private ignoreCancelledResponse(
    frame:
      | ServicesSidecarChannel.ResponseStartFrame
      | ServicesSidecarChannel.ResponseChunkFrame
      | ServicesSidecarChannel.ResponseEndFrame
      | ServicesSidecarChannel.ResponseErrorFrame
  ): boolean {
    if (!this.cancelled.has(frame.requestId)) return false;
    if (frame.type === "response.end" || frame.type === "response.error") {
      this.cancelled.delete(frame.requestId);
    }
    return true;
  }

  private requireBootstrap(): void {
    if (!this.bootstrapped) throw new Error("frame arrived before bootstrap");
  }

  private deliverShutdown(): void {
    if (
      !this.shutdownRequested ||
      this.shutdownDelivered ||
      !this.shutdownHandler
    ) {
      return;
    }
    this.shutdownDelivered = true;
    this.shutdownHandler();
  }

  private async send(
    frame: ServicesSidecarChannel.SidecarToHostFrame
  ): Promise<void> {
    if (this.closed) throw new Error("provider network channel is closed");
    await this.writer.write(frame);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.bootstrapReject?.(error);
    this.bootstrapResolve = null;
    this.bootstrapReject = null;
    for (const requestId of this.pending.keys()) {
      this.rejectPending(requestId, error);
    }
    this.cancelled.clear();
    if (this.fatalHandler) this.fatalHandler(error);
    else this.fatalValue = error;
  }
}

function abortError(reason: unknown): Error {
  const error = new Error(
    typeof reason === "string" ? reason : "The operation was aborted."
  );
  error.name = "AbortError";
  return error;
}

async function readImageResponse(
  response: Response
): Promise<RetainedImageResult> {
  if (response.status !== 200) {
    if (response.body) {
      await response.body.cancel();
      return { kind: "uncertain" };
    }
    switch (response.status) {
      case 204:
        return { kind: "unsupported" };
      case 400:
        return { kind: "refused", code: "invalid_input" };
      case 409:
        return { kind: "refused", code: "provider_unavailable" };
      default:
        return { kind: "uncertain" };
    }
  }
  const media_type = response.headers.get("content-type");
  if (
    !response.body ||
    !media_type ||
    !/^image\/(png|jpeg|webp|gif)$/.test(media_type)
  ) {
    await response.body?.cancel();
    return { kind: "uncertain" };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > RetainedImageOperation.maxImageBytes) {
        await reader.cancel();
        return { kind: "uncertain" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return bytes
    ? {
        kind: "complete",
        image: { data: Buffer.concat(chunks, bytes), media_type },
      }
    : { kind: "uncertain" };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
