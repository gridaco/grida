import type { ImageClient } from "@grida/ai";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type { HostedCapability, HostedRouteEntry } from "@grida/fx";
import type { ImageGenerationProvider } from "./native-image-generation";

export const IMAGE_MODEL = catalog.image.desktop_chat_default_id;
export const STILL_IMAGE_MAX_USD = 0.76;
const GIF_IMAGE_MAX_USD = STILL_IMAGE_MAX_USD * 4;
const VIDEO_MAX_USD = 3.2;
const GPT_IMAGE_BINDINGS = new Set([
  "openai/gpt-image-2.6-sunburst",
  "openai/gpt-image-2.6-flare",
]);
const DEFAULT_VIDEO_RESOLUTIONS = ["720p", "1080p"];
const DEFAULT_VIDEO_ASPECT_RATIOS = ["16:9", "9:16"];

type PriceRange = Readonly<{ low_usd: number; high_usd: number }>;
export type FxChatRoute = Readonly<{
  entry: HostedRouteEntry;
  model: string;
  label: string;
  maxUsd: number;
  formats: readonly ("png" | "gif" | "mp4")[];
  image?: Readonly<{ price: PriceRange; reference?: ImageClient.Descriptor }>;
  video?: Readonly<{
    min: number;
    max: number;
    durations?: readonly number[];
    resolutions: readonly string[];
    aspectRatios: readonly string[];
    defaults: Readonly<{
      duration: number;
      resolution: string;
      aspectRatio: string;
    }>;
  }>;
}>;

// FX 0.15 route prices use at most six fractional digits.
function pricePrecision(value: number) {
  return value > 0 && Number(value.toFixed(6)) === value;
}

export function defaultFxChatRoute(
  routes: readonly FxChatRoute[],
  capability: HostedCapability
) {
  const preferred =
    capability === "video.generate"
      ? catalog.video.desktop_chat_default_id
      : IMAGE_MODEL;
  return (
    routes.find(({ model }) => model === preferred) ??
    (capability === "video.generate"
      ? routes.find(({ model }) => model === catalog.video.default_id)
      : undefined) ??
    routes[0]
  );
}

function imageRoutes(
  snapshot: ModelCatalogueSnapshot,
  provider: ImageGenerationProvider
): FxChatRoute[] {
  const routes: FxChatRoute[] = [];
  for (const card of Object.values(snapshot.visual?.image ?? {})) {
    const model = card.id;
    const candidate = VisualModels.image(snapshot, model, provider);
    if (!candidate) continue;
    // These bindings have an existing allowance for token-priced images.
    const gptImage = GPT_IMAGE_BINDINGS.has(candidate.binding_id);
    const rate = card.bindings[provider]?.imageUsdPerImage;
    if (
      (rate &&
        (rate.high > STILL_IMAGE_MAX_USD ||
          !pricePrecision(rate.low) ||
          !pricePrecision(rate.high))) ||
      (!rate && !gptImage)
    )
      continue;
    const price = rate
      ? { low_usd: rate.low, high_usd: rate.high }
      : { low_usd: STILL_IMAGE_MAX_USD, high_usd: STILL_IMAGE_MAX_USD };
    const gif = provider === "openrouter" && gptImage;
    const reference =
      provider === "openrouter"
        ? (VisualModels.image(snapshot, model, provider, true) ?? undefined)
        : undefined;
    routes.push({
      entry: {
        capability: "image.generate",
        route: `${candidate.binding_id}@${provider}`,
        model_id: model,
        price: gif
          ? {
              low_usd: price.low_usd,
              high_usd: GIF_IMAGE_MAX_USD,
              by: "output_format",
              tiers: {
                png: price,
                gif: {
                  low_usd: GIF_IMAGE_MAX_USD,
                  high_usd: GIF_IMAGE_MAX_USD,
                },
              },
            }
          : price,
        features: [
          "png_output",
          "text_to_image",
          ...(gif ? ["gif_output"] : []),
          ...(candidate.native_background
            ? ["alpha", "opaque_background"]
            : []),
          ...(reference ? ["image_input"] : []),
        ],
        ...(reference && { max_input_pictures: 1 }),
        ...(reference &&
          reference.binding_id !== candidate.binding_id && {
            contract: { reference_model: reference.binding_id },
          }),
      },
      model,
      label: card.label,
      maxUsd: gif ? GIF_IMAGE_MAX_USD : STILL_IMAGE_MAX_USD,
      formats: gif ? ["png", "gif"] : ["png"],
      image: { price, reference },
    });
  }
  return routes;
}

