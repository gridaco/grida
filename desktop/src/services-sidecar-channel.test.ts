import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { ServicesSidecarChannel } from "./services-sidecar-channel";

const frames: readonly ServicesSidecarChannel.Frame[] = [
  {
    v: 1,
    type: "bootstrap",
    password: "spawn-secret",
    daemonPort: 43123,
    revision: 0,
    retainedImages: true,
    grants: [
      {
        id: "openrouter",
        lane: "provider",
        origins: ["https://openrouter.ai", "https://*.openrouter.ai"],
      },
      {
        id: "download:provider-assets",
        lane: "download",
        origins: ["https://fal.media", "https://*.fal.media"],
      },
    ],
  },
  {
    v: 1,
    type: "image.generate",
    requestId: "image_1",
    image: {
      operationId: "ca22db2f6b6f4167a1c4465893de271a",
      modelId: "openai/gpt-image-2.5-sunburst",
      bindingId: "openai/gpt-image-2.5-sunburst",
      provider: "openrouter",
      credential: { nonce: "a".repeat(32), proof: "b".repeat(64) },
      prompt: "A blue compass",
    },
  },
  { v: 1, type: "grant.applied", revision: 1 },
  { v: 1, type: "ready", port: 43210 },
  {
    v: 1,
    type: "grant.update",
    revision: 1,
    grants: [
      {
        id: "custom",
        lane: "provider",
        origins: ["http://127.0.0.1:11434"],
      },
    ],
  },
  {
    v: 1,
    type: "request.start",
    requestId: "req_1",
    grantId: "openrouter",
    method: "POST",
    url: "https://openrouter.ai/api/v1/chat/completions",
    headers: [
      ["authorization", "Bearer secret"],
      ["x-repeated", "one"],
      ["x-repeated", "two"],
    ],
    hasBody: true,
  },
  {
    v: 1,
    type: "request.chunk",
    requestId: "req_1",
    sequence: 0,
    data: Buffer.from("request").toString("base64"),
  },
  { v: 1, type: "request.end", requestId: "req_1", sequence: 1 },
  { v: 1, type: "request.abort", requestId: "req_2", reason: "cancelled" },
  {
    v: 1,
    type: "response.start",
    requestId: "req_1",
    status: 200,
    statusText: "OK",
    headers: [
      ["content-type", "text/event-stream"],
      ["set-cookie", "a=1"],
      ["set-cookie", "b=2"],
    ],
    hasBody: true,
  },
  {
    v: 1,
    type: "response.chunk",
    requestId: "req_1",
    sequence: 0,
    data: Buffer.from("response").toString("base64"),
  },
  { v: 1, type: "response.end", requestId: "req_1", sequence: 1 },
  {
    v: 1,
    type: "response.error",
    requestId: "req_3",
    code: "network",
    message: "request failed",
  },
  { v: 1, type: "response.credit", requestId: "req_1", bytes: 65_536 },
  { v: 1, type: "shutdown" },
];

