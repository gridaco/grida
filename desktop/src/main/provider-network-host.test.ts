import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { net, session } from "electron";
import type {
  RetainedImageExecution,
  RetainedImageResult,
} from "@grida/ai-host/media-server";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.25" },
  session: {
    fromPartition:
      vi.fn<(partition: string, options?: { cache?: boolean }) => unknown>(),
  },
  net: { request: vi.fn<(...args: unknown[]) => unknown>() },
}));

import { ProviderNetworkPolicy } from "../provider-network-policy";
import { ServicesSidecarChannel } from "../services-sidecar-channel";
import { ProviderNetworkAuthority } from "./provider-network-authority";
import {
  ProviderNetworkHost,
  requestThroughSession,
  responseFromIncoming,
} from "./provider-network-host";
import { NativeProviderEgress } from "./native-provider-egress";

describe("ProviderNetworkHost", () => {
  beforeEach(() => vi.clearAllMocks());

  it("identifies native provider traffic separately from browser navigation", async () => {
    const setUserAgent = vi.fn<(value: string) => void>();
    const setProxy = vi.fn<() => Promise<void>>(async () => undefined);
    vi.mocked(session.fromPartition).mockReturnValue({
      setUserAgent,
      setProxy,
    } as never);
    await ProviderNetworkHost.nativeProviderNetwork(
      new ProviderNetworkAuthority("https://grida.co"),
      "provider:built-in"
    );
    expect(session.fromPartition).toHaveBeenCalledWith("grida-agent-provider", {
      cache: false,
    });
    expect(setUserAgent).toHaveBeenCalledWith(
      "Grida/0.0.25 NativeProviderClient"
    );
    expect(setProxy).toHaveBeenCalledWith({ mode: "system" });
    expect(net.request).not.toHaveBeenCalled();
  });

  it("pins authenticated subscription discovery to a bodyless GET on the Main-only grant", async () => {
    const authority = new ProviderNetworkAuthority("https://gg.example.test");
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy: vi.fn<() => Promise<void>>(async () => {}),
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    mockEmptyProviderResponse();
    const subscription = await ProviderNetworkHost.nativeProviderNetwork(
      authority,
      ProviderNetworkPolicy.CHATGPT_SUBSCRIPTION_GRANT_ID
    );
    await subscription.getSubscriptionModels!(
      new Headers({
        accept: "application/json",
        authorization: "Bearer fixture",
        "chatgpt-account-id": "fixture-account",
      }),
      new AbortController().signal,
      "0.177.0"
    );
    expect(() =>
      subscription.getSubscriptionModels!(
        new Headers(),
        new AbortController().signal,
        "0.177.0&extra=1"
      )
    ).toThrow("invalid_subscription_client_version");
    expect(net.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: "https://chatgpt.com/backend-api/codex/models?client_version=0.177.0",
        method: "GET",
        redirect: "manual",
        credentials: "omit",
      })
    );
    const ordinary = await ProviderNetworkHost.nativeProviderNetwork(
      authority,
      ProviderNetworkPolicy.BUILTIN_PROVIDER_GRANT_ID
    );
    expect(ordinary.getSubscriptionModels).toBeUndefined();
  });

  it.each(["generation", "edit"] as const)(
    "sends a subscription image %s only through its fixed Main operation without following a redirect",
    async (operation) => {
      const authority = new ProviderNetworkAuthority("https://gg.example.test");
      const networkSession = {
        setProxy: vi.fn<() => Promise<void>>(async () => {}),
        setUserAgent: vi.fn<(value: string) => void>(),
      };
      vi.mocked(session.fromPartition).mockReturnValue(networkSession as never);
      const subscription = await ProviderNetworkHost.nativeProviderNetwork(
        authority,
        ProviderNetworkPolicy.CHATGPT_SUBSCRIPTION_GRANT_ID
      );
      const ordinary = await ProviderNetworkHost.nativeProviderNetwork(
        authority,
        ProviderNetworkPolicy.BUILTIN_PROVIDER_GRANT_ID
      );
      const headers = new Headers({
        accept: "application/json",
        "content-type": "application/json",
        authorization: "Bearer fixture",
        "chatgpt-account-id": "fixture-workspace",
        originator: "grida",
        "x-codex-image-turn-id": "12345678-1234-4321-8765-4a4a4a4a4a4a",
      });
      const url =
        operation === "generation"
          ? ProviderNetworkPolicy.CHATGPT_SUBSCRIPTION_IMAGE_URL
          : ProviderNetworkPolicy.CHATGPT_SUBSCRIPTION_IMAGE_EDIT_URL;
      const prepare =
        operation === "generation"
          ? subscription.prepareSubscriptionImage!
          : subscription.prepareSubscriptionImageEdit!;
      expect(ordinary.prepareSubscriptionImage).toBeUndefined();
      expect(ordinary.prepareSubscriptionImageEdit).toBeUndefined();
      expect(() => subscription.prepare(url, headers)).toThrow(
        "ChatGPT subscription request is not allowed"
      );
      expect(() => prepare(new Headers())).toThrow(
        "ChatGPT subscription image request is not allowed"
      );
      expect(authority.grants().map(({ id }) => id)).not.toContain(
        ProviderNetworkPolicy.CHATGPT_SUBSCRIPTION_IMAGE_GRANT_ID
      );
      const outgoing = new EventEmitter();
      Object.assign(outgoing, {
        setHeader: vi.fn<(name: string, value: string) => void>(),
        abort: vi.fn<() => void>(),
        end: vi.fn<() => void>(() => {
          outgoing.emit("redirect", 307, "POST", url, {});
        }),
      });
      vi.mocked(net.request).mockReturnValue(outgoing as never);
      const dispatch = prepare(headers)!;
      expect(net.request).not.toHaveBeenCalled();
      const result = await dispatch(
        Buffer.from("{}"),
        new AbortController().signal
      );
      expect(result.status).toBe(307);
      expect(net.request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          url,
          method: "POST",
          redirect: "manual",
          credentials: "omit",
        })
      );
    }
  );

  it("issues the project model GET only from the dedicated Main grant", async () => {
    const authority = new ProviderNetworkAuthority("https://gg.example.test");
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy: vi.fn<() => Promise<void>>(async () => {}),
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    mockEmptyProviderResponse();
    const project = await ProviderNetworkHost.nativeProviderNetwork(
      authority,
      ProviderNetworkPolicy.OPENAI_PROJECT_GRANT_ID
    );
    const headers = new Headers({
      authorization: "Bearer project-fixture",
      accept: "application/json",
    });
    await project.getOpenAiModels!(headers, new AbortController().signal);
    expect(net.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: ProviderNetworkPolicy.OPENAI_MODELS_URL,
        method: "GET",
        redirect: "manual",
        credentials: "omit",
      })
    );
    const builtIn = await ProviderNetworkHost.nativeProviderNetwork(
      authority,
      ProviderNetworkPolicy.BUILTIN_PROVIDER_GRANT_ID
    );
    expect(builtIn.getOpenAiModels).toBeUndefined();
    expect(project.getSubscriptionModels).toBeUndefined();
  });

  it("uses the OpenRouter key only on fixed video status and content paths", async () => {
    const authority = new ProviderNetworkAuthority("https://gg.example.test");
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy: vi.fn<() => Promise<void>>(async () => {}),
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    const builtIn = await ProviderNetworkHost.nativeProviderNetwork(
      authority,
      ProviderNetworkPolicy.BUILTIN_PROVIDER_GRANT_ID
    );
    const headers = new Headers({ authorization: "Bearer fixture" });
    const signal = new AbortController().signal;
    const base = "https://openrouter.ai/api/v1/videos/";
    for (const target of [
      "https://other.openrouter.ai/api/v1/videos/job-1",
      `${base}job-1%2Fcontent`,
      `${base}job-1/content?index=1`,
      `${base}models?model=x`,
    ]) {
      expect(
        await builtIn.getOpenRouterVideo!(target, headers, signal)
      ).toBeNull();
    }
    expect(net.request).not.toHaveBeenCalled();
    for (const target of [`${base}job-1`, `${base}job-1/content?index=0`]) {
      mockEmptyProviderResponse();
      await builtIn.getOpenRouterVideo!(target, headers, signal);
      expect(net.request).toHaveBeenLastCalledWith(
        expect.objectContaining({
          url: target,
          method: "GET",
          redirect: "manual",
          credentials: "omit",
        })
      );
    }
  });

  it.each(["openai", "openrouter"] as const)(
    "sends %s Voice only through the private Chromium session and refuses redirects",
    async (provider) => {
      const networkSession = {
        setProxy: vi.fn<() => Promise<void>>(async () => {}),
        setUserAgent: vi.fn<(value: string) => void>(),
      } as never;
      vi.mocked(session.fromPartition).mockReturnValue(networkSession);
      const request = new EventEmitter() as EventEmitter & {
        end: (body: Buffer) => void;
        setHeader: () => void;
      };
      request.end = vi.fn<(body: Buffer) => void>(() => {
        request.emit("redirect", 307, "POST", "https://elsewhere.invalid/", {});
      });
      request.setHeader = vi.fn<() => void>();
      vi.mocked(net.request).mockReturnValueOnce(request as never);

      const send = ProviderNetworkHost.voiceTranscriptionNetwork();
      expect(session.fromPartition).not.toHaveBeenCalled();
      const response = await send(
        provider,
        new Headers({
          authorization: "Bearer voice-fixture",
          "content-type":
            provider === "openrouter"
              ? "application/json"
              : "multipart/form-data; boundary=fixture",
        }),
        new Uint8Array([1, 2, 3]).buffer,
        new AbortController().signal
      );

      expect(response.status).toBe(307);
      expect(net.request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          url: ProviderNetworkPolicy.voiceRoutes[provider].url,
          method: "POST",
          session: networkSession,
          redirect: "manual",
          credentials: "omit",
        })
      );
      expect(request.end).toHaveBeenCalledExactlyOnceWith(
        Buffer.from([1, 2, 3])
      );
    }
  );

  it("bootstraps and updates control while authorized provider session setup is pending", async () => {
    const pending = Promise.withResolvers<void>();
    const setProxy = vi.fn<() => Promise<void>>(() => pending.promise);
    const setUserAgent = vi.fn<(value: string) => void>();
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy,
      setUserAgent,
    } as never);
    mockEmptyProviderResponse();
    const harness = await createElectronHarness();
    expect(session.fromPartition).not.toHaveBeenCalled();
    await harness.start();
    await harness.request("denied", "https://untrusted.invalid");
    expect((await harness.untilFrame("response.error")).code).toBe("denied");
    expect(session.fromPartition).not.toHaveBeenCalled();
    await harness.request("authorized");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.fromPartition).toHaveBeenNthCalledWith(
      1,
      "grida-agent-provider",
      { cache: false }
    );
    expect(setProxy).toHaveBeenCalledWith({ mode: "system" });
    expect(setUserAgent).toHaveBeenCalledWith(
      "Grida/0.0.25 NativeProviderClient"
    );
    expect(net.request).not.toHaveBeenCalled();
    const updated = harness.host.updateGrants();
    const grant = await harness.untilFrame("grant.update");
    await harness.sidecar.write({
      v: 1,
      type: "grant.applied",
      revision: grant.revision,
    });
    await updated;
    expect(net.request).not.toHaveBeenCalled();
    pending.resolve();
    await harness.untilFrame("response.end");
    await harness.request("second");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(net.request).toHaveBeenCalledTimes(2);
    expect(setProxy).toHaveBeenCalledTimes(1);
    expect(harness.fatal).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("reports failed provider setup without breaking control and retries the next authorized request", async () => {
    const pending = Promise.withResolvers<void>();
    let attempt = 0;
    const setProxy = vi.fn<() => Promise<void>>(() =>
      attempt++ === 0 ? pending.promise : Promise.resolve()
    );
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy,
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    mockEmptyProviderResponse();
    const harness = await createElectronHarness();
    await harness.start();
    await harness.request("first");
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending.reject(new Error("private system proxy setup failure"));
    expect(await harness.untilFrame("response.error")).toMatchObject({
      requestId: "first",
      code: "network",
      message: "provider network request failed",
    });
    expect(net.request).not.toHaveBeenCalled();
    expect(harness.fatal).not.toHaveBeenCalled();
    await harness.request("retry");
    await harness.untilFrame("response.end");
    expect(setProxy).toHaveBeenCalledTimes(2);
    expect(net.request).toHaveBeenCalledTimes(1);
    harness.host.close();
  });

  it("reuses the same nonpersistent Chromium context after a channel restart", async () => {
    const setProxy = vi.fn<() => Promise<void>>(async () => undefined);
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy,
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    mockEmptyProviderResponse();
    for (let restart = 0; restart < 2; restart++) {
      const harness = await createElectronHarness();
      await harness.start();
      await harness.request("provider");
      await harness.untilFrame("response.end");
      harness.host.close();
    }
    expect(vi.mocked(session.fromPartition).mock.calls).toEqual([
      ["grida-agent-provider", { cache: false }],
      ["grida-agent-provider", { cache: false }],
    ]);
  });

  it("re-authorizes a provider grant revoked while system proxy setup was pending", async () => {
    const pending = Promise.withResolvers<void>();
    vi.mocked(session.fromPartition).mockReturnValue({
      setUserAgent: vi.fn<(value: string) => void>(),
      setProxy: vi.fn<() => Promise<void>>(() => pending.promise),
    } as never);
    const harness = await createElectronHarness();
    const endpoint = "http://127.0.0.1:11434/v1";
    harness.authority.approveCustomEndpoint("fixture", endpoint);
    const grant = harness.authority.approvedEndpointGrant("fixture", endpoint)!;
    await harness.start();
    await harness.request("revoked", endpoint + "/models", grant);
    await new Promise<void>((resolve) => setImmediate(resolve));
    harness.authority.revokeCustomEndpoint("fixture");
    pending.resolve();
    expect(await harness.untilFrame("response.error")).toMatchObject({
      requestId: "revoked",
      code: "denied",
    });
    expect(net.request).not.toHaveBeenCalled();
    expect(harness.fatal).not.toHaveBeenCalled();
    harness.host.close();
  });

  it.each(["resolve", "reject"] as const)(
    "does not dispatch or write after close when pending provider setup later %ss",
    async (outcome) => {
      const pending = Promise.withResolvers<void>();
      vi.mocked(session.fromPartition).mockReturnValue({
        setUserAgent: vi.fn<(value: string) => void>(),
        setProxy: vi.fn<() => Promise<void>>(() => pending.promise),
      } as never);
      const harness = await createElectronHarness();
      await harness.start();
      await harness.request("pending");
      await new Promise<void>((resolve) => setImmediate(resolve));
      harness.host.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const count = harness.frames.length;
      if (outcome === "resolve") pending.resolve();
      else pending.reject(new Error("late private setup failure"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(net.request).not.toHaveBeenCalled();
      expect(harness.frames).toHaveLength(count);
      expect(harness.fatal).not.toHaveBeenCalled();
    }
  );

  it("cancels a request during provider setup without cancelling setup shared by another request", async () => {
    const pending = Promise.withResolvers<void>();
    const setProxy = vi.fn<() => Promise<void>>(() => pending.promise);
    vi.mocked(session.fromPartition).mockReturnValue({
      setProxy,
      setUserAgent: vi.fn<(value: string) => void>(),
    } as never);
    mockEmptyProviderResponse();
    const harness = await createElectronHarness();
    await harness.start();
    await harness.request("cancelled");
    await harness.request("remaining");
    await harness.sidecar.write({
      v: 1,
      type: "request.abort",
      requestId: "cancelled",
    });
    pending.resolve();
    expect(await harness.untilFrame("response.end")).toMatchObject({
      requestId: "remaining",
    });
    expect(setProxy).toHaveBeenCalledTimes(1);
    expect(net.request).toHaveBeenCalledTimes(1);
    expect(
      harness.frames.some(
        (frame) => "requestId" in frame && frame.requestId === "cancelled"
      )
    ).toBe(false);
    harness.host.close();
  });

  it("safely observes ready rejection when bootstrap output fails first", async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("bootstrap pipe failed"));
      },
    });
    const host = new ProviderNetworkHost(
      new PassThrough(),
      output,
      new ProviderNetworkAuthority("https://grida.co"),
      { fetch: vi.fn<() => Promise<Response>>() },
      vi.fn<(error: Error) => void>()
    );
    const ready = host.waitForReady();

    await expect(
      host.bootstrap("a-secure-spawn-password", 43123)
    ).rejects.toThrow(/bootstrap pipe failed/);
    host.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(ready).rejects.toThrow(/stopped/);
  });

  it("times out grant publication even while its update write is blocked", async () => {
    vi.useFakeTimers();
    const output = new FirstWriteBlockedWritable();
    const authority = new ProviderNetworkAuthority("https://grida.co");
    authority.approveCustomEndpoint("ollama", "http://localhost:11434/v1");
    const host = new ProviderNetworkHost(
      new PassThrough(),
      output,
      authority,
      { fetch: vi.fn<() => Promise<Response>>() },
      vi.fn<(error: Error) => void>()
    );
    try {
      const update = host.updateGrants();
      await output.untilBlocked();
      const rejection = update.catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(5_000);
      const error = await rejection;
      expect(error).toEqual(
        expect.objectContaining({
          message: expect.stringMatching(/acknowledgement timed out/),
        })
      );
    } finally {
      host.close();
      output.release();
      vi.useRealTimers();
    }
  });

  it.each([
    { action: "cancel", status: "interrupted", abortCalls: 1 },
    { action: "complete", status: "end", abortCalls: 0 },
  ] as const)(
    "can $action a native provider response after Chromium closes its request object",
    async ({ action, status, abortCalls }) => {
      const incoming = Object.assign(new PassThrough(), {
        rawHeaders: ["content-type", "text/event-stream"],
        statusCode: 200,
        statusMessage: "OK",
      });
      const request = Object.assign(new EventEmitter(), {
        abort: vi.fn<() => void>(() => {
          incoming.destroy();
        }),
        setHeader: vi.fn<(name: string, value: string) => void>(),
        end: vi.fn<() => void>(() => {
          request.emit("close");
        }),
      });
      vi.mocked(net.request).mockReturnValue(request as never);
      vi.mocked(session.fromPartition).mockReturnValue({
        setUserAgent: vi.fn<(value: string) => void>(),
        setProxy: vi.fn<(config: unknown) => Promise<void>>(),
      } as never);
      const authority = new ProviderNetworkAuthority("https://grida.co");
      const network = await ProviderNetworkHost.nativeProviderNetwork(
        authority,
        "provider:built-in"
      );
      const endpoint = "https://openrouter.ai/api/v1";
      const egress = new NativeProviderEgress(
        network,
        "openai-compatible",
        endpoint,
        "fixture"
      );
      const id = "f78fb11f-4e95-4c02-a315-3bcfd15bc536";
      try {
        await expect(
          egress.exchange({
            id,
            action: "open",
            target: endpoint + "/chat/completions",
            headers: [
              ["content-type", "application/json"],
              ["accept", "text/event-stream"],
            ],
            timeoutMs: 1000,
            maxResponseBytes: 1024,
            initial: Buffer.from("{}").toString("base64"),
          })
        ).resolves.toEqual({ status: "accepted" });
        const dispatch = egress.exchange({ id, action: "dispatch" });
        expect(request.end).toHaveBeenCalledTimes(1);
        request.emit("response", incoming);
        await expect(dispatch).resolves.toMatchObject({ status: "ready" });
        const chunk = Buffer.from("data: first\n\n");
        incoming.write(chunk);
        await expect(egress.exchange({ id, action: "read" })).resolves.toEqual({
          status: "chunk",
          data: chunk.toString("base64"),
        });

        const held = egress.exchange({ id, action: "read" });
        if (action === "cancel") egress.cancel({ id });
        else incoming.end();
        await expect(held).resolves.toEqual({ status });
        expect(request.abort).toHaveBeenCalledTimes(abortCalls);
      } finally {
        egress.close();
      }
    }
  );

  it("aborts and drains a late response after interactive proxy auth", async () => {
    const request = Object.assign(new EventEmitter(), {
      abort: vi.fn<() => void>(),
      setHeader: vi.fn<(name: string, value: string) => void>(),
      end: vi.fn<() => void>(),
    });
    vi.mocked(net.request).mockReturnValue(request as never);
    const pending = requestThroughSession(
      {} as never,
      "https://openrouter.ai/api/v1/models",
      { method: "GET" }
    );
    const callback = vi.fn<(username?: string, password?: string) => void>();

    request.emit("login", {}, callback);

    await expect(pending).rejects.toMatchObject({
      name: "AgentProxyAuthenticationError",
    });
    expect(request.abort).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledTimes(1);

    const late = Object.assign(Readable.from(["late"]), {
      rawHeaders: [],
      statusCode: 200,
      statusMessage: "OK",
    });
    const destroy = vi.spyOn(late, "destroy");
    request.emit("response", late);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("streams an authorized provider response only against sidecar credit", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const harness = createHarness({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("hello world"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/plain" } }
        );
      },
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_1",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: [
        ["authorization", "Bearer secret"],
        ["content-type", "application/json"],
      ],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId: "req_1",
      sequence: 0,
      data: Buffer.from("{}").toString("base64"),
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_1",
      sequence: 1,
    });
    await harness.untilFrame("response.start");
    expect(
      harness.frames.some((frame) => frame.type === "response.chunk")
    ).toBe(false);

    await harness.sidecar.write({
      v: 1,
      type: "response.credit",
      requestId: "req_1",
      bytes: 5,
    });
    const first = await harness.untilFrame("response.chunk");
    expect(Buffer.from(first.data, "base64").toString()).toBe("hello");
    expect(harness.frames.some((frame) => frame.type === "response.end")).toBe(
      false
    );

    await harness.sidecar.write({
      v: 1,
      type: "response.credit",
      requestId: "req_1",
      bytes: 6,
    });
    await harness.untilFrame("response.end");
    const chunks = harness.frames
      .filter(
        (frame): frame is ServicesSidecarChannel.ResponseChunkFrame =>
          frame.type === "response.chunk"
      )
      .map((frame) => Buffer.from(frame.data, "base64"));
    expect(Buffer.concat(chunks).toString()).toBe("hello world");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(await new Response(calls[0].init.body).text()).toBe("{}");
    harness.host.close();
  });

  it("denies ungranted destinations without invoking the network adapter", async () => {
    const fetch = vi.fn<() => Promise<Response>>();
    const harness = createHarness({
      fetch,
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_denied",
      grantId: "provider:built-in",
      method: "GET",
      url: "https://example.com/private",
      headers: [],
      hasBody: false,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_denied",
      sequence: 0,
    });
    const error = await harness.untilFrame("response.error");
    expect(error.code).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("hard-bounds authorization-denied uploads in constant-time admission state", async () => {
    const fetch = vi.fn<() => Promise<Response>>();
    const harness = createHarness({ fetch });
    const admissionState = harness.host as unknown as {
      incoming: Map<string, unknown>;
      discardedIncomingCount: number;
    };
    await harness.start();

    for (let index = 0; index < 32; index += 1) {
      await harness.sidecar.write({
        v: 1,
        type: "request.start",
        requestId: `req_denied_flood_${index}`,
        grantId: "provider:built-in",
        method: "POST",
        url: "https://attacker.example/upload",
        headers: [],
        hasBody: true,
      });
    }
    expect(admissionState.incoming.size).toBe(32);
    expect(admissionState.discardedIncomingCount).toBe(32);
    expect(harness.fatal).not.toHaveBeenCalled();

    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_denied_flood_overflow",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://attacker.example/upload",
      headers: [],
      hasBody: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(harness.fatal).toHaveBeenCalledTimes(1);
    expect(harness.fatal).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "excessive discarded provider uploads",
      })
    );
    expect(admissionState.incoming.size).toBe(0);
    expect(admissionState.discardedIncomingCount).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("rejects credential-bearing cross-origin redirects", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => Response.redirect("https://api.openrouter.ai/next", 307)
    );
    const harness = createHarness({
      fetch,
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_redirect",
      grantId: "provider:built-in",
      method: "GET",
      url: "https://openrouter.ai/start",
      headers: [["authorization", "Bearer secret"]],
      hasBody: false,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_redirect",
      sequence: 0,
    });
    const error = await harness.untilFrame("response.error");
    expect(error.code).toBe("denied");
    expect(fetch).toHaveBeenCalledTimes(1);
    harness.host.close();
  });

  it("rejects cross-origin provider redirects without guessing credential shape", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => Response.redirect("https://api.openrouter.ai/next", 307)
    );
    const harness = createHarness({
      fetch,
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_redirect_query_body",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://openrouter.ai/start?opaque_token=secret",
      headers: [["content-type", "application/octet-stream"]],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId: "req_redirect_query_body",
      sequence: 0,
      data: Buffer.from("opaque-secret-body").toString("base64"),
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_redirect_query_body",
      sequence: 1,
    });
    expect((await harness.untilFrame("response.error")).code).toBe("denied");
    expect(fetch).toHaveBeenCalledTimes(1);
    harness.host.close();
  });

  it("preserves HEAD across a same-origin 303 redirect", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const harness = createHarness({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return calls.length === 1
          ? Response.redirect("https://openrouter.ai/next", 303)
          : new Response(null, { status: 204 });
      },
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_head_303",
      grantId: "provider:built-in",
      method: "HEAD",
      url: "https://openrouter.ai/start",
      headers: [["accept", "application/json"]],
      hasBody: false,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_head_303",
      sequence: 0,
    });
    await harness.untilFrame("response.end");

    expect(calls.map(({ init }) => init.method)).toEqual(["HEAD", "HEAD"]);
    expect(calls[1].init.body).toBeUndefined();
    harness.host.close();
  });

  it("drops body metadata when a 303 rewrites POST to GET", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const harness = createHarness({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return calls.length === 1
          ? Response.redirect("https://openrouter.ai/next", 303)
          : new Response(null, { status: 204 });
      },
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_post_303",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://openrouter.ai/start",
      headers: [
        ["accept", "application/json"],
        ["authorization", "Bearer secret"],
        ["content-encoding", "gzip"],
        ["content-language", "en"],
        ["content-location", "/payload"],
        ["content-type", "application/json"],
      ],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId: "req_post_303",
      sequence: 0,
      data: Buffer.from("payload").toString("base64"),
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_post_303",
      sequence: 1,
    });
    await harness.untilFrame("response.end");

    expect(calls).toHaveLength(2);
    expect(calls[0].init.method).toBe("POST");
    expect(await new Response(calls[0].init.body).text()).toBe("payload");
    expect(calls[1].init.method).toBe("GET");
    expect(calls[1].init.body).toBeUndefined();
    const redirectedHeaders = new Headers(calls[1].init.headers);
    expect(redirectedHeaders.get("accept")).toBe("application/json");
    expect(redirectedHeaders.get("authorization")).toBe("Bearer secret");
    for (const name of [
      "content-encoding",
      "content-language",
      "content-length",
      "content-location",
      "content-type",
    ]) {
      expect(redirectedHeaders.has(name)).toBe(false);
    }
    harness.host.close();
  });

  it("does not turn the provider-asset lane into arbitrary public fetch", async () => {
    const fetch = vi.fn<() => Promise<Response>>();
    const harness = createHarness({
      fetch,
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_download",
      grantId: "download:provider-assets",
      method: "GET",
      url: "https://attacker.example/encoded-secret",
      headers: [],
      hasBody: false,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_download",
      sequence: 0,
    });
    const error = await harness.untilFrame("response.error");
    expect(error.code).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("waits for the sidecar to acknowledge a grant revision", async () => {
    const harness = createHarness({
      fetch: vi.fn<() => Promise<Response>>(),
    });
    await harness.start();
    harness.authority.approveCustomEndpoint(
      "ollama",
      "http://localhost:11434/v1"
    );
    let settled = false;
    const update = harness.host.updateGrants().then(() => {
      settled = true;
    });
    const frame = await harness.untilFrame("grant.update");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    await harness.sidecar.write({
      v: 1,
      type: "grant.applied",
      revision: frame.revision,
    });
    await update;
    expect(settled).toBe(true);
    harness.host.close();
  });

  it("re-authorizes a held request against revocation before execution", async () => {
    const fetch = vi.fn<() => Promise<Response>>();
    const harness = createHarness({ fetch });
    harness.authority.approveCustomEndpoint(
      "ollama",
      "http://localhost:11434/v1"
    );
    const grant = harness.authority
      .grants()
      .find((candidate) => candidate.id.startsWith("provider:custom:"))!;
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_stale",
      grantId: grant.id,
      method: "GET",
      url: "http://localhost:11434/api/tags",
      headers: [],
      hasBody: false,
    });
    harness.authority.revokeCustomEndpoint("ollama");
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_stale",
      sequence: 0,
    });
    expect((await harness.untilFrame("response.error")).code).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("withholds remote custom hostnames because route checks are not atomic", async () => {
    const harness = createHarness({
      fetch: vi.fn<() => Promise<Response>>(),
    });
    await expect(
      harness.host.describeCustomEndpoint("https://llm.example/v1")
    ).rejects.toThrow(/remote custom provider hostnames are unavailable/);
    await expect(
      harness.host.describeCustomEndpoint("http://localhost:11434/v1")
    ).resolves.toMatchObject({
      origin: "http://localhost:11434",
    });
    await expect(
      harness.host.describeCustomEndpoint("http://ollama.local:11434/v1")
    ).rejects.toThrow(/remote custom provider hostnames are unavailable/);
    harness.host.close();
  });

  it("returns bounded per-request overload instead of killing shared work", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => new Response(null, { status: 204 })
    );
    const harness = createHarness({ fetch });
    await harness.start();
    for (let index = 0; index < 33; index += 1) {
      await harness.sidecar.write({
        v: 1,
        type: "request.start",
        requestId: `req_capacity_${index}`,
        grantId: "provider:built-in",
        method: "GET",
        url: "https://openrouter.ai/api/v1/models",
        headers: [],
        hasBody: false,
      });
    }

    const error = await harness.untilFrame("response.error");
    expect(error.requestId).toBe("req_capacity_32");
    expect(error.code).toBe("overloaded");
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_capacity_32",
      sequence: 0,
    });

    expect(harness.fatal).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("counts cancelled image execution until its reconciliation finishes", async () => {
    const executions = new Map<
      string,
      { signal: AbortSignal; settle: (result: RetainedImageResult) => void }
    >();
    const harness = createHarness(
      { fetch: vi.fn<() => Promise<Response>>() },
      {
        generate: ({ operationId, signal }) =>
          new Promise((settle) => {
            executions.set(operationId, { signal, settle });
          }),
        allowsFallback: async () => false,
      }
    );
    const operationId = (attempt: number) =>
      attempt.toString(16).padStart(32, "0");
    const requestId = (attempt: number) => `image_${attempt}`;
    const submit = (attempt: number) =>
      harness.sidecar.write({
        v: 1,
        type: "image.generate",
        requestId: requestId(attempt),
        image: {
          operationId: operationId(attempt),
          modelId: "openai/gpt-image-2.6-sunburst",
          bindingId: "openai/gpt-image-2.6-sunburst",
          provider: "vercel",
          chat: true,
          prompt: "A blue square",
          credential: { nonce: "a".repeat(32), proof: "b".repeat(64) },
        },
      });
    try {
      await harness.start();
      for (let attempt = 0; attempt < 32; attempt++) await submit(attempt);
      expect(executions.size).toBe(32);
      await harness.sidecar.write({
        v: 1,
        type: "request.abort",
        requestId: requestId(0),
      });
      const cancelled = executions.get(operationId(0))!;
      expect(cancelled.signal.aborted).toBe(true);

      await submit(32);
      expect(await harness.untilFrame("response.error")).toMatchObject({
        requestId: requestId(32),
        code: "overloaded",
      });
      expect(executions.has(operationId(32))).toBe(false);

      cancelled.settle({ kind: "uncertain" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await submit(33);
      const accepted = executions.get(operationId(33))!;
      expect(accepted.signal.aborted).toBe(false);
      accepted.settle({ kind: "unsupported" });
      expect(await harness.untilFrame("response.start")).toMatchObject({
        requestId: requestId(33),
        status: 204,
      });
      expect(harness.fatal).not.toHaveBeenCalled();
    } finally {
      harness.host.close();
      for (const execution of executions.values())
        execution.settle({ kind: "uncertain" });
    }
  });

  it("carries a full bounded Tripo mesh upload through main without widening other requests", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (_url, init) => {
        expect((init.body as Buffer).byteLength).toBe(60_000_512);
        return new Response(null, { status: 204 });
      }
    );
    const harness = createHarness({ fetch });
    await harness.start();
    try {
      await harness.sidecar.write({
        v: 1,
        type: "request.start",
        requestId: "mesh_upload",
        grantId: "provider:built-in",
        method: "POST",
        url: "https://openapi.tripo3d.ai/v3/files",
        headers: [
          ["content-type", "multipart/form-data; boundary=grida-upload"],
        ],
        hasBody: true,
      });
      const chunk = Buffer.alloc(48 * 1024);
      let sequence = 0;
      for (let offset = 0; offset < 60_000_512; offset += chunk.length) {
        await harness.sidecar.write({
          v: 1,
          type: "request.chunk",
          requestId: "mesh_upload",
          sequence: sequence++,
          data: chunk
            .subarray(0, Math.min(chunk.length, 60_000_512 - offset))
            .toString("base64"),
        });
      }
      await harness.sidecar.write({
        v: 1,
        type: "request.end",
        requestId: "mesh_upload",
        sequence,
      });
      await harness.untilFrame("response.end");
      expect(fetch).toHaveBeenCalledOnce();
      expect(harness.fatal).not.toHaveBeenCalled();
    } finally {
      harness.host.close();
    }
  });

  it("bounds aggregate buffered uploads in Electron main", async () => {
    let resolveFirst!: (response: Response) => void;
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        await new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const harness = createHarness({
      fetch,
      maxBufferedRequestBodyBytes: 4,
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_memory_held",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: [["content-type", "application/json"]],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId: "req_memory_held",
      sequence: 0,
      data: Buffer.from("1234").toString("base64"),
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_memory_held",
      sequence: 1,
    });
    for (
      let attempt = 0;
      attempt < 20 && fetch.mock.calls.length === 0;
      attempt += 1
    ) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(fetch).toHaveBeenCalledTimes(1);

    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_memory_overflow",
      grantId: "provider:built-in",
      method: "POST",
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: [["content-type", "application/json"]],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId: "req_memory_overflow",
      sequence: 0,
      data: Buffer.from("x").toString("base64"),
    });

    const error = await harness.untilFrame("response.error");
    expect(error.requestId).toBe("req_memory_overflow");
    expect(error.code).toBe("overloaded");
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_memory_overflow",
      sequence: 1,
    });
    expect(harness.fatal).not.toHaveBeenCalled();
    resolveFirst(new Response(null, { status: 204 }));
    await harness.untilFrame("response.end");
    harness.host.close();
  });

  it("expires a discarded upload without a second terminal error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const harness = createHarness({
      fetch: vi.fn<() => Promise<Response>>(),
      maxBufferedRequestBodyBytes: 4,
    });
    const releaseRequestBody = vi.spyOn(
      harness.host as unknown as {
        releaseRequestBody(request: unknown): void;
      },
      "releaseRequestBody"
    );
    try {
      await harness.start();
      await harness.sidecar.write({
        v: 1,
        type: "request.start",
        requestId: "req_discard_timeout",
        grantId: "provider:built-in",
        method: "POST",
        url: "https://openrouter.ai/api/v1/chat/completions",
        headers: [["content-type", "application/json"]],
        hasBody: true,
      });
      await harness.sidecar.write({
        v: 1,
        type: "request.chunk",
        requestId: "req_discard_timeout",
        sequence: 0,
        data: Buffer.from("1234").toString("base64"),
      });
      await harness.sidecar.write({
        v: 1,
        type: "request.chunk",
        requestId: "req_discard_timeout",
        sequence: 1,
        data: Buffer.from("x").toString("base64"),
      });
      const firstError = await harness.untilFrame("response.error");
      expect(firstError).toMatchObject({
        requestId: "req_discard_timeout",
        code: "overloaded",
      });
      expect(releaseRequestBody).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(releaseRequestBody).toHaveBeenCalledTimes(2);
      expect(
        harness.frames.filter(
          (frame) =>
            frame.type === "response.error" &&
            frame.requestId === "req_discard_timeout"
        )
      ).toHaveLength(1);
      expect(
        (harness.host as unknown as { incoming: Map<string, unknown> }).incoming
          .size
      ).toBe(0);
      expect(harness.fatal).not.toHaveBeenCalled();
    } finally {
      harness.host.close();
      vi.useRealTimers();
    }
  });

  it("ignores credit that races a response ending exactly at the window", async () => {
    const bytes = new Uint8Array(128 * 1024);
    const harness = createHarness({
      fetch: async () => new Response(bytes),
    });
    await harness.start();
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId: "req_exact_credit",
      grantId: "provider:built-in",
      method: "GET",
      url: "https://openrouter.ai/api/v1/models",
      headers: [],
      hasBody: false,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId: "req_exact_credit",
      sequence: 0,
    });
    await harness.untilFrame("response.start");
    await harness.sidecar.write({
      v: 1,
      type: "response.credit",
      requestId: "req_exact_credit",
      bytes: 128 * 1024,
    });
    await harness.untilFrame("response.end");
    await harness.sidecar.write({
      v: 1,
      type: "response.credit",
      requestId: "req_exact_credit",
      bytes: 128 * 1024,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(harness.fatal).not.toHaveBeenCalled();
    harness.host.close();
  });

  it("removes stale wire-encoding headers from Electron-decoded bodies", async () => {
    const incoming = Object.assign(
      Readable.from([Buffer.from("decoded response")]),
      {
        rawHeaders: [
          "content-encoding",
          "gzip",
          "content-length",
          "43",
          "content-type",
          "text/plain",
        ],
        statusCode: 200,
        statusMessage: "OK",
      }
    );

    const response = responseFromIncoming(incoming as never, "GET");

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(await response.text()).toBe("decoded response");
  });

  it("retains representation metadata on a HEAD response", () => {
    const incoming = Object.assign(Readable.from([]), {
      rawHeaders: ["content-encoding", "gzip", "content-length", "43"],
      statusCode: 200,
      statusMessage: "OK",
    });

    const response = responseFromIncoming(incoming as never, "HEAD");

    expect(response.body).toBeNull();
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBe("43");
  });
});

