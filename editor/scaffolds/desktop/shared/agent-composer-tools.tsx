"use client";

import { AgentPicker } from "./composer-agent";
import { useState, type ComponentProps } from "react";
import type { NativeChatPermissionMode } from "@grida/desktop-bridge";
import {
  CheckIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldQuestionMarkIcon,
  ShieldIcon,
  ListChecksIcon,
  FilePenLineIcon,
  EyeIcon,
} from "lucide-react";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";
import { cn } from "@app/ui/lib/utils";
import {
  ComposerActionMenu,
  ComposerToolbarChip,
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
  composerToolbarLabelClassName,
  type ComposerMenuAction,
} from "@/kits/composer";
import {
  ComposerControlSkeleton,
  composerAccessReviewLabel,
} from "./composer-control-skeleton";

const ACCESS_MODES = {
  restricted: {
    label: composerAccessReviewLabel,
    icon: ShieldQuestionMarkIcon,
  },
  approve_for_me: { label: "Auto", icon: ShieldCheckIcon },
  full_access: { label: "Full access", icon: ShieldAlertIcon },
} satisfies Record<
  NativeChatPermissionMode,
  { label: string; icon: typeof ShieldCheckIcon }
>;

const ACCESS_ICONS = {
  restricted: ACCESS_MODES.restricted.icon,
  approve_for_me: ACCESS_MODES.approve_for_me.icon,
  full_access: ACCESS_MODES.full_access.icon,
  read: EyeIcon,
  edits: FilePenLineIcon,
  plan: ListChecksIcon,
  profile: ShieldIcon,
};

function nativeChoices(
  access?: AgentComposerTools.NativeAccess
): AgentComposerTools.Choice[] {
  const choices: AgentComposerTools.Choice[] = [
    {
      id: "restricted",
      kind: "restricted",
      label: ACCESS_MODES.restricted.label,
      description:
        "Reads and edits project files and runs sandboxed commands. You review requests for extra access. You also decide each time Grida asks to create a chat or send a message to another chat.",
      disabled: !access?.available,
      onSelect: () => access?.onChange("restricted"),
    },
  ];
  if (access?.automaticReview)
    choices.push({
      id: "approve_for_me",
      kind: "approve_for_me",
      label: ACCESS_MODES.approve_for_me.label,
      description:
        "The model reviews file reads, supported commands, chat creation and messages to other chats. You decide when it needs help.",
      disabled: !access.available,
      onSelect: () => access.onChange("approve_for_me"),
    });
  choices.push({
    id: "full_access",
    kind: "full_access",
    label: ACCESS_MODES.full_access.label,
    description:
      "Uses the internet and any file your account can access. Commands run without a sandbox or approval prompts. Grida can create and message chats without review.",
    disabled: !access?.available || access.fullAccess === false,
    onSelect: () => access?.onChange("full_access"),
  });
  return choices;
}

