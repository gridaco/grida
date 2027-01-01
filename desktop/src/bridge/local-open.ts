export type LocalOpenFailure = Readonly<{
  kind: "missing" | "unavailable" | "replaced" | "invalid";
  reason?: "missing-timeline" | "destination-exists" | "example-unavailable";
  /** Display name only. Native paths and exception messages stay with the owner. */
  name?: string;
  /** The stale entry has already been removed from the persistent recent list. */
  recentRemoved?: boolean;
}>;

export type LocalOpenOutcome<Destination> =
  | Readonly<{ kind: "opened"; destination: Destination }>
  | Readonly<{ kind: "cancelled" }>
  | LocalOpenFailure;

export function localOpenFailureMessage(
  failure: LocalOpenFailure,
  subject: "file" | "folder" | "project" | "video project" | "canvas",
  action: "open" | "create" = "open"
): string {
  if (failure.reason === "destination-exists")
    return "That destination already exists. Choose a new folder name.";
  if (failure.reason === "example-unavailable")
    return "Couldn’t install the example. Try again.";
  const item = failure.name ? `“${failure.name}”` : `the ${subject}`;
  switch (failure.kind) {
    case "missing":
      return `Couldn’t find ${item}.${failure.recentRemoved ? " Removed from Recents." : ""}`;
    case "replaced":
      return failure.name
        ? `“${failure.name}” has changed. Select it again to open it.`
        : `This ${subject} has changed. Select it again to open it.`;
    case "invalid":
      if (failure.reason === "missing-timeline")
        return `${failure.name ? item : "This video project"} is missing its timeline. Restore it or choose another project.`;
      return `Couldn’t ${action} ${item}. ${action === "create" ? "Choose a different folder." : `Choose a valid ${subject}.`}`;
    case "unavailable":
      return `Couldn’t ${action} ${item}. Try again.`;
  }
}