describe("ServicesSidecarChannel.parse", () => {
  it("refuses retained image requests carrying credentials or an ambiguous funding selection", () => {
    const frame = frames.find((frame) => frame.type === "image.generate")!;
    expect(() =>
      ServicesSidecarChannel.parse({
        ...frame,
        image: { ...frame.image, token: "synthetic" },
      })
    ).toThrow("unknown frame field");
    expect(() =>
      ServicesSidecarChannel.parse({
        ...frame,
        image: { ...frame.image, provider: "gg" },
      })
    ).toThrow("invalid retained image provider");
  });

  it("admits Vercel only as a witnessed retained chat request and requires its credential proof", () => {
    const template = frames.find((frame) => frame.type === "image.generate")!;
    const chat = {
      operationId: template.image.operationId,
      modelId: "openai/gpt-image-2.6-sunburst",
      bindingId: "openai/gpt-image-2.6-sunburst",
      provider: "vercel",
      chat: true,
      prompt: "A blue compass",
      background: "auto",
      credential: { nonce: "a".repeat(32), proof: "b".repeat(64) },
    };
    expect(ServicesSidecarChannel.parse({ ...template, image: chat })).toEqual({
      ...template,
      image: chat,
    });
    const { chat: _chat, ...panel } = chat;
    expect(() =>
      ServicesSidecarChannel.parse({ ...template, image: panel })
    ).toThrow("invalid retained image provider");
    const { credential: _credential, ...unwitnessed } = chat;
    expect(() =>
      ServicesSidecarChannel.parse({ ...template, image: unwitnessed })
    ).toThrow("missing frame field: credential");
    expect(() =>
      ServicesSidecarChannel.parse({
        ...template,
        image: { ...chat, chat: false },
      })
    ).toThrow("invalid retained image provider");
  });

  it("accepts the complete v1 frame vocabulary and preserves header pairs", () => {
    for (const frame of frames) {
      expect(ServicesSidecarChannel.parse(frame)).toEqual(frame);
    }
    const requestFrame = frames.find((frame) => frame.type === "request.start");
    expect(requestFrame).toBeDefined();
    const request = ServicesSidecarChannel.parse(requestFrame!);
    expect(request).toMatchObject({
      type: "request.start",
      headers: [
        ["authorization", "Bearer secret"],
        ["x-repeated", "one"],
        ["x-repeated", "two"],
      ],
    });
  });

  it("rejects unknown versions, types, fields, and invalid frame fields", () => {
    expect(() =>
      ServicesSidecarChannel.parse({ v: 2, type: "shutdown" })
    ).toThrow(/unsupported protocol version/);
    expect(() =>
      ServicesSidecarChannel.parse({ v: 1, type: "future" })
    ).toThrow(/unknown frame type/);
    expect(() =>
      ServicesSidecarChannel.parse({ v: 1, type: "shutdown", surprise: true })
    ).toThrow(/unknown frame field/);
    expect(() =>
      ServicesSidecarChannel.parse({
        v: 1,
        type: "response.credit",
        requestId: "req",
        bytes: 0,
      })
    ).toThrow(/bytes must be an integer/);
    expect(() =>
      ServicesSidecarChannel.parse({
        v: 1,
        type: "request.start",
        requestId: "req",
        grantId: "provider",
        method: "POST\r\nX-Bad: yes",
        url: "https://example.com",
        headers: [],
        hasBody: false,
      })
    ).toThrow(/method must be an HTTP token/);
  });

  it("keeps provider and download grants on canonical, bounded origins", () => {
    const bootstrap = (grants: unknown[]): Record<string, unknown> => ({
      v: 1,
      type: "bootstrap",
      password: "secret",
      daemonPort: 43123,
      revision: 0,
      grants,
    });

    expect(() =>
      ServicesSidecarChannel.parse(
        bootstrap([
          {
            id: "provider",
            lane: "provider",
            origins: ["https://example.com/path"],
          },
        ])
      )
    ).toThrow(/canonical HTTP/);
    expect(() =>
      ServicesSidecarChannel.parse(
        bootstrap([
          {
            id: "provider",
            lane: "provider",
            origins: ["https://*evil.example.com"],
          },
        ])
      )
    ).toThrow(/strict DNS-suffix pattern/);
    expect(() =>
      ServicesSidecarChannel.parse(
        bootstrap([
          {
            id: "downloads",
            lane: "download",
            origins: ["http://assets.example.com"],
          },
        ])
      )
    ).toThrow(/network grant origin/);
    expect(() =>
      ServicesSidecarChannel.parse(
        bootstrap([
          {
            id: "downloads",
            lane: "download",
            origins: ["https://*"],
          },
        ])
      )
    ).toThrow(/strict DNS-suffix pattern/);
  });

  it("rejects header injection and overlarge binary chunks", () => {
    const request = {
      ...frames.find((frame) => frame.type === "request.start")!,
    } as ServicesSidecarChannel.RequestStartFrame;
    expect(() =>
      ServicesSidecarChannel.parse({
        ...request,
        headers: [["x-test", "ok\r\nx-injected: yes"]],
      })
    ).toThrow(/invalid header pair/);

    const data = Buffer.alloc(
      ServicesSidecarChannel.MAX_BINARY_CHUNK_BYTES + 1
    ).toString("base64");
    expect(() =>
      ServicesSidecarChannel.parse({
        v: 1,
        type: "request.chunk",
        requestId: "req",
        sequence: 0,
        data,
      })
    ).toThrow(/bounded base64 chunk/);
  });

  it("carries no host command lane", () => {
    for (const type of ["command.request", "command.output", "command.end"])
      expect(() =>
        ServicesSidecarChannel.parse({ v: 1, type, requestId: "cmd" })
      ).toThrow(`unknown frame type: ${type}`);
  });
});