/** Composer toolbar presentation; the caller owns actions, intents and state. */
export function AgentComposerTools({
  actions,
  intents = [],
  access,
}: AgentComposerTools.Props) {
  const [accessOpen, setAccessOpen] = useState(false);
  const custom = access && "choices" in access ? access : undefined;
  const native = access && !("choices" in access) ? access : undefined;
  const choices = custom?.choices ?? nativeChoices(native);
  const selectedId = custom?.selected ?? native?.mode ?? "restricted";
  const selected = choices.find((choice) => choice.id === selectedId);
  const kind = selected?.kind ?? native?.mode ?? "restricted";
  const full = kind === "full_access";
  const planChip = kind === "plan" && intents.some(({ id }) => id === "plan");
  const AccessIcon = planChip ? ShieldIcon : ACCESS_ICONS[kind];
  const label = native?.uncertain
    ? "Access unknown"
    : (selected?.label ?? ACCESS_MODES[native?.mode ?? "restricted"].label);
  return (
    <>
      <ComposerActionMenu
        items={actions}
        tooltip={
          actions.length === 1 && actions[0].id === "plan"
            ? "Choose a mode"
            : actions.length === 1 && actions[0].id === "files"
              ? "Add files"
              : "Add files or choose a mode"
        }
      />
      <AgentPicker />
      {access === null || access?.hidden ? null : access?.loading ? (
        <ComposerControlSkeleton kind="access" />
      ) : (
        <Popover
          open={accessOpen}
          onOpenChange={(open) => {
            setAccessOpen(open);
            if (open) native?.onOpen?.();
          }}
        >
          <ComposerToolbarTooltip
            label={
              native?.uncertain ? "Check permissions" : "Change permissions"
            }
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className={cn(
                  composerToolbarButtonClassName,
                  full
                    ? "text-amber-600 hover:text-amber-600"
                    : "text-muted-foreground"
                )}
                aria-label={`Access: ${label}`}
                disabled={access?.busy}
              >
                <AccessIcon className="size-3.5" />
                {!planChip && (
                  <span
                    className={cn(
                      composerToolbarLabelClassName,
                      "max-w-32 truncate"
                    )}
                  >
                    {label}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
          </ComposerToolbarTooltip>
          <PopoverContent
            side="top"
            align="start"
            className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl p-1 text-sm"
          >
            <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
              {native?.staged
                ? "What can the new chat access?"
                : "Access for new messages"}
            </p>
            {choices.map((choice) => {
              const Icon = ACCESS_ICONS[choice.kind];
              const checked = choice.id === selectedId && !native?.uncertain;
              const elevated = choice.kind === "full_access";
              return (
                <button
                  key={choice.id}
                  type="button"
                  aria-pressed={checked}
                  disabled={choice.disabled || access?.busy}
                  onClick={() => {
                    setAccessOpen(false);
                    choice.onSelect();
                  }}
                  className={cn(
                    "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted disabled:cursor-default disabled:opacity-50",
                    elevated && "text-amber-600"
                  )}
                >
                  <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <p>{choice.label}</p>
                    {choice.description && (
                      <p
                        className={cn(
                          "text-xs",
                          !elevated && "text-muted-foreground"
                        )}
                      >
                        {choice.description}
                      </p>
                    )}
                  </div>
                  {checked && (
                    <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                  )}
                </button>
              );
            })}
            {!custom && !native?.available && (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                {native?.staged
                  ? "Full access requires a compatible Desktop build."
                  : "Open a project in a supported Desktop build to choose Full access."}
              </p>
            )}
            {native?.onRetry && native.error && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={native.busy}
                onClick={native.onRetry}
              >
                Check access
              </Button>
            )}
            {native?.error && (
              <p role="status" className="px-2 py-1.5 text-xs text-destructive">
                {native.error}
              </p>
            )}
          </PopoverContent>
        </Popover>
      )}
      {intents.map(({ id, ...intent }) => (
        <ComposerToolbarChip key={id} {...intent} />
      ))}
    </>
  );
}

export namespace AgentComposerTools {
  export type Intent = Readonly<
    ComponentProps<typeof ComposerToolbarChip> & { id: string }
  >;
  export type Choice = Readonly<{
    id: string;
    kind: keyof typeof ACCESS_ICONS;
    label: string;
    description?: string;
    disabled?: boolean;
    onSelect(): void;
  }>;
  export type SessionAccess = Readonly<{
    choices: readonly Choice[];
    selected: string;
    busy: boolean;
    hidden?: boolean;
    loading?: boolean;
  }>;
  export type NativeAccess = Readonly<{
    mode: NativeChatPermissionMode;
    hidden?: boolean;
    automaticReview?: boolean;
    fullAccess?: boolean;
    available: boolean;
    loading?: boolean;
    staged?: boolean;
    uncertain?: boolean;
    onOpen?(): void;
    onRetry?(): void;
    busy: boolean;
    error?: string | null;
    onChange(mode: NativeChatPermissionMode): void;
  }>;
  export type Props = Readonly<{
    actions: readonly ComposerMenuAction[];
    /** Null when the surface has no permission control. */
    access?: null | NativeAccess | SessionAccess;
    intents?: readonly Intent[];
  }>;
}