function createHarness(
  adapter: {
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    maxBufferedRequestBodyBytes?: number;
  },
  retainedImages?: RetainedImageExecution
) {
  const sidecarOutput = new PassThrough();
  const sidecarInput = new PassThrough();
  const authority = new ProviderNetworkAuthority("https://grida.co");
  const fatal = vi.fn<(error: Error) => void>();
  const host = new ProviderNetworkHost(
    sidecarOutput,
    sidecarInput,
    authority,
    adapter,
    fatal,
    adapter.maxBufferedRequestBodyBytes,
    retainedImages
  );
  return observeHarness(host, sidecarOutput, sidecarInput, authority, fatal);
}

async function createElectronHarness() {
  const sidecarOutput = new PassThrough();
  const sidecarInput = new PassThrough();
  const authority = new ProviderNetworkAuthority("https://grida.co");
  const fatal = vi.fn<(error: Error) => void>();
  const host = await ProviderNetworkHost.create({
    input: sidecarOutput,
    output: sidecarInput,
    authority,
    onFatal: fatal,
  });
  return observeHarness(host, sidecarOutput, sidecarInput, authority, fatal);
}

function mockEmptyProviderResponse() {
  vi.mocked(net.request).mockImplementation(() => {
    const request = Object.assign(new EventEmitter(), {
      abort: vi.fn<() => void>(),
      setHeader: vi.fn<(name: string, value: string) => void>(),
      end: () => {
        queueMicrotask(() =>
          request.emit(
            "response",
            Object.assign(Readable.from([]), {
              rawHeaders: [],
              statusCode: 204,
              statusMessage: "No Content",
            })
          )
        );
      },
    });
    return request as never;
  });
}

