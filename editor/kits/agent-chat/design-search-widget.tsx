/**
 * Transcript record for `design_search` (the gather+curate step). The live pick
 * interaction is pinned above the composer by the chat surface; here we render
 * only the passive record: the pending state or the accepted Library references.
 */

import { getToolName } from "ai";
import { Loader2Icon } from "lucide-react";
import { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";
import { LibraryReferenceDisplay } from "@/lib/agent-chat/library-reference-display";
import type { ToolCallEntry } from "@/lib/agent-chat/types";
import { LibraryReferenceCard } from "./library-reference-card";

export function isDesignSearchEntry(entry: ToolCallEntry): boolean {
  return getToolName(entry) === chat_vocabulary.TOOL_NAMES.design_search;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export function DesignSearchContent({ entry }: { entry: ToolCallEntry }) {
  const initialQuery = chat_vocabulary.initialSearchQuery(
    "input" in entry ? entry.input : undefined
  );

  // Pending — the picker above the composer is handling it.
  if (entry.state === "input-streaming" || entry.state === "input-available") {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" />
        <span>
          Gathering references
          {initialQuery ? `, starting with “${initialQuery}”` : ""} — pick
          above.
        </span>
      </div>
    );
  }

  // A real failure (e.g. the headless-host refusal) must read as an error, not
  // be collapsed into the "no references picked" skip message below.
  if (entry.errorText) {
    return (
      <p className="py-2 text-xs text-destructive">{String(entry.errorText)}</p>
    );
  }

  const output = asRecord("output" in entry ? entry.output : undefined);
  const picked = LibraryReferenceDisplay.read(output.picked);
  // Version-one receipts identify the asset but carry no preview descriptor.
  const count =
    picked.length ||
    (output.status === "selected" && typeof output.id === "string" ? 1 : 0);
  if (count === 0) {
    return (
      <p className="py-2 text-xs text-muted-foreground">
        No references picked.
      </p>
    );
  }

  return (
    <div className="py-1">
      <p className="mb-1.5 text-xs text-muted-foreground">
        Picked {count} reference{count === 1 ? "" : "s"}
      </p>
      {picked.length > 0 && (
        <ul aria-label="Library references" className="flex flex-wrap gap-1.5">
          {picked.map((reference) => (
            <li key={reference.id} className="max-w-full min-w-0">
              <LibraryReferenceCard reference={reference} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
