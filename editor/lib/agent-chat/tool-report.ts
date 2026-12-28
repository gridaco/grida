import { WebPreview } from "@grida/desktop-bridge";
import { z } from "zod";

// Same allowlist for live disclosures and persisted history. Never render
// arbitrary tool input, output, metadata, IDs, markdown or executable links.
const sensitivePatterns = [
  /credentials?|secret|password|passwd|token|bearer|(?:api|private|access)[-_ ]?key|authorization|set-cookie|cookie:|passphrase/i,
  /(?:SSH|AWS|OPENAI|ANTHROPIC|GITHUB)_|id_(?:rsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx)\b/i,
  /\b(?:sk|xox[baprs]|glpat)-|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|[a-z0-9]{40}/i,
  /[\w.-]{1,64}@[\w.-]{1,253}\.\w+|[\p{Cf}\p{Cs}]/u,
];

function sensitive(value: string) {
  return sensitivePatterns.some((pattern) => pattern.test(value));
}

function pathLabel(value: string) {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    value
      .split("/")
      .every((part) =>
        /^[\p{L}\p{N}_@()[\]+-][\p{L}\p{N}\p{M}_@()[\]+. -]*$/u.test(part)
      ) &&
    !sensitive(value)
  );
}

const privateText = [
  /(?:^|\s)(?:--(?:auth|user|header|key)|(?:curl|wget)\s+-[uH]|printenv|env|keychain|security\s+(?:find|dump)|(?:cat|less)\s+[\w-]*config)\b/i,
  /(?:^|\s)\w+=\S+|(?:^|\s)-[uHp]\s+\S+/,
  /[a-z]{1,16}:[/\\]|[\\/]{2}|(?:data|javascript):/i,
  /(?:^|[^\p{L}\p{N}_-])(?:[~/\\][\\/]*[\p{L}\p{N}_.~]|\.{1,2}[\\/]|\.[\p{L}\p{N}_])/u,
];

function plainText(value: string) {
  return (
    !sensitive(value) &&
    !/[\p{Cc}]/u.test(value.replace(/[\r\n\t]/g, "")) &&
    !privateText.some((pattern) => pattern.test(value))
  );
}

// Public URL syntax only. Drop query and fragment before keeping a link.
// No automatic fetching, embedding, local addresses or credential-bearing URLs.
function publicLink(value: string) {
  if (
    value.length > 512 ||
    !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9_./~-]*)?$/i.test(value) ||
    sensitive(value) ||
    value.includes("/.")
  )
    return;
  const normalized = WebPreview.normalizePublicUrl(value);
  if (!normalized) return;
  const host = new URL(normalized).hostname;
  if (
    /(?:^|\.)(?:lan|home|corp|test|invalid|arpa)$/.test(host) ||
    host
      .split(".")
      .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return;
  return normalized;
}

const path = z.string().refine(pathLabel);
const text = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((value) => value.length <= limit && plainText(value));
const label = text(256)
  .min(1)
  .regex(/^[^\r\n\t]+$/);
const name = label.max(96).regex(/^[a-z][a-z0-9_.-]*$/i);
const url = z.string().refine((value) => publicLink(value) === value);
const truncated = z.literal(true).optional();
const schema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("web"),
    action: z.enum(["search", "open", "find"]),
    query: label.optional(),
    url: url.optional(),
    hits: z
      .array(z.strictObject({ title: label, url }))
      .min(1)
      .max(8)
      .optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("command"),
    command: text(512).min(1).optional(),
    output: text(4096).min(1).optional(),
    exitCode: z.int32().optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("file"),
    action: z.enum(["read", "list", "search"]),
    path: path.optional(),
    query: label.optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("edit"),
    files: z
      .array(z.strictObject({ path, before: text(2048), after: text(2048) }))
      .min(1)
      .max(4),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("mcp"),
    server: name.optional(),
    name,
    progress: text(512).min(1).optional(),
    truncated,
  }),
  z.strictObject({ kind: z.literal("skill"), name, truncated }),
  z.strictObject({
    kind: z.literal("review"),
    status: name.optional(),
    risk: name.optional(),
    reason: text(512).min(1).optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("wait"),
    durationMs: z.int().nonnegative().optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("agents"),
    action: z.enum([
      "wait",
      "start",
      "send",
      "resume",
      "interrupt",
      "list",
      "close",
    ]),
    count: z.int().min(1).max(256).optional(),
    truncated,
  }),
  z.strictObject({
    kind: z.literal("tools"),
    query: label.optional(),
    truncated,
  }),
  z.strictObject({ kind: z.literal("other"), name, truncated }),
]);

/** A bounded, provider-independent description of one tool operation. */
export type ToolReport = z.infer<typeof schema>;

export namespace ToolReport {
  export function valid(value: unknown): value is ToolReport {
    return (
      !!value && typeof value === "object" && schema.safeParse(value).success
    );
  }

  export function path(value: unknown): value is string {
    return typeof value === "string" && pathLabel(value);
  }

  export function text(value: unknown, limit = 256): string | undefined {
    if (
      typeof value !== "string" ||
      value.length > limit ||
      !value.trim() ||
      !plainText(value)
    )
      return;
    return value;
  }

  export function link(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length > 4096) return;
    return publicLink(value.split(/[?#]/, 1)[0]);
  }
}
