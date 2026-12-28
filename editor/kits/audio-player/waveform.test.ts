import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioWaveform } from "./waveform";

describe("AudioWaveform.peaks", () => {
  it("reduces all channels into normalized peak buckets", () => {
    const left = new Float32Array([0.1, -0.2, 0.3, -0.4]);
    const right = new Float32Array([0.8, 0.1, -0.6, 0.2]);

    const peaks = AudioWaveform.peaks([left, right], 2);
    expect(peaks[0]).toBe(1);
    expect(peaks[1]).toBeCloseTo(0.75);
  });

  it("preserves silence", () => {
    expect(AudioWaveform.peaks([new Float32Array(8)], 4)).toEqual([0, 0, 0, 0]);
  });

  it("supports an empty decoded buffer", () => {
    expect(AudioWaveform.peaks([], 3)).toEqual([0, 0, 0]);
  });

  it("rejects invalid bar counts", () => {
    expect(() => AudioWaveform.peaks([], 0)).toThrowError(RangeError);
    expect(() => AudioWaveform.peaks([], 1.5)).toThrowError(RangeError);
  });
});

describe("AudioWaveform.preview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup() {
    vi.stubGlobal("location", new URL("https://example.test/"));
    const observers: ((visible: boolean) => void)[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
          observers.push((isIntersecting) => notify([{ isIntersecting }]));
        }
        observe() {}
        disconnect() {}
      }
    );
    const decode = vi.fn<
      () => Promise<Pick<AudioBuffer, "numberOfChannels" | "getChannelData">>
    >(async () => ({
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0, 1]),
    }));
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = decode;
      }
    );
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response("clip", {
          headers: { "content-length": "4" },
        })
    );
    vi.stubGlobal("fetch", fetch);
    const ready = vi.fn<(peaks: number[]) => void>();
    const card = {} as HTMLElement;
    return { card, fetch, decode, observers, ready };
  }

  it("only decodes visible cards and drops stale work during navigation", async () => {
    const { card, fetch, decode, observers, ready } = setup();
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    const close = AudioWaveform.preview(card, "/first", 2, ready);
    AudioWaveform.preview(card, "/next", 2, ready);
    expect(fetch).not.toHaveBeenCalled();
    observers.forEach((visible) => visible(true));
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(1);
    close?.();
    pending.resolve(
      new Response("clip", { headers: { "content-length": "4" } })
    );
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(decode).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    expect(ready.mock.calls[0][0].at(-1)).toBe(1);
  });

  it("leaves long, oversized and unbounded clips on the ordinary seek bar", async () => {
    const { card, fetch, decode, observers, ready } = setup();
    AudioWaveform.preview(card, "/long", 3600, ready);
    AudioWaveform.preview(
      card,
      new Blob([new Uint8Array(3 * 1024 * 1024)]),
      8,
      ready
    );
    expect(observers).toHaveLength(0);
    for (const bytes of [undefined, "4194304"]) {
      fetch.mockResolvedValueOnce(
        new Response("file", {
          headers: bytes ? { "content-length": bytes } : undefined,
        })
      );
      AudioWaveform.preview(card, "/large", 2, ready);
      observers.at(-1)!(true);
    }
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(decode).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });

  it("uses host-provided peaks without fetching or decoding managed URLs", async () => {
    const { card, fetch, decode, observers, ready } = setup();
    const url = "app://files/clip";
    AudioWaveform.preview(card, url, 3, ready);
    AudioWaveform.preview(card, "https://outside.test/clip", 3, ready);
    expect(observers).toHaveLength(0);
    const load = vi.fn<AudioWaveform.Loader>(async () => [0.2, 1]);
    AudioWaveform.preview(card, url, 3, ready, load);
    observers[0](true);
    await setImmediate();
    expect(load).toHaveBeenCalledWith(url);
    expect(ready).toHaveBeenCalledWith([0.2, 1]);
    expect(fetch).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it("rejects invalid byte lengths before creating an audio decoder", async () => {
    for (const length of [0, AudioWaveform.PREVIEW_BYTES + 1]) {
      await expect(
        AudioWaveform.previewPeaks(new ArrayBuffer(length))
      ).rejects.toThrow(RangeError);
    }
  });
});