function observeHarness(
  host: ProviderNetworkHost,
  sidecarOutput: PassThrough,
  sidecarInput: PassThrough,
  authority: ProviderNetworkAuthority,
  fatal: ReturnType<typeof vi.fn<(error: Error) => void>>
) {
  const sidecar = new ServicesSidecarChannel.Writer(sidecarOutput);
  const decoder = new ServicesSidecarChannel.Decoder();
  const frames: ServicesSidecarChannel.HostToSidecarFrame[] = [];
  sidecarInput.on("data", (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      frames.push(frame as ServicesSidecarChannel.HostToSidecarFrame);
    }
  });
  return {
    host,
    authority,
    fatal,
    sidecar,
    frames,
    async request(
      requestId: string,
      url = "https://openrouter.ai/api/v1/models",
      grantId = "provider:built-in"
    ) {
      await sidecar.write({
        v: 1,
        type: "request.start",
        requestId,
        grantId,
        method: "GET",
        url,
        headers: [],
        hasBody: false,
      });
      await sidecar.write({
        v: 1,
        type: "request.end",
        requestId,
        sequence: 0,
      });
    },
    async start() {
      const ready = host.waitForReady();
      await host.bootstrap("a-secure-spawn-password", 43123);
      await sidecar.write({ v: 1, type: "ready", port: 43123 });
      await expect(ready).resolves.toBe(43123);
    },
    async untilFrame<
      T extends ServicesSidecarChannel.HostToSidecarFrame["type"],
    >(
      type: T
    ): Promise<
      Extract<ServicesSidecarChannel.HostToSidecarFrame, { type: T }>
    > {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const frame = frames.find((candidate) => candidate.type === type);
        if (frame) {
          return frame as Extract<
            ServicesSidecarChannel.HostToSidecarFrame,
            { type: T }
          >;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error(`frame not observed: ${type}`);
    },
  };
}

