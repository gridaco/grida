"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircleIcon, ChevronRightIcon } from "lucide-react";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import { AcpModelCache } from "@/lib/agent-chat/acp-model-cache";
import { Switch } from "@app/ui/components/switch";
import { Button } from "@app/ui/components/button";
import { CommandGroup, CommandItem } from "@app/ui/components/command";
import {
  ModelPickerPopover,
  ModelEffortPanel,
  ModelPickerList,
  ModelPickerOption,
  type ModelSpeed,
} from "./model-picker";
import type { AcpSettingsController, AcpSettingsView } from "./acp-access";
import { AcpChatController } from "./acp-chat-controller";
import { NativeEffortSlider } from "./native-effort-slider";
import { getAgentSettingsOpener } from "../shared/agent-preference";
import { names } from "../shared/composer-agent";

const effortLabels = new Map([
  ["default", "Default"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra high"],
  ["max", "Max"],
  ["ultra", "Ultra"],
]);

// Access to localStorage itself can throw in a restricted window.
const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) =>
    window.localStorage.setItem(key, value),
  removeItem: (key: string) => window.localStorage.removeItem(key),
};

function useModelPreview(
  view: AcpSettingsView,
  available: boolean,
  preparing: boolean
) {
  const { chatId, agent, models, effort } = view;
  const canRemember = AcpChatController.canConfigure(view);
  const loading =
    available &&
    !models &&
    (preparing || view.status === "connecting") &&
    !AcpChatController.archived(view);
  const cached = useMemo(
    () => (loading ? AcpModelCache.preview(storage, agent, chatId) : undefined),
    [loading, agent, chatId]
  );
  const saved = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!available || !models) {
      saved.current = undefined;
      return;
    }
    // A queued edit previews its own choices. Keep the next draft's defaults.
    if (!canRemember) return;
    const stop = effort?.options.find(({ id }) => id === effort.selected);
    const label =
      effort && stop && stop.id !== "default" && effort.options.length > 1
        ? (effortLabels.get(stop.id) ?? stop.name)
        : undefined;
    // Main publishes a fresh view for each stream update and draft change.
    const signature = JSON.stringify([agent, chatId, models, label]);
    if (saved.current === signature) return;
    saved.current = signature;
    AcpModelCache.remember(storage, agent, chatId, models, label);
  }, [agent, chatId, available, models, effort, canRemember]);
  return cached;
}

