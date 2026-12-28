import type { NativeChatMessageContext } from "@grida/desktop-bridge";
import type { ToolReport } from "./tool-report";
import { ChildActivity } from "./child-activity";

/** Display evidence, independent of the agent, transport and live actions.
 * A step names a stable position in a reply. Its body can be replaced in
 * place as more evidence arrives. Text and tool bodies each have one owner.
 */
export namespace TranscriptActivity {
  export type Task = {
    text: string;
    status: "pending" | "in_progress" | "completed";
  };
  export type Steering = {
    kind: "steering";
    id: string;
    text: string;
    createdAtMs: number;
    messageContext?: NativeChatMessageContext;
    frameDigest?: string;
    uncertain?: boolean;
  };
  export type Item =
    | Steering
    | { kind: "tool"; id: string }
    | { kind: "child"; id: string; child: ChildActivity }
    | { kind: "plan"; id: string; tasks: Task[]; proposal?: string }
    | {
        kind: "notice";
        id: string;
        title: string;
        detail?: string;
        warning: boolean;
      }
    | {
        kind: "compaction";
        id: string;
        status: "in_progress" | "completed" | "cancelled" | "failed";
      }
    | { kind: "interaction"; id: string; label: string; outcome: string }
    | {
        kind: "image";
        id: string;
        source: "generated" | "viewed" | "attached";
        status: "running" | "ready" | "failed" | "unavailable";
        digest?: string;
        mime?: "image/png" | "image/jpeg";
        path?: string;
        /** Exact local output name fingerprint. Never a file access grant. */
        pathDigest?: string;
      };
  export type Step = {
    at: number;
    /** Older transcripts can contain empty thought markers. */
    item: Item | { kind: "thinking"; id: string };
  };
  export type Usage = {
    total: number;
    input?: number;
    output?: number;
    cached?: number;
  };
  export type Record = {
    text: string;
    timeline?: Step[];
    usage?: Usage;
    model?: string;
  };
  export type Tool = {
    report?: ToolReport;
    id: string;
    title: string;
    textOffset?: number;
    kind?:
      | "read"
      | "edit"
      | "delete"
      | "move"
      | "search"
      | "execute"
      | "think"
      | "fetch"
      | "switch_mode"
      | "other";
    /** Display only. Paths are relative to the selected workspace. */
    locations?: { path: string; line?: number }[];
    detail?: string;
    status: "pending" | "in_progress" | "completed" | "failed";
  };

  export type Row =
    | {
        kind: "message";
        message: {
          messageId: string;
          role: "user" | "assistant";
          text: string;
          phase?: "progress";
          steering?: Steering;
        };
      }
    | { kind: "tools"; tools: Tool[] }
    | { kind: "activity"; item: Exclude<Item, { kind: "tool" }> };

