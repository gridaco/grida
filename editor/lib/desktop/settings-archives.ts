import type {
  DesktopArchivedChat,
  DesktopBridge,
  NativeChatLifecycleOutcome,
} from "@grida/desktop-bridge";

/** Archived-chat metadata and restoration without selecting or loading a chat. */
export namespace SettingsArchives {
  type Native = NonNullable<DesktopBridge["archives"]>;
  export type State = Readonly<{
    supported: boolean;
    loading: boolean;
    entries: readonly DesktopArchivedChat[];
    nextCursor: string | null;
    restoring: string | null;
    deleting: string | null;
    restoreFailures?: NativeChatLifecycleOutcome["failed"];
    unavailableWorkspaces: readonly string[];
    error: string | null;
  }>;

  export class Controller {
    private state: State = {
      supported: false,
      loading: true,
      entries: [],
      nextCursor: null,
      restoring: null,
      deleting: null,
      unavailableWorkspaces: [],
      error: null,
    };
    private listeners = new Set<() => void>();
    private pending = false;
    private dirty = false;
    private uncertainDeletion: DesktopArchivedChat | undefined;
    constructor(private readonly native: () => Native | undefined) {}
    readonly read = (): State => this.state;
    readonly subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    };
    readonly refresh = async (): Promise<void> => {
      await this.list(null);
    };
    readonly invalidate = (): void => {
      if (this.pending) {
        this.dirty = true;
        return;
      }
      void this.refresh();
    };
    readonly more = async (): Promise<void> => {
      if (this.state.nextCursor) await this.list(this.state.nextCursor);
    };
    get canDelete(): boolean {
      return !!this.native()?.deleteSavedChat;
    }
    async unarchive(id: string): Promise<boolean> {
      if (this.pending || this.uncertainDeletion?.id === id) return false;
      const api = this.native();
      const entry = this.state.entries.find((entry) => entry.id === id);
      if (!api || !entry) return false;
      this.pending = true;
      this.publish({ restoring: id, restoreFailures: undefined, error: null });
      try {
        const result = await api.unarchive(entry.id, entry.revision);
        this.publish({
          entries: this.state.entries.filter((entry) => entry.id !== id),
          restoreFailures: result?.failed,
        });
        return true;
      } catch (error) {
        this.publish({
          error:
            unavailableMessage(error) ??
            "Couldn't unarchive this chat. Refresh the list and try again.",
        });
        return false;
      } finally {
        this.publish({ restoring: null });
        this.finish();
      }
    }
    async deleteSavedChat(id: string): Promise<boolean> {
      if (this.pending) return false;
      const api = this.native();
      const entry = this.state.entries.find((entry) => entry.id === id);
      if (!api?.deleteSavedChat || !entry) return false;
      this.pending = true;
      this.publish({ deleting: id, error: null });
      try {
        if (!(await api.deleteSavedChat(entry.id, entry.revision)))
          return false;
        this.uncertainDeletion = undefined;
        this.publish({
          entries: this.state.entries.filter((row) => row.id !== id),
        });
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        this.uncertainDeletion = message.includes("deletion_unverified")
          ? entry
          : undefined;
        this.publish({
          error: this.uncertainDeletion
            ? "Couldn't confirm deletion. Choose Permanently delete again to check the same request."
            : deletionMessage(message),
        });
        return false;
      } finally {
        this.publish({ deleting: null });
        this.finish();
      }
    }
    private async list(cursor: string | null): Promise<void> {
      if (this.pending) return;
      const api = this.native();
      if (!api) {
        this.publish({ supported: false, loading: false });
        return;
      }
      this.pending = true;
      this.publish({ supported: true, loading: true, error: null });
      try {
        const page = await api.list(cursor);
        const entries = cursor
          ? [...this.state.entries, ...page.entries]
          : page.entries;
        const uncertain = this.uncertainDeletion;
        this.publish({
          entries: Array.from(
            new Map(
              [...(uncertain ? [uncertain] : []), ...entries].map((entry) => [
                entry.id,
                entry,
              ])
            ).values()
          ),
          nextCursor: page.nextCursor,
          unavailableWorkspaces: cursor
            ? [
                ...new Set([
                  ...this.state.unavailableWorkspaces,
                  ...(page.unavailableWorkspaces ?? []),
                ]),
              ]
            : (page.unavailableWorkspaces ?? []),
        });
      } catch (error) {
        this.publish({
          error:
            unavailableMessage(error) ??
            "Couldn't load archived chats. Try refreshing the list.",
        });
      } finally {
        this.publish({ loading: false });
        this.finish();
      }
    }
    private finish(): void {
      this.pending = false;
      if (this.dirty) {
        this.dirty = false;
        void this.refresh();
      }
    }
    private publish(patch: Partial<State>): void {
      this.state = { ...this.state, ...patch };
      for (const listener of this.listeners) listener();
    }
  }

  function deletionMessage(error: string): string {
    if (error.includes("requires_idle") || error.includes("work_unresolved"))
      return "This chat or a spawned chat still has running, paused, or queued work.";
    if (error.includes("session_goal_exists"))
      return "Finish or clear the Goal before deleting this chat.";
    if (error.includes("revision_changed") || error.includes("archive_handle"))
      return "This chat changed. Refresh the list and review it before deleting.";
    return "Couldn't delete this chat. Try again.";
  }

  /** Electron prefixes native rejection messages; match only known safe codes. */
  function unavailableMessage(error: unknown): string | null {
    const message = error instanceof Error ? error.message : "";
    if (
      /No handler registered for ['"]grida:archives:(list|unarchive)['"]/.test(
        message
      )
    ) {
      return "Restart Desktop to load archived-chat support. Refreshing this page won't update the native app.";
    }
    if (message.includes("native_archive_unavailable")) {
      return "Archived chats aren't available in this Desktop session. Restart Desktop and try again.";
    }
    if (message.includes("native_archive_settings_required")) {
      return "Archived chats couldn't be accessed from this Settings window. Restart Desktop and try again.";
    }
    return null;
  }
}
