// GRIDA-SEC-004 — Project protocol updates into bounded, display-only facts.
import { createHash, randomUUID } from "node:crypto";
import { relative } from "node:path";
import {
  ContentBlock,
  PlanUpdateContent,
  SessionUpdate,
  ToolCallContent,
  type ImageContent,
  type PlanEntry,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { TranscriptActivity as Activity } from "../../../editor/lib/agent-chat/transcript-activity";
import { ToolReport } from "../../../editor/lib/agent-chat/tool-report";
import type { AcpToolReport } from "./acp-tool-report";

type Picture = Extract<Activity.Item, { kind: "image" }>;
export type TurnEvent =
  | { type: "activity"; item: Activity.Item }
  | { type: "tokens"; usage: Activity.Usage }
  | {
      type: "picture";
      item: Picture;
      data: string;
      mime: string;
      pathDigest?: string;
    };

// Only associate a name supplied alongside the bytes. Never retain external
// paths or open a destination supplied by an adapter.
function pictureContent(block: ImageContent, savedPath?: unknown) {
  const name =
    Activity.imageReference(savedPath, "path") ??
    Activity.imageReference(block.uri, "url");
  return {
    data: block.data,
    mime: block.mimeType,
    ...(name && {
      pathDigest: createHash("sha256").update(name).digest("hex"),
    }),
  };
}

function tasks(entries: PlanEntry[]): Activity.Task[] {
  return entries
    .slice(0, 64)
    .flatMap(({ content, status }) =>
      status === "pending" || status === "in_progress" || status === "completed"
        ? [{ text: content.slice(0, 512), status }]
        : []
    );
}

type Terminal = {
  data: Buffer[] | null;
  bytes: number;
  result?: AcpToolReport.Terminal;
};

/** One live turn only. Remote IDs, protocol details and compaction
 * contents stay out of the display history. */
export class AcpTurnEvents {
  private ids = new Map<string, string>();
  private pictures = new Map<string, Picture>();
  private terminals = new Map<string, Terminal>();
  private references = new Map<string, string>();
  private usage: Activity.Usage = { total: 0 };
  reset() {
    this.ids.clear();
    this.pictures.clear();
    this.terminals.clear();
    this.references.clear();
    this.usage = { total: 0 };
  }
  private id(key: string) {
    const prior = this.ids.get(key);
    if (prior) return prior;
    const id = randomUUID();
    if (this.ids.size < 512 && key.length <= 1024) this.ids.set(key, id);
    return id;
  }

  // A terminal has its own ID in v2. Only an explicit content reference
  // links it to a tool. Both adapters report exit before the final tool status.
  terminal(update: ToolCallUpdate) {
    const { content, toolCallId } = update;
    if (content !== undefined) {
      const id = content?.find(ToolCallContent.isTerminal)?.terminalId;
      if (
        id &&
        id.length <= 512 &&
        (this.references.has(toolCallId) || this.references.size < 512)
      )
        this.references.set(toolCallId, id);
      else this.references.delete(toolCallId);
    }
    const id = this.references.get(toolCallId);
    return id ? this.terminals.get(id)?.result : undefined;
  }

  private collect(
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "terminal_update" | "terminal_output_chunk" }
    >
  ) {
    const { terminalId: id } = update;
    if (!id || id.length > 512) return;
    let terminal = this.terminals.get(id);
    if (!terminal) {
      if (this.terminals.size >= 128) return;
      terminal = { data: [], bytes: 0 };
      this.terminals.set(id, terminal);
    }
    // A snapshot replaces all chunks, including a previously oversized stream.
    const snapshot = update.sessionUpdate === "terminal_update";
    if (snapshot && update.output !== undefined) {
      terminal.bytes = 0;
      terminal.data = [];
      terminal.result = undefined;
    }
    const data = snapshot ? update.output?.data : update.data;
    if (data && terminal.data) {
      if (data.length > 87384 || terminal.data.length >= 4096)
        terminal.data = null;
      else {
        const chunk = Buffer.from(data, "base64");
        terminal.bytes += chunk.length;
        if (terminal.bytes > 65536 || chunk.toString("base64") !== data)
          terminal.data = null;
        else terminal.data.push(chunk);
      }
    }
    // Decode only once the command exits. A byte sequence or a sensitive
    // value can span chunks. An invalid stream is discarded in full.
    if (snapshot && update.exitStatus) {
      terminal.result = {
        exitCode: update.exitStatus.exitCode ?? undefined,
        output: terminal.data
          ? ToolReport.text(
              Buffer.concat(terminal.data)
                .toString("utf8")
                .replaceAll("\r\n", "\n"),
              65536
            )
          : undefined,
      };
      terminal.data = null;
    }
  }

  consume(u: SessionUpdate, cwd: string, send: (event: TurnEvent) => void) {
    const emit = (item: Activity.Item) => send({ type: "activity", item });
    if (SessionUpdate.isCustom(u)) return false;
    switch (u.sessionUpdate) {
      case "terminal_update":
      case "terminal_output_chunk":
        this.collect(u);
        return true;
      case "agent_message":
      case "agent_message_chunk": {
        const chunk = u.sessionUpdate === "agent_message_chunk";
        const blocks = chunk ? [u.content] : (u.content ?? []);
        let index = 0;
        for (const block of blocks) {
          if (!ContentBlock.isImage(block)) continue;
          send({
            type: "picture",
            item: {
              id: chunk
                ? randomUUID()
                : this.id("attachment:" + index + ":" + u.messageId),
              kind: "image",
              source: "attached",
              status: "unavailable",
            },
            ...pictureContent(block),
          });
          if (++index === 16) break;
        }
        // A complete message can contain both images and text.
        return chunk && index > 0;
      }
      case "plan_update": {
        const p = u.plan;
        if (PlanUpdateContent.isCustom(p)) return false;
        emit({
          kind: "plan",
          id: this.id("plan:" + p.planId),
          ...(p.type === "items"
            ? { tasks: tasks(p.entries) }
            : { tasks: [], proposal: p.content.slice(0, 16384) }),
        });
        return true;
      }
      case "plan_removed":
        emit({ kind: "plan", id: this.id("plan:" + u.planId), tasks: [] });
        return true;
      case "notice":
        emit({
          kind: "notice",
          id: randomUUID(),
          title: u.title.slice(0, 256),
          ...(u.description && { detail: u.description.slice(0, 1024) }),
          warning: u.severity === "warning" || u.severity === "error",
        });
        return true;
      case "compaction_update": {
        const { status } = u;
        if (
          status === "completed" ||
          status === "failed" ||
          status === "in_progress" ||
          status === "cancelled"
        )
          emit({
            kind: "compaction",
            id: this.id("compact:" + u.compactionId),
            status,
          });
        return true;
      }
      case "token_usage": {
        const {
          totalTokens: total,
          inputTokens: input,
          outputTokens: output,
          cachedReadTokens: cached,
        } = u.usage;
        const next = { ...this.usage };
        for (const [key, value] of Object.entries({
          total,
          input,
          output,
          cached,
        })) {
          if (value == null) continue;
          const field = key as keyof Activity.Usage;
          const sum = (next[field] ?? 0) + value;
          if (!Number.isSafeInteger(sum) || value < 0) return true;
          next[field] = sum;
        }
        this.usage = next;
        send({ type: "tokens", usage: next });
        return true;
      }
      case "tool_call_content_chunk":
      case "tool_call_update": {
        const key = u.toolCallId;
        const old = this.pictures.get(key);
        const chunk = u.sessionUpdate === "tool_call_content_chunk";
        const generation =
          !chunk &&
          (u.title === "Image generation" || u.name === "image_generation");
        const content = chunk ? [u.content] : u.content;
        const image = content
          ?.filter(ToolCallContent.isContent)
          .find((c) => ContentBlock.isImage(c.content));
        if (!generation && !old && !image) return false;
        if (key.length > 512 || (!old && this.pictures.size >= 16))
          return !!generation;
        const output = chunk ? undefined : u.rawOutput;
        const raw =
          output && typeof output === "object" && "savedPath" in output
            ? output.savedPath
            : undefined;
        const path =
          typeof raw === "string" && raw.length <= 2048 && raw.startsWith("/")
            ? relative(cwd, raw)
            : raw;
        const status = chunk ? undefined : u.status;
        const item: Picture = {
          kind: "image",
          id: old?.id ?? randomUUID(),
          source:
            old?.source ??
            (generation
              ? "generated"
              : !chunk && u.kind === "read"
                ? "viewed"
                : "attached"),
          status:
            status === undefined
              ? (old?.status ?? "running")
              : status === "failed" || status === "cancelled"
                ? "failed"
                : status === "completed"
                  ? "unavailable"
                  : "running",
          ...(Activity.imagePath(path)
            ? { path }
            : output === undefined && old?.path
              ? { path: old.path }
              : {}),
        };
        this.pictures.set(key, item);
        if (image && ContentBlock.isImage(image.content)) {
          send({
            type: "picture",
            item: { ...item, status: "unavailable" },
            ...pictureContent(image.content, raw),
          });
        } else if (generation || old) emit(item);
        return item.source === "generated";
      }
      default:
        return false;
    }
  }
}