class FirstWriteBlockedWritable extends Writable {
  private blockedCallback: ((error?: Error | null) => void) | null = null;
  private blockedResolve: (() => void) | null = null;
  private readonly blocked = new Promise<void>((resolve) => {
    this.blockedResolve = resolve;
  });
  private writes = 0;

  override _write(
    _chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.writes += 1;
    if (this.writes === 1) {
      this.blockedCallback = callback;
      this.blockedResolve?.();
      this.blockedResolve = null;
      return;
    }
    callback();
  }

  untilBlocked(): Promise<void> {
    return this.blocked;
  }

  release(): void {
    const callback = this.blockedCallback;
    this.blockedCallback = null;
    callback?.();
  }
}

// GRIDA-SEC-004 / GRIDA-SEC-006 / GRIDA-GG: provider — no signed upload replay.
it("refuses even same-origin signed Tripo upload redirects without replaying bytes", async () => {
  const fetch = vi.fn<() => Promise<Response>>(async () =>
    Response.redirect(
      "https://tripo-data.s3.us-west-2.amazonaws.com/another-object",
      307
    )
  );
  const harness = createHarness({ fetch });
  await harness.start();
  await harness.sidecar.write({
    v: 1,
    type: "request.start",
    requestId: "req_tripo_signed_put",
    grantId: "provider:tripo-upload",
    method: "PUT",
    url: "https://tripo-data.s3.us-west-2.amazonaws.com/mesh.glb?signature=synthetic",
    headers: [["content-type", "application/octet-stream"]],
    hasBody: true,
  });
  await harness.sidecar.write({
    v: 1,
    type: "request.chunk",
    requestId: "req_tripo_signed_put",
    sequence: 0,
    data: Buffer.from("mesh-bytes").toString("base64"),
  });
  await harness.sidecar.write({
    v: 1,
    type: "request.end",
    requestId: "req_tripo_signed_put",
    sequence: 1,
  });
  expect((await harness.untilFrame("response.error")).code).toBe("denied");
  expect(fetch).toHaveBeenCalledTimes(1);
  harness.host.close();
});

it("never replays a paid OpenAI image POST after a same-route redirect", async () => {
  const { OPENAI_IMAGE_URL, OPENAI_IMAGE_GRANT_ID } = ProviderNetworkPolicy;
  const fetch = vi.fn<() => Promise<Response>>(async () =>
    Response.redirect(OPENAI_IMAGE_URL, 307)
  );
  const harness = createHarness({ fetch });
  try {
    await harness.start();
    const requestId = "req_openai_image";
    await harness.sidecar.write({
      v: 1,
      type: "request.start",
      requestId,
      grantId: OPENAI_IMAGE_GRANT_ID,
      method: "POST",
      url: OPENAI_IMAGE_URL,
      headers: [
        ["content-type", "application/json"],
        ["authorization", "Bearer project-fixture"],
      ],
      hasBody: true,
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.chunk",
      requestId,
      sequence: 0,
      data: Buffer.from("{}").toString("base64"),
    });
    await harness.sidecar.write({
      v: 1,
      type: "request.end",
      requestId,
      sequence: 1,
    });
    expect((await harness.untilFrame("response.error")).code).toBe("denied");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    harness.host.close();
  }
});