/** The active session supersedes the initial read-only preview. */
export function AcpModelPicker({
  controller,
  state,
  view,
}: {
  controller: AcpSettingsController;
  state: AcpChatController.Snapshot;
  view: AcpSettingsView;
}) {
  const [open, setOpen] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [search, setSearch] = useState("");
  const [allModels, setAllModels] = useState(false);
  const [requestedEffort, setRequestedEffort] = useState<string>();
  const { chatId, agent, effort, speed } = view;
  const Logo = agent === "claude" ? ClaudeLogo : CodexLogo;
  const installation = view.agents.find((entry) => entry.agent === agent);
  const preparing =
    !!view.loadingModels || !!view.preparing || state.pending === "prepare";
  const cached = useModelPreview(view, !!installation?.available, preparing);
  const models = view.models ?? cached?.models;
  if (!installation?.available) {
    if (!installation || !getAgentSettingsOpener()) return null;
    return (
      <ModelPickerPopover
        open={open}
        onOpenChange={setOpen}
        disabled={false}
        editingEffort={false}
        label={names[agent] + " unavailable"}
        icon={<Logo aria-hidden className="size-3.5 shrink-0" />}
      >
        <p role="status" className="p-3 text-xs text-muted-foreground">
          {installation.reason || names[agent] + " is unavailable."}
        </p>
      </ModelPickerPopover>
    );
  }
  const busy = !AcpChatController.canConfigure(view);
  const disabled = busy || !!state.pending || !!preparing;
  const error =
    state.error ??
    view.error ??
    (open && !preparing && !models ? "Couldn’t load models." : undefined);
  const defaultId = models?.resolvedDefaultId;
  const selected =
    models?.selected === "default" && defaultId ? defaultId : models?.selected;
  const choices = (models?.options ?? []).filter(
    ({ id }) => !defaultId || id !== "default"
  );
  const model = choices.find(({ id }) => id === selected);
  const label = model?.name || "Model";
  const compact = !!model && !allModels && !search.trim() && choices.length > 5;
  const nearby = compact
    ? choices.filter(({ id }) => id !== selected).slice(0, 4)
    : undefined;
  const visible = nearby
    ? choices.filter((item) => item.id === selected || nearby.includes(item))
    : choices;
  const stops = effort?.options ?? [];
  // The slider needs the latest local position during a drag, including when
  // the pointer returns to the last confirmed stop before the agent replies.
  const current =
    state.pending === "effort"
      ? (requestedEffort ?? effort?.selected)
      : effort?.selected;
  const index = stops.findIndex(({ id }) => id === current);
  const labels = stops.map(({ id, name }) => effortLabels.get(id) ?? name);
  const hasEffort = index >= 0 && stops.length > 1;
  const reset =
    stops.find(({ id }) => id === "default") ??
    stops.find(({ id }) => id === "medium");
  const speeds =
    speed?.options.filter(({ id }) => id === "off" || id === "on") ?? [];
  const hasSpeed = speeds.length > 1;
  const fast = hasSpeed && speed?.selected === "on";
  const responseSpeed: ModelSpeed | undefined = hasSpeed
    ? {
        value: fast ? "fast" : "standard",
        available: ["fast"],
        options: ["standard", "fast"],
        onChange: (value) => {
          if (value === "standard" || value === "fast")
            void controller.dispatch({
              type: "speed",
              chatId,
              id: value === "fast" ? "on" : "off",
            });
        },
      }
    : undefined;
  const ultracode =
    agent === "claude" && view.ultracode?.options.length === 2
      ? view.ultracode
      : undefined;
  const settings = hasEffort || hasSpeed || !!ultracode;
  const editing = settings && !showModels;
  const prepare = () => void controller.dispatch({ type: "prepare", chatId });
  const changeEffort = (id: string) => {
    if (id === current || busy || (disabled && state.pending !== "effort"))
      return;
    setRequestedEffort(id);
    void controller.dispatch({ type: "effort", id, chatId });
  };

  return (
    <ModelPickerPopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setSearch("");
        setAllModels(false);
        // Keep the list (and any search) open as live choices replace it.
        setShowModels(!!cached);
        if (!models && !disabled && view.status === "idle") prepare();
      }}
      loading={preparing || !!cached}
      disabled={busy || (!!state.pending && !preparing && !open)}
      editingEffort={open && editing && hasEffort}
      label={label}
      icon={<Logo aria-hidden className="size-3.5 shrink-0" />}
      effort={
        hasEffort && current !== "default" ? labels[index] : cached?.effort
      }
      speed={responseSpeed}
      description={[
        label,
        hasEffort ? labels[index] : cached?.effort,
        fast && "Fast response speed",
        ultracode?.selected === "on" && "Ultracode",
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      {preparing && !cached ? (
        <div
          role="status"
          className="flex items-center gap-2 p-3 text-xs text-muted-foreground"
        >
          <LoaderCircleIcon className="size-3.5 animate-spin" /> Loading models…
        </div>
      ) : editing ? (
        <ModelEffortPanel
          title={
            hasEffort
              ? labels[index]
              : fast
                ? "Fast"
                : hasSpeed
                  ? "Standard"
                  : "Model"
          }
          label={choices.length ? label : undefined}
          icon={<Logo aria-hidden className="size-3.5 shrink-0" />}
          disabled={disabled}
          speed={responseSpeed}
          onModels={() => {
            setShowModels(true);
            setSearch("");
            setAllModels(false);
          }}
          onReset={
            hasEffort && reset && reset.id !== current
              ? () => changeEffort(reset.id)
              : undefined
          }
        >
          {hasEffort && (
            <NativeEffortSlider
              labels={labels}
              value={index}
              onValueChange={(next) => changeEffort(stops[next].id)}
            />
          )}
          {ultracode && (
            <label className="flex items-center justify-between gap-3 border-t pt-2 text-xs">
              <span>
                Ultracode
                <span className="block text-muted-foreground">
                  Use dynamic workflows on every task
                </span>
              </span>
              <Switch
                aria-label="Ultracode"
                disabled={disabled}
                checked={ultracode.selected === "on"}
                onCheckedChange={(on) =>
                  void controller.dispatch({
                    type: "ultracode",
                    chatId,
                    id: on ? "on" : "off",
                  })
                }
              />
            </label>
          )}
        </ModelEffortPanel>
      ) : visible.length ? (
        <ModelPickerList
          search={search}
          onSearchChange={setSearch}
          onBack={settings ? () => setShowModels(false) : undefined}
        >
          <CommandGroup
            heading={
              <span className="flex items-center gap-1.5">
                {names[agent]}
                {cached && (
                  <LoaderCircleIcon
                    role="status"
                    aria-label="Refreshing models"
                    className="size-3 animate-spin"
                  />
                )}
              </span>
            }
          >
            {visible.map(({ id, name }) => (
              <ModelPickerOption
                key={id}
                value={name + " " + id}
                label={name}
                selected={id === selected}
                icon={<Logo aria-hidden className="size-3.5" />}
                disabled={disabled}
                onSelect={() => {
                  if (!disabled && id !== selected)
                    void controller.dispatch({
                      type: "model",
                      id,
                      chatId,
                    });
                  setShowModels(false);
                  if (!settings) setOpen(false);
                }}
              />
            ))}
          </CommandGroup>
          {compact && (
            <CommandGroup className="border-t">
              <CommandItem
                value="Show all models"
                onSelect={() => setAllModels(true)}
                className="text-muted-foreground"
              >
                Show all models{" "}
                <ChevronRightIcon className="ml-auto size-3.5" />
              </CommandItem>
            </CommandGroup>
          )}
        </ModelPickerList>
      ) : !error ? (
        <p role="status" className="p-3 text-xs text-muted-foreground">
          This agent doesn’t offer model choices.
        </p>
      ) : null}
      {!preparing && error && (
        <div className="flex items-center gap-2 p-3 text-xs">
          <span className="min-w-0 wrap-anywhere text-destructive">
            {error}
          </span>
          {!models && view.status === "idle" && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={prepare}
            >
              Retry
            </Button>
          )}
        </div>
      )}
    </ModelPickerPopover>
  );
}
