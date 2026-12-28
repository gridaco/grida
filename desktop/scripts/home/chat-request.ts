// GRIDA-SEC-004 — stage only the choices Main saw for this account and folder.
import {
  AcpAccessMode,
  AcpSettings,
  type AcpAgent,
  type AcpHomePreview,
} from "../../src/acp-contract";
import type { HomeChat } from "../../src/main/acp-workspace";
import { isBundledRendererUrl } from "../../src/main/bundled-renderer-origin";

export function projectId(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    !isBundledRendererUrl(url) ||
    url.pathname !== "/desktop/workspace" ||
    url.searchParams.has("chat-window")
  )
    return;
  const ids = url.searchParams.getAll("id");
  if (ids.length === 1 && /^[a-f0-9]{16}$/.test(ids[0])) return ids[0];
}

export function isHome(raw: string) {
  const url = URL.parse(raw);
  return (
    !!url &&
    isBundledRendererUrl(url) &&
    ["/desktop", "/desktop/welcome"].includes(url.pathname)
  );
}

export function localAgent(value: unknown): AcpAgent {
  if (value !== "claude" && value !== "codex") throw new Error("Invalid agent");
  return value;
}

export function chatRequest(
  agent: AcpAgent,
  text: unknown,
  changes: unknown = {},
  preview?: AcpHomePreview
): HomeChat {
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text) > 65536 ||
    /^\/fork(?:\s|$)/i.test(text.trimStart())
  )
    throw new Error("Invalid first message");
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    throw new Error("Invalid choices");
  const { keys } = AcpSettings;
  if (Object.keys(changes).some((key) => !keys.some((k) => k === key)))
    throw new Error("Invalid choices");
  const choices: Exclude<HomeChat, "grida">["choices"] = [];
  for (const type of keys) {
    if (!Object.hasOwn(changes, type)) continue;
    const value = (changes as Record<string, unknown>)[type];
    let id: string;
    if (type === "mode") {
      if (typeof value === "string") id = value;
      else if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        "id" in value &&
        typeof value.id === "string" &&
        "confirmed" in value &&
        value.confirmed === true &&
        Object.keys(value).length === 2
      )
        id = value.id;
      else throw new Error("Invalid access choice");
      if (!AcpAccessMode.home(agent, id, typeof value !== "string"))
        throw new Error("Review your access choice before sending.");
    } else if (AcpSettings.isToggle(type)) {
      const toggle = AcpSettings.toggles[type];
      if (agent !== toggle.agent || typeof value !== "boolean")
        throw new Error("Invalid choice");
      id = value ? toggle.on : toggle.off;
    } else if (typeof value === "string") id = value;
    else throw new Error("Invalid choice");
    const selected = preview?.[AcpSettings.field(type)]?.options.find(
      (option) => option.id === id
    );
    if (!selected) throw new Error("Review your choices before sending.");
    choices.push({ type, selected });
  }
  return { agent, text, choices };
}
