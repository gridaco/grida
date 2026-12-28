import {
  excludedTextIds as excluded,
  videoRequestDefaults as defaults,
  preferences as recommendations,
} from "../generated/installed";
import type { models } from "../compat/models";
import type { catalog } from "../compat/catalog";

/** Explicit exceptions for project and provider-key chat, including future releases. */
export const excludedTextIds: readonly string[] = Object.freeze(excluded);

export const videoRequestDefaults: Readonly<catalog.video.RequestDefaults> =
  Object.freeze(defaults);

/** Independent service recommendations. Omit a default to make no recommendation. */
export const preferences = recommendations satisfies {
  text: catalog.policy.Preferences<models.text.CatalogId>;
  image: catalog.policy.Preferences<models.image.ImageModelId>;
  "desktop_chat.image": { readonly default_id: string };
  "desktop_chat.video": { readonly default_id: string };
  video: catalog.policy.Preferences<models.video.VideoModelId>;
  "audio.music": catalog.policy.Preferences<models.audio.music.ModelId>;
  "audio.sound_effects": catalog.policy.Preferences<models.audio.sound_effects.ModelId>;
  "audio.text_to_speech": catalog.policy.Preferences<models.audio.text_to_speech.ModelId>;
  three_d: catalog.policy.Preferences<models.three_d.ThreeDModelId>;
  "three_d.model_generation": catalog.policy.Preferences<models.three_d.model_generation.ModelId>;
  "three_d.rigging": catalog.policy.Preferences<models.three_d.rigging.ModelId>;
  image_tools: catalog.policy.Preferences<models.image_tools.ImageToolModelId>;
};
