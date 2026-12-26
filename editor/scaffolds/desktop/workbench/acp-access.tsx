"use client";

import { useEffect, useState } from "react";
import type { AcpModels, AcpView } from "@/lib/agent-chat/acp-contract";
import type { AgentComposerTools } from "../shared/agent-composer-tools";
import { AgentPermissionConfirmation } from "../shared/agent-permission-confirmation";
import { AcpChatController } from "./acp-chat-controller";

type Mode = AcpModels["options"][number];
type Display = Pick<
  AgentComposerTools.Choice,
  "kind" | "label" | "description"
>;

// Use Grida's labels for corresponding review choices. Retain the agent's
// actual scope and any additional presets in the menu.
function displayMode(option: Mode): Display {
  switch (option.id) {
    case "workspace-write":
      return {
        kind: "restricted",
        label: "Ask for approval",
        description:
          "Codex edits project files and asks before using the network or writing elsewhere.",
      };
    case "default":
      return {
        kind: "restricted",
        label: "Ask for approval",
        description: "Claude asks before making changes.",
      };
    case "agent":
      return {
        kind: "approve_for_me",
        label: "Auto",
        description:
          "Codex reviews requests and asks you about potentially unsafe actions.",
      };
    case "auto":
      return {
        kind: "approve_for_me",
        label: "Auto",
        description: "Claude reviews permission requests.",
      };
    case "agent-full-access":
      return {
        kind: "full_access",
        label: "Full access",
        description:
          "Codex can work outside this project without a sandbox or approval prompts.",
      };
    case "bypassPermissions":
      return {
        kind: "full_access",
        label: "Full access",
        description:
          "Claude can work outside this project without asking first.",
      };
    case "read-only":
      return {
        kind: "read",
        label: option.name,
        description: option.description,
      };
    case "acceptEdits":
      return {
        kind: "edits",
        label: option.name,
        description: option.description,
      };
    case "plan":
      return {
        kind: "plan",
        label: option.name,
        description: option.description,
      };
    default:
      return {
        kind: "profile",
        label: option.name,
        description: option.description,
      };
  }
}

type Review = {
  chatId: string;
  agent: AcpView["agent"];
  previous: string;
  choice: Mode;
};

export function useAcpAccess(
  controller: AcpChatController,
  state: AcpChatController.Snapshot,
  view: AcpView
) {
  const [review, setReview] = useState<Review>();
  const { mode, agent, chatId } = view;
  const busy =
    !!view.queue?.items.length ||
    view.status !== "idle" ||
    !!state.pending ||
    !!view.preparing ||
    AcpChatController.archived(view);
  const reviewing =
    review &&
    !busy &&
    review.chatId === chatId &&
    review.agent === agent &&
    review.previous === mode?.selected &&
    mode.options.some(
      (option) =>
        option.id === review.choice.id &&
        option.name === review.choice.name &&
        option.description === review.choice.description
    );
  useEffect(() => {
    if (review && !reviewing) setReview(undefined);
  }, [review, reviewing]);

  function change(choice: Mode, confirmed = false) {
    const profile = choice.id.startsWith("permission-profile:");
    void controller.dispatch({
      type: "mode",
      chatId,
      agent,
      id: choice.id,
      ...(confirmed && { confirmed: true }),
      ...(profile && {
        profile: { name: choice.name, description: choice.description },
      }),
    });
  }

  const access: AgentComposerTools.SessionAccess | null = mode
    ? {
        selected: mode.selected,
        busy,
        choices: mode.options.map((option) => {
          const display = displayMode(option);
          return {
            ...display,
            id: option.id,
            onSelect: () => {
              if (busy || option.id === mode.selected) return;
              if (display.kind === "full_access" || display.kind === "profile")
                setReview({
                  agent,
                  chatId,
                  previous: mode.selected,
                  choice: option,
                });
              else change(option);
            },
          };
        }),
      }
    : view.loadingModels
      ? { choices: [], selected: "", loading: true, busy: true }
      : null;

  const confirmation = reviewing && review && (
    <AgentPermissionConfirmation
      review={{ workspaceName: view.workspace }}
      sessionMode={{
        label: displayMode(review.choice).label,
        description: review.choice.id.startsWith("permission-profile:")
          ? review.choice.description ||
            "Use this Codex permission profile for subsequent messages."
          : agent === "claude"
            ? "Claude can read and edit files outside this project and run commands without asking first."
            : "Codex can read and edit files outside this project, run commands and use the network without a sandbox or approval prompts.",
      }}
      onAnswer={(confirmed) => {
        setReview(undefined);
        if (confirmed) change(review.choice, true);
      }}
    />
  );
  return { access, confirmation };
}
