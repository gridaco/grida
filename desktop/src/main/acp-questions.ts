import { randomUUID } from "node:crypto";
import {
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent, AcpQuestion } from "../acp-contract";

export type QuestionEvent =
  | { type: "question"; question: AcpQuestion }
  | { type: "questionClosed"; id: string; answers?: string[][] };

type Field = {
  key: string;
  custom?: string;
  otherChoice?: string;
  spec: AcpQuestion["questions"][number];
};
type Pending = {
  sessionId: string;
  tool?: string;
  owner?: AcpQuestion["owner"];
  fields: Field[];
  finish: (response: CreateElicitationResponse, answers?: string[][]) => void;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !!value.trim();
}

const other = "None of the above";
function choices(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 20) return;
  const labels = new Set<string>();
  const options = [];
  for (const item of value) {
    const option = record(item);
    const label = option?.const;
    if (!text(label) || option?.title !== label || labels.has(label)) return;
    labels.add(label);
    options.push({
      label,
      ...(text(option.description) && { description: option.description }),
    });
  }
  return options;
}

// Only the two built-in question tools are supported. Never treat an arbitrary
// MCP form (including sign-in, secret or URL elicitations) as a chat question.
function claudeFields(properties: Record<string, unknown>, message: string) {
  const count = Object.keys(properties).length / 2;
  if (!Number.isInteger(count)) return;
  const fields: Field[] = [];
  for (let i = 0; i < count; i++) {
    const key = "question_" + i;
    const custom = key + "_custom";
    const field = record(properties[key]);
    const companion = record(properties[custom]);
    if (!field || companion?.type !== "string" || companion.title !== "Other")
      return;
    const question = count === 1 ? message : field.description;
    const multi = field.type === "array";
    const options = choices(
      multi
        ? record(field.items)?.anyOf
        : field.type === "string"
          ? field.oneOf
          : undefined
    );
    if (!text(question) || !options) return;
    fields.push({
      key,
      custom,
      spec: {
        question,
        options,
        multi_select: multi,
        ...(text(field.title) && { header: field.title }),
      },
    });
  }
  return fields;
}

function codexFields(properties: Record<string, unknown>) {
  const notes = new Map<string, string>();
  const fields: Field[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    const field = record(raw);
    const meta = record(record(field?._meta)?.codex);
    if (
      !text(key) ||
      key in Object.prototype ||
      field?.type !== "string" ||
      meta?.isSecret !== false
    )
      return;
    if (meta.role === "user_note") {
      if (!text(meta.questionId) || notes.has(meta.questionId)) return;
      notes.set(meta.questionId, key);
    } else {
      if (typeof meta.isOther !== "boolean" || !text(field.title)) return;
      const options = choices(field.oneOf);
      if (field.oneOf !== undefined && !options) return;
      const allowCustom = !options || meta.isOther;
      const filtered = meta.isOther
        ? options?.filter((o) => o.label !== other)
        : options;
      if (filtered && !filtered.length) return;
      fields.push({
        key,
        spec: {
          question: field.title,
          ...(text(field.description) && { header: field.description }),
          options: filtered,
          allowCustom,
        },
      });
    }
  }
  for (const field of fields) {
    if (field.spec.allowCustom && field.spec.options) {
      field.custom = notes.get(field.key);
      field.otherChoice = other;
      if (!field.custom) return;
      notes.delete(field.key);
    }
  }
  if (!notes.size) return fields;
}

function response(
  fields: Field[],
  answers: string[][]
): CreateElicitationResponse | undefined {
  if (!Array.isArray(answers) || answers.length !== fields.length) return;
  const content: Record<string, string | string[]> = {};
  for (const [i, { key, custom, otherChoice, spec }] of fields.entries()) {
    const values = answers[i];
    if (
      !Array.isArray(values) ||
      values.length > (spec.multi_select ? 20 : 1) ||
      !Array.from(values).every(text) ||
      new Set(values).size !== values.length
    )
      return;
    if (!values.length) continue;
    if (
      spec.options &&
      values.some((v) => !spec.options?.some((o) => o.label === v))
    ) {
      if (!custom || values.length !== 1) return;
      if (otherChoice) content[key] = otherChoice;
      content[custom] = values[0];
    } else content[key] = spec.multi_select ? values : values[0];
  }
  return Object.keys(content).length
    ? { action: "accept", content }
    : { action: "decline" };
}

