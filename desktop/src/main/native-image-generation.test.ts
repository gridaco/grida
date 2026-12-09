import { expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ChatImageOutput,
  RetainedImageOperation,
} from "@grida/ai-host/media-transport";
import { NativeChatOutputs } from "./native-chat-outputs";
import {
  NativeImageGeneration,
  type ImageReferenceReview,
} from "./native-image-generation";

const endpoint = "https://ai-gateway.vercel.sh/v1";
const model = "openai/gpt-image-2.5-flare";
const chatModel = "openai/gpt-image-2.6-sunburst";
const id = "7ccb8e68-a201-40d9-a793-44de9e6c6fc6";
const credential = { nonce: id.replaceAll("-", ""), proof: "a".repeat(64) };
const call = { sessionId: "chat", callId: id, prompt: "An image", credential };
const chatCall = {
  sessionId: call.sessionId,
  callId: call.callId,
  prompt: call.prompt,
  chatOutput: true,
};
const chatFunding = {
  sessionId: call.sessionId,
  fundingId: "fixture-funding",
  prove: async () => credential,
};
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
const item = {
  id,
  file_name: "image-1.png",
  media_type: "image/png",
  byte_size: 123,
  created_at: 1,
};

it.skipIf(process.platform === "win32")(
  "returns one verified chat output and recovers the committed path without another provider call",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-chat-output-")
    );
    const chatOutputs = new NativeChatOutputs(path.join(root, "outputs"));
    const bytes = Buffer.from(png, "base64");
    const request = vi.fn<(init: RequestInit) => Promise<Response>>(
      async (init) => fromChatOutput(init, bytes)
    );
    try {
      const owner = NativeImageGeneration.forByok(
        "vercel",
        undefined,
        request,
        undefined,
        chatFunding
      )!;
      const result = await owner.generate(1, chatCall, {
        chatOutputs,
        placement: true,
      });
      expect(result.kind).toBe("retained");
      if (result.kind !== "retained" || !result.path || !result.sha256)
        throw new Error("missing chat image path");
      expect(path.dirname(result.path)).toBe(
        chatOutputs.directory(call.sessionId)
      );
      expect(path.basename(result.path)).toBe(`${result.id}.png`);
      expect(await fs.readFile(result.path)).toEqual(bytes);
      expect(
        await chatOutputs.read(call.sessionId, {
          ...result,
          sha256: result.sha256,
        })
      ).toMatchObject({ bytes, path: result.path });
      await expect(
        chatOutputs.read("another-chat", { ...result, sha256: result.sha256 })
      ).rejects.toThrow("native_chat_generated_image_unavailable");
      expect(new Headers(request.mock.calls[0][0].headers).get("accept")).toBe(
        ChatImageOutput.accept
      );
      expect(
        JSON.parse(String(request.mock.calls[0][0].body))
      ).not.toHaveProperty("receipt_sha256");

      // Sparse files leave less room than one maximum-size provider result.
      const filler =
        NativeChatOutputs.maxTotalBytes / NativeChatOutputs.maxBytes - 1;
      for (let i = 0; i < filler; i++) {
        const name = `95047f00-0115-472a-a5da-${String(i).padStart(12, "0")}.png`;
        const file = await fs.open(
          path.join(path.dirname(result.path), name),
          "wx",
          0o600
        );
        try {
          await file.truncate(NativeChatOutputs.maxBytes);
        } finally {
          await file.close();
        }
      }

      const reopened = NativeImageGeneration.forByok(
        "vercel",
        undefined,
        request,
        undefined,
        chatFunding
      )!;
      expect(await reopened.generate(1, chatCall, { chatOutputs })).toEqual(
        result
      );
      expect(
        await reopened.generate(
          2,
          { ...chatCall, callId: "at-capacity" },
          { chatOutputs }
        )
      ).toEqual({ kind: "unavailable" });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === "win32")(
  "does not publish paid bytes into a session directory replaced after dispatch",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-chat-output-")
    );
    const chatOutputs = new NativeChatOutputs(path.join(root, "outputs"));
    const request = vi.fn<(init: RequestInit) => Promise<Response>>(
      async (init) => {
        await fs.rename(
          chatOutputs.directory(call.sessionId),
          path.join(root, "retired")
        );
        await chatOutputs.prepare(call.sessionId);
        return fromChatOutput(init, Buffer.from(png, "base64"));
      }
    );
    try {
      const owner = NativeImageGeneration.forByok(
        "vercel",
        undefined,
        request,
        undefined,
        chatFunding
      )!;
      expect(await owner.generate(1, chatCall, { chatOutputs })).toEqual({
        kind: "generated_unretained",
      });
      expect(await fs.readdir(chatOutputs.directory(call.sessionId))).toEqual(
        []
      );
      expect(await fs.readdir(path.join(root, "retired"))).toEqual([]);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

function fromChatOutput(init: RequestInit, bytes: Uint8Array): Response {
  return new Response(Uint8Array.from(bytes), {
    headers: {
      "content-type": "image/png",
      "content-length": String(bytes.byteLength),
      [ChatImageOutput.modelHeader]: chatModel,
      [ChatImageOutput.providerHeader]: "vercel",
      [RetainedImageOperation.header]: new Headers(init.headers).get(
        RetainedImageOperation.header
      )!,
    },
  });
}

it("keeps the released v1 Vercel binding and returns only a validated receipt", async () => {
  const request = vi.fn<(init: RequestInit) => Promise<Response>>(async () =>
    Response.json({
      model_id: model,
      provider_id: "vercel",
      stored_media: item,
    })
  );
  const owner = NativeImageGeneration.forByok("vercel", endpoint, request)!;
  expect(owner.binding).toBe(
    "5c6ed0663990d4b77db33cd07efe303c370cb83db0ed66fb7369b6a9d6bbd7f2"
  );
  expect(await owner.generate(1, { ...call, chatOutput: true })).toEqual({
    kind: "unavailable",
  });
  expect(await owner.generate(1, { ...call, provider: "gg" })).toEqual({
    kind: "unavailable",
  });
  expect(
    await owner.generate(1, { ...call, prompt: "é".repeat(4097) })
  ).toEqual({ kind: "unavailable" });
  expect(request).not.toHaveBeenCalled();
  expect(
    await owner.generate(1, { ...call, background: "transparent" })
  ).toEqual({
    kind: "retained",
    id,
    mediaType: "image/png",
    bytes: 123,
  });
  const [init] = request.mock.calls[0];
  expect(new Headers(init.headers).get("accept")).toBe(
    "application/vnd.grida.retained-image+json"
  );
  expect(JSON.parse(String(init.body))).toEqual({
    model_id: model,
    binding_id: model,
    provider: "vercel",
    prompt: call.prompt,
    n: 1,
    credential,
    background: "transparent",
  });
  expect(await owner.generate(2, call)).toEqual({ kind: "uncertain" });
  expect(request).toHaveBeenCalledOnce();
});

it("distinguishes generation without persistence from a missing or mismatched reply", async () => {
  const request = vi.fn<(init: RequestInit) => Promise<Response>>();
  request
    .mockResolvedValueOnce(
      Response.json({
        model_id: model,
        provider_id: "vercel",
        stored_media: null,
      })
    )
    .mockResolvedValueOnce(
      Response.json({ model_id: model, provider_id: "gg", stored_media: item })
    )
    .mockResolvedValueOnce(new Response("x".repeat(16 * 1024 + 1)));
  const owner = NativeImageGeneration.forByok("vercel", endpoint, request)!;
  expect(await owner.generate(1, call)).toEqual({
    kind: "generated_unretained",
  });
  expect(
    await owner.generate(2, { ...call, callId: "wrong-provider" })
  ).toEqual({ kind: "uncertain" });
  expect(await owner.generate(3, { ...call, callId: "too-large" })).toEqual({
    kind: "uncertain",
  });
  expect(request).toHaveBeenCalledTimes(3);
});

it("passes one canonical reference only on a captured reference-capable route", async () => {
  const request = vi.fn<(init: RequestInit) => Promise<Response>>(async () =>
    Response.json({
      model_id: model,
      provider_id: "openrouter",
      stored_media: item,
    })
  );
  const openrouter = NativeImageGeneration.forByok(
    "openrouter",
    "https://openrouter.ai/api/v1",
    request
  )!;
  const vercel = NativeImageGeneration.forByok("vercel", endpoint, request)!;
  expect(openrouter.supportsReference).toBe(true);
  expect(vercel.supportsReference).toBe(false);
  expect(await openrouter.generate(1, { ...call, referencePng: png })).toEqual({
    kind: "unavailable",
  });
  expect(
    await vercel.generate(
      1,
      { ...call, referencePng: png },
      { libraryReference: true }
    )
  ).toEqual({
    kind: "unavailable",
  });
  for (const referencePng of [
    `${png}\n`,
    `data:image/png;base64,${png}`,
    Buffer.alloc(256 * 1024 + 1).toString("base64"),
  ]) {
    expect(
      await openrouter.generate(
        1,
        { ...call, referencePng },
        { libraryReference: true }
      )
    ).toEqual({
      kind: "unavailable",
    });
  }
  expect(request).not.toHaveBeenCalled();
  expect(
    await openrouter.generate(
      1,
      { ...call, referencePng: png },
      { libraryReference: true }
    )
  ).toMatchObject({ kind: "retained", id });
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.parse(String(request.mock.calls[0][0].body))).toEqual({
    model_id: model,
    binding_id: model,
    provider: "openrouter",
    prompt: call.prompt,
    n: 1,
    credential,
    reference_png: png,
  });
});

