// GRIDA-SEC-004 / GRIDA-SEC-006 — public operations and credential-free discovery.
// GRIDA-GG: provider — discovery describes routes; execution requires explicit scoped authority.
export { ImageClient } from "./image-client";
export { VideoClient } from "./video-client";
export { MusicClient } from "./music-client";
export { SoundEffectClient } from "./sound-effect-client";
export { TextToSpeechClient } from "./text-to-speech-client";
export { ThreeDClient } from "./three-d-client";
export { MediaOperations } from "./media-operations";
export { ProviderHttp, type ProviderHttpTransport } from "./http";
export {
  ModelCatalogStore,
  type ModelCatalogStoreOptions,
} from "./catalogue/compat/model-catalog";
export {
  GridaGatewaySessionStore,
  type GridaGatewaySession,
  type GridaGatewaySessionStatus,
  type GridaGatewayOrganization,
  type GgTokenSource,
} from "./gg-session";

export { TripoClient } from "./tripo-client";

export { RiggingClient } from "./rigging-client";
export { RiggingOperations } from "./rigging-operations";

export {
  GGDiscoveryStore,
  GG_DISCOVERY_ORIGIN,
  type GGDiscoveryOptions,
  type GGDiscoverySnapshot,
  type GGModel,
  type GGEndpoint,
  type GGOperation,
} from "./gg-discovery";

export {
  gridaProviderOptions,
  type GridaCallProviderOptions,
} from "./provider-options";

export { GGOperationsClient, type GGJob } from "./gg-operations";