function toolKey(sessionId: string, toolCallId: string) {
  return JSON.stringify([sessionId, toolCallId]);
}

export class AcpQuestions {
  private readonly tools = new Set<string>();
  private readonly pending = new Map<string, Pending>();

  /** Consume the built-in question's own tool lifecycle so the survey and
   * its receipt are the only visible rows for this interaction. */
  observe(sessionId: string, update: SessionUpdate): boolean {
    if (!SessionUpdate.isToolCallUpdate(update)) return false;
    if (!text(update.toolCallId)) return false;
    const tool = toolKey(sessionId, update.toolCallId);
    const question = update.name === "AskUserQuestion" || this.tools.has(tool);
    if (
      update.status === "completed" ||
      update.status === "failed" ||
      update.status === "cancelled"
    ) {
      this.tools.delete(tool);
      for (const pending of this.pending.values())
        if (pending.tool === tool) pending.finish({ action: "cancel" });
    } else if (update.name === "AskUserQuestion" && this.tools.size < 32)
      this.tools.add(tool);
    return question;
  }

  ask(
    agent: AcpAgent,
    request: CreateElicitationRequest,
    signal: AbortSignal,
    emit: (event: QuestionEvent) => void,
    owner?: AcpQuestion["owner"]
  ): CreateElicitationResponse | Promise<CreateElicitationResponse> {
    if (
      signal.aborted ||
      this.pending.size >= 8 ||
      request.mode !== "form" ||
      !("sessionId" in request) ||
      !text(request.sessionId) ||
      !("requestedSchema" in request)
    )
      return { action: "cancel" };
    if (
      "toolCallId" in request &&
      request.toolCallId != null &&
      !text(request.toolCallId)
    )
      return { action: "decline" };
    const sessionId = request.sessionId;
    const tool =
      "toolCallId" in request && typeof request.toolCallId === "string"
        ? toolKey(sessionId, request.toolCallId)
        : undefined;
    const schema = record(request.requestedSchema);
    const properties = record(schema?.properties);
    if (
      schema?.type !== "object" ||
      !properties ||
      Object.keys(properties).length > 16
    )
      return { action: "decline" };
    const codex = record(request._meta?.codex);
    const fields =
      agent === "claude"
        ? tool && this.tools.has(tool)
          ? claudeFields(properties, request.message)
          : undefined
        : (tool &&
              codex &&
              request.message === "Codex needs your input to continue.") ||
            codex?.delivery === "async"
          ? codexFields(properties)
          : undefined;
    if (
      !fields?.length ||
      fields.length > 8 ||
      (tool && Array.from(this.pending.values()).some((p) => p.tool === tool))
    )
      return { action: "decline" };
    return new Promise((resolve) => {
      const id = randomUUID();
      const abort = () => finish({ action: "cancel" });
      const finish: Pending["finish"] = (result, answers) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", abort);
        resolve(result);
        emit({ type: "questionClosed", id, answers });
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { sessionId, tool, owner, fields, finish });
      emit({
        type: "question",
        question: { id, owner, questions: fields.map((f) => f.spec) },
      });
    });
  }

  answer(
    id: string,
    answers: string[][],
    ownerOf: (sessionId: string) => AcpQuestion["owner"]
  ) {
    const pending = this.pending.get(id);
    if (!pending) return false;
    if (pending.owner && pending.owner.id !== ownerOf(pending.sessionId)?.id) {
      pending.finish({ action: "cancel" });
      return false;
    }
    const result = response(pending.fields, answers);
    if (!result) return false;
    pending.finish(result, answers);
    return true;
  }

  cancel() {
    this.tools.clear();
    for (const pending of this.pending.values())
      pending.finish({ action: "cancel" });
  }
}
