import type {
  NativeChatProfileCatalog,
  NativeChatProfileChoice,
} from "@grida/desktop-bridge";

export namespace ChatGptSubscriptionRecovery {
  export type Progress = "signingIn" | "checking";
  export type Issue =
    | Exclude<NativeChatProfileCatalog["subscriptionIssue"], undefined>
    | "unverifiedAccount"
    | "modelNotOffered";

  export type Notice = Readonly<{
    kind: Progress | Issue;
    currentProfileId?: string;
  }>;

  export function isSubscription(choice?: NativeChatProfileChoice): boolean {
    return (
      !!choice?.subscriptionModelId ||
      choice?.connection === "ChatGPT Subscription"
    );
  }

  export function forChoice(
    profiles: NativeChatProfileCatalog | null,
    profileId: string | null | undefined,
    progress?: Progress,
    available?: boolean
  ): Notice | undefined {
    const saved = profiles?.saved.find(({ id }) => id === profileId);
    const offered = profiles?.choices.find(({ id }) => id === profileId);
    if (!isSubscription(saved ?? offered)) return;
    if (progress) return { kind: progress };
    if (available !== false && (saved?.available || offered)) return;
    if (saved?.subscriptionIssue)
      return {
        kind: saved.subscriptionIssue,
        currentProfileId: saved.currentSubscriptionProfileId,
      };
    if (profiles?.subscriptionIssue)
      return { kind: profiles.subscriptionIssue };
    return { kind: "unavailable" };
  }

  export function needsSignIn(notice: Notice | undefined): boolean {
    return (
      notice?.kind === "disconnected" ||
      notice?.kind === "reauthenticationRequired"
    );
  }

  /** Keep exact known model metadata while Main has no current offer. */
  export function retainChoice(
    profiles: NativeChatProfileCatalog | null,
    profileId: string | null | undefined,
    previous: NativeChatProfileChoice | undefined
  ): NativeChatProfileCatalog | null {
    if (
      !profileId ||
      !previous ||
      profiles?.choices.some(({ id }) => id === profileId)
    )
      return profiles;
    const saved = profiles?.saved.find(({ id }) => id === profileId);
    if (saved && (isSubscription(saved) || !isSubscription(previous)))
      return profiles;
    const replacement =
      previous.subscriptionModelId &&
      profiles?.choices.find(
        ({ subscriptionModelId }) =>
          subscriptionModelId === previous.subscriptionModelId
      );
    return {
      ...(profiles ?? { active: null, choices: [], saved: [] }),
      saved: [
        ...(profiles?.saved ?? []).filter(({ id }) => id !== profileId),
        {
          ...previous,
          available: false,
          subscriptionIssue: replacement
            ? "unverifiedAccount"
            : isSubscription(previous)
              ? profiles?.subscriptionIssue
              : undefined,
          currentSubscriptionProfileId: replacement
            ? replacement.id
            : undefined,
        },
      ],
    };
  }
}
