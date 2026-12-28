/** Browser-native waveform extraction for complete audio sources. */
export namespace AudioWaveform {
  export const DEFAULT_BAR_COUNT = 112;
  export const PREVIEW_BYTES = 2 * 1024 * 1024;
  export const PREVIEW_SECONDS = 60;
  export type Loader = (url: string) => Promise<number[]>;

  export async function previewPeaks(
    encoded: ArrayBuffer,
    signal?: AbortSignal
  ) {
    if (!encoded.byteLength || encoded.byteLength > PREVIEW_BYTES)
      throw new RangeError("Invalid audio preview size.");
    return extract(encoded, 72, 8_000, signal);
  }

  function sourceKind(source: string | Blob) {
    if (typeof source !== "string")
      return source.size > 0 && source.size <= PREVIEW_BYTES
        ? "browser"
        : undefined;
    const url = URL.parse(source, globalThis.location?.href);
    if (!url) return;
    if (url.protocol === "data:")
      return source.length <= PREVIEW_BYTES * 2 ? "browser" : undefined;
    if (url.protocol === "blob:") return "browser";
    if (url.protocol === "http:" || url.protocol === "https:")
      return url.origin === globalThis.location?.origin ? "browser" : undefined;
    return "managed";
  }

  // Keep the PCM footprint of visible chat cards bounded independently
  // of transcript length. Full-size players still use the original rate.
  let previews = Promise.resolve();

  export function preview(
    element: HTMLElement,
    source: string | Blob,
    duration: number,
    ready: (peaks: number[]) => void,
    loadWaveform?: Loader
  ) {
    const kind = sourceKind(source);
    if (
      !(duration > 0 && duration <= PREVIEW_SECONDS) ||
      !kind ||
      (kind === "managed" && !loadWaveform) ||
      typeof IntersectionObserver === "undefined" ||
      (kind === "browser" && typeof OfflineAudioContext === "undefined")
    )
      return;

    const controller = new AbortController();
    const { signal } = controller;
    let queued = false;
    let visible = false;
    const observer = new IntersectionObserver((entries) => {
      visible = !!entries.at(-1)?.isIntersecting;
      if (!visible || queued || signal.aborted) return;
      queued = true;
      previews = previews
        .then(async () => {
          if (signal.aborted) return;
          if (typeof requestIdleCallback === "function")
            await new Promise<void>((resolve) =>
              requestIdleCallback(() => resolve(), { timeout: 1000 })
            );
          if (!visible || signal.aborted) {
            queued = false;
            return;
          }
          observer.disconnect();
          const bars =
            kind === "managed" && typeof source === "string" && loadWaveform
              ? await loadWaveform(source)
              : await previewPeaks(
                  await readSource(source, signal, PREVIEW_BYTES),
                  signal
                );
          if (!signal.aborted && bars.length) ready(bars);
        })
        .catch(() => {
          // A preview is optional. Leave the standard seek slider available.
        });
    });
    observer.observe(element);
    return () => {
      controller.abort();
      observer.disconnect();
    };
  }

  export async function decode(
    source: string | Blob,
    barCount = DEFAULT_BAR_COUNT,
    signal?: AbortSignal
  ): Promise<number[]> {
    const encoded = await readSource(source, signal);
    return extract(encoded, barCount, 44_100, signal);
  }

  async function extract(
    encoded: ArrayBuffer,
    barCount: number,
    sampleRate: number,
    signal?: AbortSignal
  ) {
    if (signal?.aborted) throw abortError();

    const context = new OfflineAudioContext(1, 1, sampleRate);
    const decoded = await context.decodeAudioData(encoded);
    if (signal?.aborted) throw abortError();

    const channels = Array.from(
      { length: decoded.numberOfChannels },
      (_, channel) => decoded.getChannelData(channel)
    );
    return peaks(channels, barCount);
  }

  export function peaks(
    channels: readonly Float32Array[],
    barCount = DEFAULT_BAR_COUNT
  ): number[] {
    if (!Number.isInteger(barCount) || barCount <= 0) {
      throw new RangeError("Waveform bar count must be a positive integer.");
    }

    const sampleCount = channels.reduce(
      (largest, channel) => Math.max(largest, channel.length),
      0
    );
    if (sampleCount === 0) return Array<number>(barCount).fill(0);

    const values = Array.from({ length: barCount }, (_, bar) => {
      const start = Math.floor((bar * sampleCount) / barCount);
      const end = Math.max(
        start + 1,
        Math.floor(((bar + 1) * sampleCount) / barCount)
      );
      let peak = 0;
      for (const channel of channels) {
        const channelEnd = Math.min(end, channel.length);
        for (let sample = start; sample < channelEnd; sample++) {
          peak = Math.max(peak, Math.abs(channel[sample] ?? 0));
        }
      }
      return peak;
    });

    const loudest = Math.max(...values);
    return loudest > 0 ? values.map((value) => value / loudest) : values;
  }
}

async function readSource(
  source: string | Blob,
  signal?: AbortSignal,
  limit?: number
): Promise<ArrayBuffer> {
  if (typeof source !== "string") return await source.arrayBuffer();

  const response = await fetch(source, {
    signal,
    ...(limit !== undefined && { redirect: "error" }),
  });
  if (!response.ok) {
    throw new Error(`Could not load audio source (${response.status}).`);
  }
  if (limit !== undefined) {
    const bytes = Number(response.headers.get("content-length"));
    if (
      !(bytes > 0 && bytes <= limit) ||
      response.headers.has("content-encoding")
    ) {
      await response.body?.cancel();
      throw new Error("No bounded audio preview available.");
    }
  }
  return await response.arrayBuffer();
}

function abortError(): DOMException {
  return new DOMException("Waveform decoding was cancelled.", "AbortError");
}
