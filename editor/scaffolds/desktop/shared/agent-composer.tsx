"use client";

import type { ComponentProps, ReactNode, RefObject } from "react";
import { NATIVE_CHAT_MAX_ATTACHMENTS } from "@grida/desktop-bridge";
import {
  GoalIcon,
  ImageIcon,
  LibraryIcon,
  ListChecksIcon,
  PaperclipIcon,
} from "lucide-react";
import {
  AgentComposerInput,
  type AgentComposerDraft,
  type AgentComposerInputProps,
  type ComposerCommandAction,
} from "./agent-composer-input";
import { AgentComposerTools } from "./agent-composer-tools";
import { ComposerVoice } from "./composer-voice";
import { ContextMeter } from "./context-meter";
import { NativeModelPicker } from "../workbench/native-chat-controls";
import { ChatGptRecoveryNotice } from "./chatgpt-recovery-notice";
import type { ComposerMenuAction } from "@/kits/composer";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import * as chatgptSubscription from "@/lib/desktop/chatgpt-subscription";
import { toast } from "sonner";

/** Grida's commands, model selection and account recovery. */
export function AgentComposer({
  actions,
  commands,
  noticePlacement = "above",
  model,
  access,
  intents = [],
  ...input
}: AgentComposer.Props) {
  const chatgpt = model.subscription && getDesktopBridge()?.chatgpt;
  const subscription = chatgpt && {
    ...model.subscription,
    onReconnect: () => {
      void chatgptSubscription.connect().catch(() => {
        toast.error("Couldn’t sign in to ChatGPT. Try again.");
      });
    },
    onCancel: () => {
      void chatgptSubscription.cancel().catch(() => {
        toast.error("Couldn’t cancel ChatGPT sign-in. Try again.");
      });
    },
  };
  const subscriptionFeedback = subscription || model.subscription;

  const notice = (subscriptionFeedback?.notice ||
    subscriptionFeedback?.reconnected) && (
    <div className="px-1 pb-1">
      <ChatGptRecoveryNotice
        {...subscriptionFeedback}
        disabled={model.busy}
        onRetry={model.onRefresh}
      />
    </div>
  );
  return (
    <>
      {noticePlacement === "above" && notice}
      <AgentComposerLayout
        {...input}
        commandActions={commands.map((command) => ({
          ...command,
          title: command.id,
          description: COMMAND_DESCRIPTIONS[command.id],
          standalone: true,
        }))}
        onCommandSelect={(selected) => {
          const command = commands.find(
            (candidate) => candidate.id === selected.id
          );
          if (!command || !IMMEDIATE_COMMANDS.has(command.id)) return false;
          void Promise.resolve(command.run()).catch(() => {});
          return true;
        }}
        actions={actions}
        access={access}
        intents={intents}
        modelPicker={
          <NativeModelPicker {...model} subscription={subscriptionFeedback} />
        }
      />
      {noticePlacement === "below" && notice}
    </>
  );
}

/** Local agents receive project paths. Raw attachments, library imports and
 * Grida's goal loop have no equivalent in the local prompt contract. */
export function LocalAgentComposer({
  actions,
  ...props
}: Omit<LayoutProps, "actions"> & {
  actions: Pick<AgentComposer.Actions, "files" | "plan">;
}) {
  return (
    <AgentComposerLayout
      {...props}
      actions={{ ...actions, image: null, library: null, goal: null }}
    />
  );
}

export namespace LocalAgentComposer {
  export function explainFiles() {
    toast.info("Use + → Files or @ to add files from this project.");
  }

  /** The host checks ownership again after the system picker returns. */
  export async function pickFiles(
    draft: RefObject<AgentComposerDraft | null>,
    pick: () => Promise<string[]>,
    isCurrent: () => boolean
  ) {
    try {
      const paths = await pick();
      if (!isCurrent()) return;
      const references = paths.map((path) => ({ kind: "file" as const, path }));
      if (!paths.length) draft.current?.focus();
      else if (!draft.current?.appendWorkspaceMentions?.(references))
        toast.error("Couldn’t add the selected files to this draft.");
    } catch {
      if (!isCurrent()) return;
      toast.error(
        `Choose up to ${NATIVE_CHAT_MAX_ATTACHMENTS} available files in this project.`
      );
      draft.current?.focus();
    }
  }
}

type LayoutProps = Omit<
  AgentComposerInputProps,
  "toolbarStart" | "toolbarEnd" | "voiceDictation"
> &
  Pick<
    AgentComposer.Props,
    "actions" | "access" | "intents" | "meter" | "onAttachmentTransfer"
  > & {
    modelPicker: ReactNode;
  };