function videoRoutes(snapshot: ModelCatalogueSnapshot): FxChatRoute[] {
  const routes: FxChatRoute[] = [];
  for (const card of Object.values(snapshot.visual?.video ?? {})) {
    const model = card.id;
    const candidate = VisualModels.video(snapshot, model, "openrouter");
    const binding = card.bindings.openrouter;
    if (!candidate || !binding?.videoUsdPerSecond) continue;
    const parameters = binding.endpoints.find(
      ({ id }) => id === candidate.binding_id
    )?.videoParameters;
    const duration = parameters?.duration;
    const allowed = duration?.values;
    const min = allowed ? Math.min(...allowed) : duration?.min;
    const max = allowed ? Math.max(...allowed) : duration?.max;
    if (min === undefined || max === undefined) continue;

    const tiers = (
      parameters?.resolutions ?? DEFAULT_VIDEO_RESOLUTIONS
    ).flatMap((resolution) => {
      const rate = binding.videoUsdPerSecond?.[resolution];
      const amounts = [rate?.audio, rate?.silent, rate?.unspecified].filter(
        (value): value is number => value !== undefined
      );
      if (!amounts.length || !amounts.every(pricePrecision)) return [];
      return [
        [
          resolution,
          {
            low_usd: Math.min(...amounts),
            high_usd: Math.max(...amounts),
          },
        ] as const,
      ];
    });
    if (!tiers.length) continue;
    const low = Math.min(...tiers.map(([, tier]) => tier.low_usd));
    const high = Math.max(...tiers.map(([, tier]) => tier.high_usd));
    const resolutions = tiers.map(([resolution]) => resolution);
    const aspectRatios =
      parameters?.aspectRatios ??
      card.options?.aspect_ratios ??
      DEFAULT_VIDEO_ASPECT_RATIOS;
    const defaults = catalog.video.request_defaults;
    const durationDefault = Math.max(min, Math.min(max, defaults.duration));
    const defaultDuration =
      allowed && !allowed.includes(durationDefault) ? max : durationDefault;
    routes.push({
      entry: {
        capability: "video.generate",
        route: `${candidate.binding_id}@openrouter`,
        model_id: model,
        features: ["text_to_video"],
        price: {
          low_usd: low,
          high_usd: high,
          unit: "second",
          max_units: max,
          by: "resolution",
          tiers: Object.fromEntries(tiers),
        },
      },
      model,
      label: card.label,
      maxUsd: Math.min(VIDEO_MAX_USD, Number((max * high).toFixed(6))),
      formats: ["mp4"],
      video: {
        min,
        max,
        durations: allowed,
        resolutions,
        aspectRatios,
        defaults: {
          duration: defaultDuration,
          resolution: resolutions.includes(defaults.resolution)
            ? defaults.resolution
            : resolutions[0]!,
          aspectRatio: aspectRatios.includes(defaults.aspect_ratio)
            ? defaults.aspect_ratio
            : aspectRatios[0]!,
        },
      },
    });
  }
  return routes;
}

export function eligibleFxChatRoutes(
  snapshot: ModelCatalogueSnapshot,
  capability: HostedCapability,
  provider: ImageGenerationProvider
): FxChatRoute[] {
  if (capability === "image.generate") return imageRoutes(snapshot, provider);
  if (capability === "video.generate" && provider === "openrouter")
    return videoRoutes(snapshot);
  return [];
}
