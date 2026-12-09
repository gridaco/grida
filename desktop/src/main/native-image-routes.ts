// GRIDA-SEC-004 / GRIDA-SEC-014 — Desktop owns independent image funding.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import type { DesktopChatImageGenerationPreference } from "@grida/desktop-bridge";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeChatOutputs } from "./native-chat-outputs";
import {
  NativeImageGeneration,
  type GenerationAuthority,
  type ImageGenerationProvider,
} from "./native-image-generation";

const PROVIDERS = ["openrouter", "vercel"] as const;
const MAX_ROUTES = 256;

export type ImageRouteSettings = Readonly<{
  provider: () => DesktopChatImageGenerationPreference;
  catalogue: () => ModelCatalogueSnapshot;
  providerHome: string;
  directory: string;
  request: (init: RequestInit) => Promise<Response>;
  chatOutputs?: NativeChatOutputs | null;
}>;

/** A native worker's image bindings are scoped to its chats, independent of inference. */
export class NativeImageRoutes {
  static readonly capability = "co.grida/media/image-route";
  static readonly method = `_${this.capability}`;
  private readonly store: ProviderCredentialStore;
  private readonly routes = new Map<string, NativeImageGeneration>();
  private readonly resolving = new Map<number | string, symbol>();
  private closed = false;
  private salt?: Promise<Buffer>;

  constructor(private readonly settings: ImageRouteSettings) {
    this.store = new ProviderCredentialStore({ home: settings.providerHome });
  }

  static async availableProviders(settings: ImageRouteSettings) {
    if (settings.chatOutputs === null) return [];
    const snapshot = settings.catalogue();
    const store = new ProviderCredentialStore({ home: settings.providerHome });
    const ready: ImageGenerationProvider[] = [];
    for (const provider of PROVIDERS) {
      if (
        VisualModels.image(
          snapshot,
          catalog.image.desktop_chat_default_id,
          provider
        ) &&
        (await store.read(provider).catch(() => null))?.trim()
      )
        ready.push(provider);
    }
    return ready;
  }

  async resolve(
    value: unknown
  ): Promise<{ binding: string; references: boolean } | null> {
    if (
      this.closed ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return null;
    const { sessionId, binding } = value as Record<string, unknown>;
    if (
      typeof sessionId !== "string" ||
      !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(sessionId) ||
      (binding !== undefined &&
        (typeof binding !== "string" || !/^[0-9a-f]{64}$/.test(binding))) ||
      Object.keys(value).length !== (binding === undefined ? 1 : 2)
    )
      return null;

    const selected = this.settings.provider();
    const candidates =
      binding || selected === "auto" ? PROVIDERS : selected ? [selected] : [];
    const snapshot = this.settings.catalogue();
    for (const provider of candidates) {
      const model = catalog.image.desktop_chat_default_id;
      if (!VisualModels.image(snapshot, model, provider)) continue;
      const key = (await this.store.read(provider).catch(() => null))?.trim();
      if (!key) continue;
      const salt = await (this.salt ??= imageFundingSalt(
        this.settings.directory
      ).catch((error) => {
        this.salt = undefined;
        throw error;
      }));
      const identify = (key: string) =>
        createHmac("sha256", salt)
          .update(JSON.stringify(["desktop-chat-image-key-v1", provider, key]))
          .digest("hex");
      const fundingId = identify(key);
      const owner = NativeImageGeneration.forByok(
        provider,
        undefined,
        this.settings.request,
        snapshot,
        {
          sessionId,
          fundingId,
          prove: async () => {
            const current = (
              await this.store.read(provider).catch(() => null)
            )?.trim();
            if (!current || identify(current) !== fundingId) return;
            const nonce = randomBytes(16).toString("hex");
            return {
              nonce,
              proof: createHash("sha256")
                .update(`grida-desktop-image-key-v1\0${nonce}\0${current}`)
                .digest("hex"),
            };
          },
        }
      );
      if (!owner || (binding && owner.binding !== binding)) continue;
      if (this.closed || (!binding && this.settings.provider() !== selected))
        return null;
      if (!this.routes.has(owner.binding)) {
        if (this.routes.size >= MAX_ROUTES) {
          const unused = [...this.routes].find(([, route]) => route.unused);
          if (!unused) return null;
          this.routes.delete(unused[0]);
          unused[1].close();
        }
        this.routes.set(owner.binding, owner);
      }
      return { binding: owner.binding, references: owner.supportsReference };
    }
    return null;
  }

  async generate(
    binding: unknown,
    id: number | string,
    params: Record<string, unknown>,
    authority: GenerationAuthority
  ) {
    if (
      this.closed ||
      typeof binding !== "string" ||
      !/^[0-9a-f]{64}$/.test(binding)
    )
      return { kind: "unavailable" as const };
    const retained = this.routes.get(binding);
    if (retained) return await retained.generate(id, params, authority);
    if (this.resolving.has(id) || this.resolving.size >= MAX_ROUTES)
      return { kind: "unavailable" as const };
    const lookup = Symbol();
    this.resolving.set(id, lookup);
    try {
      const resolved = await this.resolve({
        sessionId: params.sessionId,
        binding,
      }).catch(() => null);
      if (!resolved || this.resolving.get(id) !== lookup)
        return { kind: "unavailable" as const };
      const route = this.routes.get(binding);
      return route
        ? await route.generate(id, params, authority)
        : { kind: "unavailable" as const };
    } finally {
      if (this.resolving.get(id) === lookup) this.resolving.delete(id);
    }
  }

  cancel(id: unknown) {
    if (typeof id === "number" || typeof id === "string")
      this.resolving.delete(id);
    for (const route of this.routes.values()) route.cancel(id);
  }

  close() {
    this.closed = true;
    this.resolving.clear();
    for (const route of this.routes.values()) route.close();
    this.routes.clear();
  }
}

/** The protected host salt makes retained funding bindings stable across restart. */
export async function imageFundingSalt(directory: string): Promise<Buffer> {
  await fs
    .mkdir(directory, { mode: 0o700 })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  await requirePrivateDirectory(directory);
  const filename = path.join(directory, "funding-salt");
  try {
    await fs.lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Sidecar startup and chat admission may race to create the first salt.
    const staged = path.join(
      directory,
      `.funding-salt-${randomBytes(16).toString("hex")}`
    );
    await fs.writeFile(staged, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      await fs.link(staged, filename).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await fs.unlink(staged);
    }
  }
  const file = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size !== 32
    )
      throw new Error("native_image_funding_scope_invalid");
    const salt = await file.readFile();
    if (salt.length !== 32)
      throw new Error("native_image_funding_scope_invalid");
    return salt;
  } finally {
    await file.close();
  }
}
