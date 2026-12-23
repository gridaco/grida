// GRIDA-SEC-004 — host-owned FX execution and private run artifacts.
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  HostedCalls,
  HostedCallForecast,
  HostedCallResult,
  HostedImageAdapter,
  HostedImageCall,
} from "@grida/fx";
import type {
  RetainedImageExecution,
  RetainedImageRequest,
  RetainedImageResult,
} from "@grida/ai-host/media-server";
import { RetainedImageOperation } from "@grida/ai-host/media-transport";
import { FxExtension } from "./fx-extension";
import { requirePrivateDirectory } from "./native-agent-hooks";

type Bind = (
  request: RetainedImageRequest,
  quote?: (call: HostedImageCall) => Promise<HostedCallForecast | undefined>
) => Promise<
  | Readonly<{
      fundingId: string;
      adapter?: HostedImageAdapter;
      refused?: () => boolean;
    }>
  | Readonly<{ kind: "refused"; code: "provider_unavailable" }>
  | undefined
>;

const UNSUPPORTED = { kind: "unsupported" } as const;
const UNCERTAIN = { kind: "uncertain" } as const;

/** Hosts one FX invocation after Grida supplies the exact approved funding binding. */
export class FxImageCall implements RetainedImageExecution {
  private constructor(
    private readonly executable: string,
    private readonly directory: string,
    private readonly sdk: typeof HostedCalls,
    private readonly bind: Bind
  ) {}

  static async open(
    options: Readonly<{
      resourcesPath: string;
      directory: string;
      bind: Bind;
    }>
  ) {
    const program = await FxExtension.command(options.resourcesPath);
    if (!program) return undefined;
    await requirePrivateDirectory(options.directory);
    return new FxImageCall(
      program.path,
      await fs.realpath(options.directory),
      (await FxExtension.sdk(program)).HostedCalls,
      options.bind
    );
  }

  static fallback(directory: string): RetainedImageExecution {
    const allowsFallback = (id: string, signal: AbortSignal) =>
      FxImageCall.allowsFallback(directory, id, signal);
    return {
      generate: async ({ operationId, signal }) =>
        (await allowsFallback(operationId, signal)) ? UNSUPPORTED : UNCERTAIN,
      allowsFallback,
    };
  }

  allowsFallback(id: string, signal: AbortSignal) {
    return FxImageCall.allowsFallback(this.directory, id, signal);
  }

  async generate(request: RetainedImageRequest): Promise<RetainedImageResult> {
    if (
      !RetainedImageOperation.isId(request.operationId) ||
      request.signal.aborted
    )
      return { kind: "refused", code: "invalid_input" };
    const { signal, operationId: requestId } = request;
    try {
      const recover =
        request.bindingId === null ||
        !(await this.allowsFallback(requestId, signal));
      const binding = await this.bind(
        request,
        recover ? undefined : (call) => this.quote(call, signal)
      );
      if (!binding) {
        // A changed or unavailable binding cannot send an existing operation
        // through the original provider path again.
        return !recover && (await this.allowsFallback(requestId, signal))
          ? UNSUPPORTED
          : UNCERTAIN;
      }
      if ("kind" in binding) return binding;

      const { fundingId, adapter } = binding;
      const route = `${request.modelId}@${request.provider}` as const;
      // Status checks only the request ID and authority. Include the requested
      // image options so a lost reply cannot recover a different submission.
      const authority = createHash("sha256")
        .update(
          JSON.stringify([
            "desktop-image-v1",
            fundingId,
            route,
            // Every accepted desktop-image-v1 call used the canonical
            // OpenRouter ID as its exact provider binding.
            request.bindingId ?? request.modelId,
            request.prompt,
            request.size ?? "auto",
            request.background ?? "auto",
            request.quality,
          ])
        )
        .digest("hex");
      if (recover) {
        const offline = new this.sdk({
          directory: this.directory,
          authority,
          env: { GRIDA_FX_BIN: this.executable, GRIDA_FX_NETWORK: "off" },
        });
        return await this.result(
          await offline.status(requestId, { signal }),
          requestId,
          route
        );
      }
      if (!adapter) return UNCERTAIN;
      const maxUsd = adapter.forecast.highUsd;
      const client = new this.sdk({
        directory: this.directory,
        authority,
        env: { GRIDA_FX_BIN: this.executable },
        adapter,
      });
      const call: HostedImageCall = {
        route,
        prompt: request.prompt,
        ...(request.size && { size: request.size }),
        ...(request.background && { background: request.background }),
      };
      const plan = await client.prepare(call, { signal });
      if (plan.status === "refused") return refuse(plan.error.code);
      if (plan.route !== route || plan.forecast.highUsd > maxUsd)
        return { kind: "refused", code: "provider_unavailable" };
      signal.throwIfAborted();

      let result: HostedCallResult;
      try {
        result = await client.start(plan, { requestId, maxUsd, signal });
      } catch {
        // FX may already have accepted this ID. Recover the original operation.
        result = await client.status(requestId, {
          signal: AbortSignal.timeout(15_000),
        });
      }
      if (binding.refused?.())
        return { kind: "refused", code: "provider_unavailable" };
      return await this.result(result, requestId, route);
    } catch {
      return UNCERTAIN;
    }
  }

  private async result(
    result: HostedCallResult,
    requestId: string,
    route: string
  ): Promise<RetainedImageResult> {
    if (result.requestId !== requestId) return UNCERTAIN;
    if (result.status === "refused") return refuse(result.error.code);
    if (result.status !== "ok" || result.route !== route) return UNCERTAIN;
    const image = await this.readImage(requestId, result.artifact);
    return image ? { kind: "complete", image } : UNCERTAIN;
  }

  private async quote(call: HostedImageCall, signal: AbortSignal) {
    // Asking the installed built-in route for its forecast does not need a key.
    const result = await new this.sdk({
      directory: this.directory,
      authority: "desktop-image-forecast",
      env: { GRIDA_FX_BIN: this.executable, GRIDA_FX_NETWORK: "off" },
    }).prepare(call, { signal });
    if (result.route !== call.route || !result.forecast) return undefined;
    return result.forecast;
  }

  private static async allowsFallback(
    directory: string,
    requestId: string,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!RetainedImageOperation.isId(requestId) || signal.aborted) return false;
    try {
      await fs.lstat(path.join(directory, ".fx", "host-calls", requestId));
      return false;
    } catch (error) {
      return (
        !signal.aborted && (error as NodeJS.ErrnoException).code === "ENOENT"
      );
    }
  }

  private async readImage(requestId: string, location: string) {
    const expected = path.join(
      this.directory,
      ".fx",
      "host-calls",
      requestId,
      "run",
      "outputs",
      "image.png"
    );
    if (expected !== location || (await fs.realpath(location)) !== expected)
      return;
    const file = await fs.open(
      location,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.size < 1 ||
        stat.size > RetainedImageOperation.maxImageBytes
      )
        return;
      const data = await file.readFile();
      if (data.length !== stat.size) return;
      return { data, media_type: "image/png" };
    } finally {
      await file.close();
    }
  }
}

function refuse(code: string): RetainedImageResult {
  switch (code) {
    case "request_unknown":
    case "request_conflict":
      return UNCERTAIN;
    default:
      return { kind: "refused", code: "provider_unavailable" };
  }
}