describe("ServicesSidecarChannel.Decoder", () => {
  it("decodes one-byte fragmentation and multiple coalesced frames", () => {
    const packet = Buffer.concat(frames.map(ServicesSidecarChannel.encode));
    const fragmented = new ServicesSidecarChannel.Decoder();
    const decoded: ServicesSidecarChannel.Frame[] = [];
    for (let index = 0; index < packet.length; index += 1) {
      decoded.push(...fragmented.push(packet.subarray(index, index + 1)));
    }
    expect(decoded).toEqual(frames);

    const coalesced = new ServicesSidecarChannel.Decoder();
    expect(coalesced.push(packet)).toEqual(frames);
  });

  it("decodes the largest legal binary chunk one byte at a time", () => {
    const frame: ServicesSidecarChannel.ResponseChunkFrame = {
      v: 1,
      type: "response.chunk",
      requestId: "req_fragmented",
      sequence: 0,
      data: Buffer.alloc(
        ServicesSidecarChannel.MAX_BINARY_CHUNK_BYTES,
        0xa5
      ).toString("base64"),
    };
    const encoded = ServicesSidecarChannel.encode(frame);
    const decoder = new ServicesSidecarChannel.Decoder();
    const decoded: ServicesSidecarChannel.Frame[] = [];

    for (let index = 0; index < encoded.length; index += 1) {
      decoded.push(...decoder.push(encoded.subarray(index, index + 1)));
    }

    expect(decoded).toEqual([frame]);
  });

  it("accepts a frame whose payload is exactly the 256 KiB limit", () => {
    const headers: ServicesSidecarChannel.Header[] = Array.from(
      { length: 16 },
      (_, index) => [`x-padding-${index}`, "x".repeat(16 * 1024)]
    );
    const candidate: ServicesSidecarChannel.RequestStartFrame = {
      v: 1,
      type: "request.start",
      requestId: "req_exact_limit",
      grantId: "provider",
      method: "POST",
      url: "https://example.com",
      headers,
      hasBody: false,
    };
    const excess =
      Buffer.byteLength(JSON.stringify(candidate), "utf8") -
      ServicesSidecarChannel.MAX_FRAME_BYTES;
    expect(excess).toBeGreaterThan(0);
    const [lastName, lastValue] = headers.at(-1)!;
    headers[headers.length - 1] = [
      lastName,
      lastValue.slice(0, lastValue.length - excess),
    ];

    const encoded = ServicesSidecarChannel.encode(candidate);
    expect(encoded.readUInt32BE(0)).toBe(
      ServicesSidecarChannel.MAX_FRAME_BYTES
    );
    expect(new ServicesSidecarChannel.Decoder().push(encoded)).toEqual([
      candidate,
    ]);
  });

  it("uses an unsigned 4-byte big-endian payload length", () => {
    const packet = ServicesSidecarChannel.encode({ v: 1, type: "shutdown" });
    expect(packet.readUInt32BE(0)).toBe(packet.length - 4);
    expect(JSON.parse(packet.subarray(4).toString("utf8"))).toEqual({
      v: 1,
      type: "shutdown",
    });
  });

  it("rejects zero-length, oversized, malformed JSON, and invalid UTF-8", () => {
    const zero = Buffer.alloc(4);
    expect(() => new ServicesSidecarChannel.Decoder().push(zero)).toThrow(
      /zero-length frame/
    );

    const oversized = Buffer.alloc(4);
    oversized.writeUInt32BE(ServicesSidecarChannel.MAX_FRAME_BYTES + 1);
    expect(() => new ServicesSidecarChannel.Decoder().push(oversized)).toThrow(
      /exceeds/
    );

    const malformed = packet(Buffer.from("{nope", "utf8"));
    expect(() => new ServicesSidecarChannel.Decoder().push(malformed)).toThrow(
      /valid UTF-8 JSON/
    );

    const invalidUtf8 = packet(Buffer.from([0xc3, 0x28]));
    expect(() =>
      new ServicesSidecarChannel.Decoder().push(invalidUtf8)
    ).toThrow(/valid UTF-8 JSON/);
  });

  it("fails closed after the first protocol error", () => {
    const decoder = new ServicesSidecarChannel.Decoder();
    expect(() => decoder.push(Buffer.alloc(4))).toThrow(/zero-length/);
    expect(() =>
      decoder.push(ServicesSidecarChannel.encode({ v: 1, type: "shutdown" }))
    ).toThrow(/unusable after a protocol error/);
  });
});

describe("ServicesSidecarChannel.Writer", () => {
  it("serializes writes and waits for callback plus drain backpressure", async () => {
    const started: Buffer[] = [];
    const callbacks: Array<(error?: Error | null) => void> = [];
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        started.push(Buffer.from(chunk));
        callbacks.push(callback);
      },
    });
    const writer = new ServicesSidecarChannel.Writer(output);

    const first = writer.write({ v: 1, type: "ready", port: 1234 });
    const second = writer.write({ v: 1, type: "shutdown" });
    await until(() => started.length === 1);
    expect(started).toHaveLength(1);

    callbacks.shift()?.();
    await first;
    await until(() => started.length === 2);
    expect(started).toHaveLength(2);

    callbacks.shift()?.();
    await second;
    const decoder = new ServicesSidecarChannel.Decoder();
    expect(decoder.push(Buffer.concat(started))).toEqual([
      { v: 1, type: "ready", port: 1234 },
      { v: 1, type: "shutdown" },
    ]);
  });

  it("rejects on the stream callback error without an unhandled stream error", async () => {
    let writes = 0;
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        writes += 1;
        callback(writes === 1 ? new Error("pipe failed") : undefined);
      },
    });
    // A real Writable becomes permanently errored after a callback error. Use
    // two calls only to prove the first promise observes the callback failure;
    // channel owners should tear down the failed pipe.
    const writer = new ServicesSidecarChannel.Writer(output);
    await expect(
      writer.write({ v: 1, type: "ready", port: 1234 })
    ).rejects.toThrow(/pipe failed/);
  });
});

function packet(payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("condition was not reached");
}