it.each(["attachment", "workspace"] as const)(
  "sends the %s PNG only after an approved transfer review",
  async (kind) => {
    const request = vi.fn<(init: RequestInit) => Promise<Response>>(async () =>
      Response.json({
        model_id: model,
        provider_id: "openrouter",
        stored_media: item,
      })
    );
    const owner = NativeImageGeneration.forByok(
      "openrouter",
      "https://openrouter.ai/api/v1",
      request
    )!;
    const gate = new AbortController();
    const close = vi.fn<() => void>();
    const review = vi.fn<ImageReferenceReview>();
    review.mockResolvedValueOnce({ kind: "declined" }).mockResolvedValue({
      kind: "approved",
      signal: gate.signal,
      check: () => gate.signal.throwIfAborted(),
      close,
    });
    const referencePath = "assets/source.png";
    const reference = {
      ...call,
      referencePng: png,
      referenceOrigin: kind,
      ...(kind === "workspace" && { referencePath }),
    };
    const authority =
      kind === "workspace"
        ? { reviewWorkspace: review }
        : { reviewAttachment: review };
    expect(
      await owner.generate(1, reference, { libraryReference: true })
    ).toEqual({
      kind: "unavailable",
    });
    for (const unsafePath of [
      "../source.png",
      "/source.png",
      "a\\source.png",
      "a/\u202E.png",
    ]) {
      expect(
        await owner.generate(
          1,
          { ...reference, referencePath: unsafePath },
          authority
        )
      ).toEqual({
        kind: "unavailable",
      });
    }
    expect(review).not.toHaveBeenCalled();
    expect(await owner.generate(1, reference, authority)).toEqual({
      kind: "reference_declined",
    });
    expect(request).not.toHaveBeenCalled();
    expect(
      await owner.generate(2, { ...reference, callId: "approved" }, authority)
    ).toMatchObject({ kind: "retained", id });
    expect(review).toHaveBeenCalledWith({
      model,
      provider: "openrouter",
      signal: expect.any(AbortSignal),
      source: kind === "workspace" ? { kind, path: referencePath } : { kind },
    });
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(String(request.mock.calls[0][0].body));
    expect(body.reference_png).toBe(png);
    expect(body).not.toHaveProperty("referenceOrigin");
    expect(body).not.toHaveProperty("referencePath");
    expect(close).toHaveBeenCalledOnce();

    gate.abort();
    expect(
      await owner.generate(3, { ...reference, callId: "revoked" }, authority)
    ).toEqual({ kind: "unavailable" });
    expect(request).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(2);
  }
);

it("only cancels the current exact request and aborts it on owner close", async () => {
  const request = vi.fn<(init: RequestInit) => Promise<Response>>(
    ({ signal }) =>
      new Promise<Response>((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), {
          once: true,
        });
      })
  );
  const owner = NativeImageGeneration.forByok("vercel", endpoint, request)!;
  const first = owner.generate(1, call);
  const firstSignal = request.mock.calls[0][0].signal;
  owner.cancel("1");
  expect(firstSignal?.aborted).toBe(false);
  expect(await owner.generate(2, { ...call, callId: "concurrent" })).toEqual({
    kind: "unavailable",
  });
  owner.cancel(1);
  expect(await first).toEqual({ kind: "uncertain" });
  const next = owner.generate(2, { ...call, callId: "next" });
  owner.close();
  expect(await next).toEqual({ kind: "uncertain" });
  expect(await owner.generate(3, { ...call, callId: "closed" })).toEqual({
    kind: "unavailable",
  });
  expect(request).toHaveBeenCalledTimes(2);
});