  function short(s: unknown, max = 256): s is string {
    return typeof s === "string" && s.length <= max;
  }
  function keys(object: object, allowed: string) {
    const names = allowed.split(" ");
    return Object.keys(object).every((key) => names.includes(key));
  }
  function validItem(e: Step["item"]) {
    if (!e || !short(e.id, 80) || !e.id) return false;
    switch (e.kind) {
      case "steering":
        return (
          keys(
            e,
            "kind id text createdAtMs uncertain messageContext frameDigest"
          ) &&
          short(e.text, 65536) &&
          (!!e.text.trim() || !!e.messageContext) &&
          (e.frameDigest === undefined ||
            (!!e.messageContext &&
              typeof e.frameDigest === "string" &&
              /^[a-f0-9]{64}$/.test(e.frameDigest))) &&
          Number.isSafeInteger(e.createdAtMs) &&
          e.createdAtMs >= 0 &&
          e.createdAtMs <= 8.64e15 &&
          (e.uncertain === undefined || typeof e.uncertain === "boolean")
        );
      case "tool":
      case "thinking":
        return keys(e, "kind id");
      case "plan":
        return (
          keys(e, "kind id tasks proposal") &&
          (!("proposal" in e) || short(e.proposal, 16384)) &&
          Array.isArray(e.tasks) &&
          e.tasks.length <= 64 &&
          e.tasks.every(
            (t) =>
              !!t &&
              short(t.text, 512) &&
              keys(t, "status text") &&
              ["pending", "in_progress", "completed"].includes(t.status)
          )
        );
      case "notice":
        return (
          keys(e, "kind id title detail warning") &&
          short(e.title) &&
          typeof e.warning === "boolean" &&
          (e.detail === undefined || short(e.detail, 1024))
        );
      case "interaction":
        return (
          keys(e, "kind id label outcome") && short(e.label) && short(e.outcome)
        );
      case "child":
        return (
          keys(e, "kind id child") &&
          ChildActivity.valid(e.child) &&
          e.child.id === e.id
        );
      case "compaction":
        return (
          keys(e, "kind id status") &&
          ["completed", "cancelled", "failed", "in_progress"].includes(e.status)
        );
      case "image":
        return (
          keys(e, "kind id source status digest mime path pathDigest") &&
          ["generated", "viewed", "attached"].includes(e.source) &&
          ["running", "failed", "unavailable", "ready"].includes(e.status) &&
          (e.status === "ready"
            ? short(e.digest) &&
              /^[0-9a-f]{64}$/.test(e.digest) &&
              (e.mime === "image/png" || e.mime === "image/jpeg")
            : e.digest === undefined && e.mime === undefined) &&
          (e.path === undefined || imagePath(e.path)) &&
          (e.pathDigest === undefined ||
            (e.status === "ready" &&
              short(e.pathDigest) &&
              /^[0-9a-f]{64}$/.test(e.pathDigest)))
        );
      default:
        return false;
    }
  }
  export function imagePath(value: unknown): value is string {
    return (
      short(value) &&
      /^[\p{L}\p{M}\p{N}_ .()+/-]+\.(?:png|jpg|jpeg|webp)$/iu.test(value) &&
      value
        .split("/")
        .every((part) => part.trim() && !part.trim().startsWith("."))
    );
  }
  /** A local image name for comparison only. Preserve the exact name, including
   * literal percent signs in filesystem paths. Decode URL destinations once. */
  export function imageReference(value: unknown, format: "path" | "url") {
    if (
      typeof value !== "string" ||
      value.length > 8192 ||
      !value.isWellFormed()
    )
      return;
    let name = value;
    if (format === "url") {
      if (/[?#]/.test(value)) return;
      try {
        name = decodeURIComponent(
          value.replace(/^file:\/\/(?:localhost)?(?=\/)/i, "")
        );
      } catch {
        return;
      }
    }
    if (
      name.length <= 2048 &&
      name.startsWith("/") &&
      /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(name) &&
      !/[\\\p{Cc}]/u.test(name) &&
      name
        .slice(1)
        .split("/")
        .every((part) => part && part !== "." && part !== "..")
    )
      return name;
  }
  export type ImageLookup = (
    pathDigest: string
  ) => { digest: string; mime: string } | undefined;

  /** A later generation at the same name must not change an earlier answer. */
  export function imageReferences(
    messages: readonly Record[]
  ): (ImageLookup | undefined)[] {
    const byPath = new Map<
      string,
      { at: number; digest: string; mime: string }[]
    >();
    return messages.map(({ timeline }, index) => {
      for (const { item } of timeline ?? []) {
        if (
          item.kind !== "image" ||
          item.status !== "ready" ||
          !item.pathDigest ||
          !item.digest ||
          !item.mime
        )
          continue;
        const matches = byPath.get(item.pathDigest) ?? [];
        matches.push({ at: index, digest: item.digest, mime: item.mime });
        byPath.set(item.pathDigest, matches);
      }
      return byPath.size
        ? (key) => byPath.get(key)?.findLast(({ at }) => at <= index)
        : undefined;
    });
  }
  export function valid(record: Record) {
    if (record.model !== undefined && !short(record.model)) return false;
    const u = record.usage;
    if (
      u !== undefined &&
      (!u ||
        !keys(u, "total input output cached") ||
        !Number.isSafeInteger(u.total) ||
        !Object.values(u).every((v) => Number.isSafeInteger(v) && v >= 0))
    )
      return false;
    const rows = record.timeline;
    if (rows === undefined) return true;
    if (!Array.isArray(rows) || rows.length > 1024) return false;
    const seen = new Set<string>();
    let position = 0;
    for (const row of rows) {
      if (
        !row ||
        !keys(row, "item at") ||
        !Number.isSafeInteger(row.at) ||
        row.at < position ||
        row.at > record.text.length ||
        !validItem(row.item) ||
        seen.has(row.item.id)
      )
        return false;
      seen.add(row.item.id);
      position = row.at;
    }
    return true;
  }

  /** Revisions must not relocate earlier work or split a streaming answer. */
  export function apply(reply: Record, item: Item) {
    const rows = (reply.timeline ??= []);
    const old = rows.findIndex((row) => row.item.id === item.id);
    if (old >= 0) {
      const prior = rows[old].item;
      if (prior.kind !== item.kind) return;
      // A later status-only update cannot withdraw already received media.
      if (prior.kind === "image" && prior.status === "ready") return;
    }
    if (item.kind === "plan" && !item.tasks.length && !item.proposal) {
      if (old >= 0) rows.splice(old, 1);
      return;
    }
    if (old !== -1) rows[old] = { at: rows[old].at, item };
    else if (rows.length < 1024) rows.push({ at: reply.text.length, item });
  }

  /** Old text-only transcripts can be read without a provider replay. */
  export function project(
    reply: Record & { id: string; role: "user" | "assistant"; tools: Tool[] }
  ): Row[] {
    const { id, role, text, tools } = reply;
    const order =
      reply.timeline ??
      tools.map((tool) => ({
        at: tool.textOffset ?? 0,
        item: { kind: "tool" as const, id: tool.id },
      }));
    const byId = new Map(tools.map((t) => [t.id, t]));
    const rows: Row[] = [];
    let start = 0;
    function flush(end: number) {
      const part = text.slice(start, end);
      if (part.trim())
        rows.push({
          kind: "message",
          message: {
            messageId: id + ":" + start,
            role,
            text: part,
            phase: "progress",
          },
        });
      start = end;
    }
    for (const { at, item } of order) {
      // Ignore old markers before splitting prose or grouping adjacent tools.
      if (item.kind === "thinking") continue;
      const tool = item.kind === "tool" ? byId.get(item.id) : undefined;
      if (item.kind === "tool" && !tool) continue;
      flush(Math.min(text.length, Math.max(start, at)));
      if (item.kind === "steering") {
        rows.push({
          kind: "message",
          message: {
            messageId: item.id,
            role: "user",
            text: item.text,
            steering: item,
          },
        });
      } else if (item.kind !== "tool") rows.push({ kind: "activity", item });
      else if (tool) {
        const last = rows.at(-1);
        if (last?.kind === "tools") last.tools.push(tool);
        else rows.push({ kind: "tools", tools: [tool] });
      }
    }
    flush(text.length);
    const tail = rows.at(-1);
    if (tail?.kind === "message" && !tail.message.steering) {
      tail.message.messageId = id;
      delete tail.message.phase;
    }
    return rows;
  }
}
