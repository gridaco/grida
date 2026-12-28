import { ToolReport } from "./tool-report";

/** Read-only, per-turn activity. All identifiers are presentation IDs issued
 * by the host. A saved child has no authority over a live session. */
export type ChildActivity = Readonly<{
  id: string;
  name: string;
  parentId?: string;
  parentName?: string;
  assignment?: string;
  status: "running" | "completed" | "cancelled" | "failed" | "uncertain";
  waiting?: true;
  text: string;
  tools: readonly ChildActivity.Tool[];
  truncated?: true;
}>;

export namespace ChildActivity {
  export type Tool = Readonly<{
    id: string;
    title: string;
    status: "running" | "completed" | "failed" | "uncertain";
    textOffset?: number;
  }>;

  export const limits = {
    name: 80,
    assignment: 240,
    text: 16_384,
    tools: 64,
    children: 32,
  } as const;

  const localId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  const fields = new Set([
    "id",
    "name",
    "parentId",
    "parentName",
    "assignment",
    "status",
    "waiting",
    "text",
    "tools",
    "truncated",
  ]);
  const toolFields = new Set(["id", "title", "status", "textOffset"]);
  const statuses = new Set(["running", "completed", "failed", "uncertain"]);

  function id(value: unknown): value is string {
    return typeof value === "string" && localId.test(value);
  }

  export function label(value: unknown, limit: number) {
    const line = ToolReport.text(value, limit);
    return line && !/[\r\n\t]/.test(line) ? line : undefined;
  }

  /** Reject extra fields such as raw tool parameters on transcript restore. */
  export function valid(value: unknown): value is ChildActivity {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const row = value as Partial<ChildActivity>;
    if (
      !Object.keys(row).every((key) => fields.has(key)) ||
      !id(row.id) ||
      !label(row.name, limits.name) ||
      (row.parentId === undefined
        ? row.parentName !== undefined
        : !id(row.parentId) ||
          row.parentId === row.id ||
          !label(row.parentName, limits.name)) ||
      (row.assignment !== undefined &&
        !label(row.assignment, limits.assignment)) ||
      !row.status ||
      (!statuses.has(row.status) && row.status !== "cancelled") ||
      (row.waiting !== undefined &&
        (row.waiting !== true || row.status !== "running")) ||
      (row.truncated !== undefined && row.truncated !== true) ||
      typeof row.text !== "string" ||
      row.text.length > limits.text ||
      !Array.isArray(row.tools) ||
      row.tools.length > limits.tools
    )
      return false;

    const seen = new Set<string>();
    let position = 0;
    for (const tool of row.tools) {
      if (
        !tool ||
        typeof tool !== "object" ||
        Array.isArray(tool) ||
        !Object.keys(tool).every((key) => toolFields.has(key)) ||
        !id(tool.id) ||
        seen.has(tool.id) ||
        !label(tool.title, limits.name) ||
        !statuses.has(tool.status)
      )
        return false;
      seen.add(tool.id);
      if (tool.textOffset !== undefined) {
        if (
          !Number.isSafeInteger(tool.textOffset) ||
          tool.textOffset < position ||
          tool.textOffset > row.text.length
        )
          return false;
        position = tool.textOffset;
      }
    }
    return true;
  }
}