/** All Desktop surfaces enter here through their agent adapter. */
function AgentComposerLayout({
  actions,
  access,
  intents,
  meter,
  modelPicker,
  ...input
}: LayoutProps) {
  return (
    <AgentComposerInput
      {...input}
      voiceDictation={ComposerVoice.desktopHost}
      toolbarStart={
        <AgentComposerActions
          actions={actions}
          access={access}
          intents={intents}
        />
      }
      toolbarEnd={
        <>
          {meter && <ContextMeter {...meter} />}
          {modelPicker}
        </>
      }
    />
  );
}

function AgentComposerActions({
  actions,
  access,
  intents = [],
}: Pick<AgentComposer.Props, "actions" | "access" | "intents">) {
  const slots = {
    files: actions.files && {
      title: "Files",
      icon: <PaperclipIcon />,
      ...actions.files,
    },
    image: actions.image && {
      title: "Image",
      icon: <ImageIcon />,
      ...actions.image,
    },
    library: actions.library && {
      title: "Library",
      icon: <LibraryIcon />,
      ...actions.library,
    },
    goal:
      actions.goal && actions.goal.offered !== false
        ? {
            title: "Goal",
            description: "Set a goal to keep pursuing",
            icon: <GoalIcon />,
            disabled: actions.goal.disabled || actions.goal.active,
            onSelect: () => actions.goal?.onChange(true),
          }
        : null,
    plan:
      actions.plan && actions.plan.offered !== false
        ? {
            title: "Plan mode",
            description: actions.plan.active
              ? "Turn plan mode off"
              : "Turn plan mode on",
            icon: <ListChecksIcon />,
            disabled: actions.plan.disabled,
            onSelect: () => actions.plan?.onChange(!actions.plan.active),
          }
        : null,
  } satisfies Record<
    keyof AgentComposer.Actions,
    Omit<ComposerMenuAction, "id"> | null
  >;
  const menu = Object.entries(slots).flatMap(([id, action]) =>
    action ? [{ id, ...action }] : []
  );

  const chips: AgentComposerTools.Intent[] = [];
  if (actions.plan?.active)
    chips.push({
      id: "plan",
      icon: <ListChecksIcon />,
      label: "Plan",
      tooltip: "Plan before making changes",
      disabled: actions.plan.disabled,
      onRemove: () => actions.plan?.onChange(false),
    });
  if (actions.goal?.active)
    chips.push({
      id: "goal",
      icon: <GoalIcon />,
      label: "Goal",
      tooltip: "Keep working toward a goal",
      // Entry can be unavailable while removing the selected intent stays valid.
      disabled: actions.goal.removeDisabled,
      onRemove: () => actions.goal?.onChange(false),
    });

  return (
    <AgentComposerTools
      actions={menu}
      access={access}
      intents={[...chips, ...intents]}
    />
  );
}

export namespace AgentComposer {
  export type CommandId =
    | "plan"
    | "goal"
    | "side"
    | "stop"
    | "compact"
    | "fork";
  export type Command = Readonly<{
    id: CommandId;
    run(): void | Promise<void>;
    dispatch?: ComposerCommandAction["dispatch"];
  }>;
  export type Action = Readonly<{
    disabled?: boolean;
    onSelect(): void;
  }>;
  export type Mode = Readonly<{
    active: boolean;
    /** A selected intent can still be removed when its action is unavailable. */
    offered?: boolean;
    disabled?: boolean;
    removeDisabled?: boolean;
    onChange(active: boolean): void;
  }>;
  /** Every agent must supply each action or explicitly mark it unavailable. */
  export type Actions = Readonly<{
    files: Action | null;
    image: Action | null;
    library: Action | null;
    plan: Mode | null;
    goal: Mode | null;
  }>;
  export type Props = Omit<
    AgentComposerInputProps,
    | "toolbarStart"
    | "toolbarEnd"
    | "commandActions"
    | "onCommandSelect"
    | "voiceDictation"
  > & {
    actions: Actions;
    commands: readonly Command[];
    onAttachmentTransfer: NonNullable<
      AgentComposerInputProps["onAttachmentTransfer"]
    >;
    /** Keep the input anchored when a connection notice appears. */
    noticePlacement?: "above" | "below";
    model: ComponentProps<typeof NativeModelPicker>;
    access: AgentComposerTools.Props["access"];
    meter: ComponentProps<typeof ContextMeter> | null;
    intents?: readonly AgentComposerTools.Intent[];
  };
}

const COMMAND_DESCRIPTIONS = {
  plan: "Plan before making changes",
  goal: "Work toward a goal with automatic continuation",
  side: "Show your latest side chat or open one; this chat is unchanged",
  stop: "Stop all background processes",
  compact: "Summarize earlier context while keeping the transcript",
  fork: "Create a separate chat from the latest committed message",
} satisfies Record<AgentComposer.CommandId, string>;

const IMMEDIATE_COMMANDS: ReadonlySet<AgentComposer.CommandId> = new Set([
  "plan",
  "goal",
  "side",
  "stop",
]);
