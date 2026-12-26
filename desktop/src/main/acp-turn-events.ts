// GRIDA-SEC-004 — Project protocol updates into bounded, display-only facts.
import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import type {
  SessionUpdate,
  PlanEntry,
} from "@agentclientprotocol/sdk/unstable";
import { TranscriptActivity as Activity } from "../../../editor/lib/agent-chat/transcript-activity";

type Picture = Extract<Activity.Item, { kind: "image" }>;
export type TurnEvent =
  | { type: "activity"; item: Activity.Item }
  | { type: "tokens"; usage: Activity.Usage }
  | { type: "picture"; item: Picture; data: string; mime: string };

function tasks(entries: PlanEntry[]) {
  return entries
    .slice(0, 64)
    .map(({ content, status }) => ({ text: content.slice(0, 512), status }));
}

/** One live turn only. Remote IDs do not become persisted IDs. Protocol
 * details and private thought / compaction contents stop here. */
export class AcpTurnEvents {
  private ids = new Map<string, string>();
  private pictures = new Map<string, Picture>();
  private usage: Activity.Usage = { total: 0 };
  private thinking = false;
  reset() {
    this.ids.clear();
    this.pictures.clear();
    this.usage = { total: 0 };
    this.thinking = false;
  }
  private id(key: string) {
    const prior = this.ids.get(key);
    if (prior) return prior;
    const id = randomUUID();
    if (this.ids.size < 512 && key.length <= 1024) this.ids.set(key, id);
    return id;
  }
  consume(u: SessionUpdate, cwd: string, send: (event: TurnEvent) => void) {
    const emit = (item: Activity.Item) => send({ type: "activity", item });
    if (u.sessionUpdate === "agent_thought_chunk") {
      if (!this.thinking) emit({ id: randomUUID(), kind: "thinking" });
      this.thinking = true;
      return true;
    }
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        this.thinking = false;
        if (u.content.type !== "image") return false;
        send({
          type: "picture",
          item: {
            id: randomUUID(),
            kind: "image",
            source: "attached",
            status: "unavailable",
          },
          data: u.content.data,
          mime: u.content.mimeType,
        });
        return true;
      }
      case "plan":
        emit({ kind: "plan", id: this.id("legacy"), tasks: tasks(u.entries) });
        return true;
      case "plan_update": {
        const p = u.plan;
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
      case "tool_call":
      case "tool_call_update": {
        this.thinking = false;
        const key = u.toolCallId;
        const old = this.pictures.get(key);
        const generation =
          u.title === "Image generation" || u.name === "image_generation";
        const image = u.content?.find(
          (c) => c.type === "content" && c.content.type === "image"
        );
        if (!generation && !old && !image) return false;
        if (key.length > 512 || (!old && this.pictures.size >= 16))
          return !!generation;
        const output = u.rawOutput;
        const raw =
          output && typeof output === "object" && "savedPath" in output
            ? output.savedPath
            : undefined;
        const path =
          typeof raw === "string" && raw.length <= 2048 && raw.startsWith("/")
            ? relative(cwd, raw)
            : raw;
        const item: Picture = {
          kind: "image",
          id: old?.id ?? randomUUID(),
          source:
            old?.source ??
            (generation
              ? "generated"
              : u.kind === "read"
                ? "viewed"
                : "attached"),
          status:
            u.status === "failed"
              ? "failed"
              : u.status === "completed"
                ? "unavailable"
                : "running",
          ...(Activity.imagePath(path)
            ? { path }
            : old?.path
              ? { path: old.path }
              : {}),
        };
        this.pictures.set(key, item);
        if (image?.type === "content" && image.content.type === "image") {
          send({
            type: "picture",
            item: { ...item, status: "unavailable" },
            data: image.content.data,
            mime: image.content.mimeType,
          });
        } else if (generation || old) emit(item);
        return item.source === "generated";
      }
      default:
        return false;
    }
  }
}
