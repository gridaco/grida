// GRIDA-SEC-004 — a fixed, credential-free helper owns each registry operation.
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { VideoExample } from "../bridge/video-comment";

type Example = VideoExample & Readonly<{ bytes: number; sha256: string }>;
type Parent = Readonly<{ device: string; inode: string }>;
type Request =
  | { action: "list" }
  | {
      action: "install";
      id: string;
      sha256: string;
      destination: string;
      parent: Parent;
    };

const unavailable = () => new Error("Example registry unavailable.");

function displayText(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    !!value.trim() &&
    !/\p{Cc}/u.test(value)
  );
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function positiveInteger(value: unknown): value is number {
  return positive(value) && Number.isSafeInteger(value);
}

// Match the original URL spelling. Parsing and normalizing it first could
// silently accept credentials, alternate paths, or an explicit port.
function media(value: unknown, filename: string): value is string {
  return (
    typeof value === "string" &&
    /^https:\/\/examples\.grida\.co\/assets\/[a-f0-9]{64}\/(thumbnail\.webp|preview\.mp4|film\.mp4)$/.exec(
      value
    )?.[1] === filename
  );
}

export class DesktopRegistry {
  constructor(private readonly resourcesPath: string) {}

  async list(signal: AbortSignal): Promise<readonly Example[]> {
    const reply = await this.request({ action: "list" }, signal);
    if (!Array.isArray(reply.examples)) throw unavailable();
    const ids = new Set<string>();
    return reply.examples.map((row: unknown) => {
      if (!row || typeof row !== "object") throw unavailable();
      const {
        id,
        name,
        sha256,
        bytes,
        description,
        tags,
        thumbnailUrl,
        previewUrl,
        videoUrl,
        durationSeconds,
        width,
        height,
        fps,
      } = row as Record<string, unknown>;
      if (
        typeof id !== "string" ||
        id.length > 128 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ||
        ids.has(id) ||
        !displayText(name, 256) ||
        !positiveInteger(bytes) ||
        typeof sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(sha256)
      )
        throw unavailable();
      ids.add(id);
      const labels = new Set<string>();
      if (Array.isArray(tags)) {
        for (const tag of tags) {
          if (displayText(tag, 64)) labels.add(tag.trim());
          if (labels.size === 8) break;
        }
      }
      return {
        id,
        name,
        bytes,
        sha256,
        ...(displayText(description, 512) && { description }),
        ...(labels.size > 0 && { tags: [...labels] }),
        ...(media(thumbnailUrl, "thumbnail.webp") && { thumbnailUrl }),
        ...(media(previewUrl, "preview.mp4") && { previewUrl }),
        ...(media(videoUrl, "film.mp4") && { videoUrl }),
        ...(positive(durationSeconds) && { durationSeconds }),
        ...(positiveInteger(width) && { width }),
        ...(positiveInteger(height) && { height }),
        ...(positive(fps) && { fps }),
      };
    });
  }

  async install(
    { id, sha256 }: Example,
    destination: string,
    { device, inode }: Parent,
    signal: AbortSignal
  ): Promise<
    | { kind: "installed"; entrypoint: string | null }
    | { kind: "destination-exists" }
    | { kind: "cancelled" }
  > {
    const reply = await this.request(
      { action: "install", id, sha256, destination, parent: { device, inode } },
      signal
    );
    if (reply.error === "destination_exists")
      return { kind: "destination-exists" };
    if (reply.error === "cancelled") return { kind: "cancelled" };
    const entrypoint = reply.entrypoint;
    if (
      "error" in reply ||
      !(entrypoint === null || typeof entrypoint === "string")
    )
      throw unavailable();
    return { kind: "installed", entrypoint };
  }

  private async request(
    request: Request,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    const line = JSON.stringify(request) + "\n";
    if (!path.isAbsolute(this.resourcesPath) || Buffer.byteLength(line) > 65536)
      throw unavailable();
    const directory = path.join(this.resourcesPath, "native-agent");
    const binary = path.join(
      directory,
      process.platform === "win32"
        ? "grida-desktop-registry.exe"
        : "grida-desktop-registry"
    );
    const [parent, file] = await Promise.all([lstat(directory), lstat(binary)]);
    if (
      !parent.isDirectory() ||
      !file.isFile() ||
      (process.platform !== "win32" &&
        (parent.mode & 0o022 || file.mode & 0o022 || !(file.mode & 0o111)))
    )
      throw unavailable();

    const deadline = AbortSignal.timeout(
      request.action === "list" ? 30_000 : 12 * 60_000
    );
    const lifetime = AbortSignal.any([signal, deadline]);
    lifetime.throwIfAborted();
    const response = await new Promise<string>((resolve, reject) => {
      let stop: ReturnType<typeof setTimeout> | undefined;
      const child = execFile(
        binary,
        [],
        {
          cwd: directory,
          env:
            process.platform === "win32"
              ? { SystemRoot: process.env.SystemRoot }
              : {},
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout) => {
          clearTimeout(stop);
          lifetime.removeEventListener("abort", cancel);
          if (error || lifetime.aborted) reject(unavailable());
          else resolve(stdout);
        }
      );
      // EOF revokes a live operation. Let the registry unwind private staging
      // before it exits instead of killing it in the middle of extraction.
      const cancel = () => {
        child.stdin?.end();
        stop = setTimeout(() => child.kill(), 10_000);
      };
      lifetime.addEventListener("abort", cancel, { once: true });
      child.stdin?.on("error", () => reject(unavailable()));
      child.stdin?.write(line);
    });
    const value: unknown = JSON.parse(response);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw unavailable();
    return value as Record<string, unknown>;
  }
}
