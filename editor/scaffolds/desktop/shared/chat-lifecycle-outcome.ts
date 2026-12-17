import type { NativeChatLifecycleOutcome } from "@grida/desktop-bridge";

export function lifecycleFailures(
  failed: NativeChatLifecycleOutcome["failed"],
  action: "archived" | "restored"
): string | undefined {
  if (!failed?.length) return;
  const ids = failed.slice(0, 3).map(({ sessionId }) => sessionId);
  const remaining = failed.length - ids.length;
  const chats = remaining
    ? `${ids.join(", ")} and ${remaining} more`
    : ids.join(", ");
  return failed.length === 1
    ? `A spawned chat couldn't be ${action} (${chats}).`
    : `${failed.length} spawned chats couldn't be ${action} (${chats}).`;
}
