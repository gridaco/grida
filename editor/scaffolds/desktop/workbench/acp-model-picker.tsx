"use client";

import { useCallback, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
  RotateCcwIcon,
  ZapIcon,
} from "lucide-react";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import { Switch } from "@app/ui/components/switch";
import { Button } from "@app/ui/components/button";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@app/ui/components/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";
import { cn } from "@app/ui/lib/utils";
import {
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
} from "@/kits/composer";
import type { AcpView } from "@/lib/agent-chat/acp-contract";
import type { AcpChatController } from "./acp-chat-controller";
import { NativeEffortSlider } from "./native-effort-slider";

const effortLabels = new Map([
  ["default", "Default"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra high"],
  ["max", "Max"],
  ["ultra", "Ultra"],
]);

/** The active session supersedes the initial read-only preview. */
export function AcpModelPicker({
  controller,
  state,
  view,
}: {
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
}) {
  const [open, setOpen] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [panelHeight, setPanelHeight] = useState<number>();
  const [requestedEffort, setRequestedEffort] = useState<string>();
  const reducedMotion = useReducedMotion();
  const measurePanel = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const measure = () => setPanelHeight(node.offsetHeight);
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(node);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const { chatId, agent, models, effort, speed } = view;
  if (!view.agents.some((entry) => entry.agent === agent && entry.available))
    return null;
  const Logo = agent === "claude" ? ClaudeLogo : CodexLogo;
  const preparing =
    view.loadingModels || view.preparing || state.pending === "prepare";
  const busy = view.status !== "idle";
  const disabled = busy || !!state.pending || !!preparing;
  const error =
    state.error ??
    view.error ??
    (open && !preparing && !models ? "Couldn’t load models." : undefined);
  const defaultId = models?.resolvedDefaultId;
  const selected =
    models?.selected === "default" && defaultId ? defaultId : models?.selected;
  const choices = models?.options.filter(
    ({ id }) => !defaultId || id !== "default"
  );
  const model = choices?.find(({ id }) => id === selected);
  const label = model?.name || "Model";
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
  const ultracode =
    agent === "claude" && view.ultracode?.options.length === 2
      ? view.ultracode
      : undefined;
  const settings = hasEffort || hasSpeed || !!ultracode;
  const editing = settings && !showModels;
  const prepare = () => void controller.dispatch({ type: "prepare", chatId });
  const changeEffort = (id: string) => {
    if (id === current || (disabled && state.pending !== "effort")) return;
    setRequestedEffort(id);
    void controller.dispatch({ type: "effort", id, chatId });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setPanelHeight(undefined);
        setShowModels(false);
        if (!models && !disabled) prepare();
      }}
    >
      <ComposerToolbarTooltip
        label={
          fast
            ? "Select efforts & models · Fast response speed"
            : "Select efforts & models"
        }
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label="Choose model"
            aria-busy={!!preparing}
            aria-description={[
              label,
              hasEffort && labels[index],
              fast && "Fast response speed",
              ultracode?.selected === "on" && "Ultracode",
            ]
              .filter(Boolean)
              .join(" · ")}
            disabled={busy || (!!state.pending && !preparing && !open)}
            className={cn(
              composerToolbarButtonClassName,
              "min-w-0 max-w-52 shrink gap-1 px-1 font-normal",
              open && editing && "text-muted-foreground"
            )}
          >
            {fast && <ZapIcon className="size-3.5 shrink-0 fill-current" />}
            <span className="truncate">
              {open && editing && hasEffort ? "Select effort" : label}
            </span>
            {hasEffort && current !== "default" && !(open && editing) && (
              <span className="max-w-[55%] shrink-0 truncate text-muted-foreground">
                {labels[index]}
              </span>
            )}
            {(!hasEffort || current === "default" || (open && !editing)) && (
              <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
            )}
          </Button>
        </PopoverTrigger>
      </ComposerToolbarTooltip>
      <PopoverContent
        align="end"
        side="top"
        collisionPadding={8}
        className="w-72 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl p-0"
      >
        <motion.div
          initial={false}
          animate={{ height: panelHeight ?? "auto" }}
          transition={{
            type: "tween",
            duration: reducedMotion ? 0 : 0.18,
            ease: "easeOut",
          }}
          className="overflow-hidden"
        >
          <div ref={measurePanel} className="relative">
            {preparing ? (
              <div
                role="status"
                className="flex items-center gap-2 p-3 text-xs text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3.5 animate-spin" /> Loading
                models…
              </div>
            ) : editing ? (
              <div className="flex flex-col gap-3 p-3">
                <div className="relative px-8">
                  {hasSpeed && (
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="absolute top-0 left-0"
                          aria-label="Response speed"
                          title="Response speed"
                          disabled={disabled}
                        >
                          <ZapIcon
                            className={cn(
                              "size-3.5",
                              fast ? "fill-current" : "text-muted-foreground"
                            )}
                          />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        side="right"
                        align="start"
                        collisionPadding={12}
                        className="w-60 max-w-[calc(100vw-1.5rem)] rounded-xl"
                      >
                        <DropdownMenuRadioGroup
                          value={speed?.selected}
                          onValueChange={(id) => {
                            if (id !== speed?.selected)
                              void controller.dispatch({
                                type: "speed",
                                chatId,
                                id,
                              });
                          }}
                        >
                          {speeds.map(({ id }) => (
                            <DropdownMenuRadioItem
                              key={id}
                              value={id}
                              disabled={disabled}
                              className="rounded-lg"
                            >
                              <span className="flex min-w-0 flex-col">
                                <span className="text-sm font-medium">
                                  {id === "on" ? "Fast" : "Standard"}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  {id === "on"
                                    ? "Faster responses, more usage"
                                    : "Default speed"}
                                </span>
                              </span>
                            </DropdownMenuRadioItem>
                          ))}
                        </DropdownMenuRadioGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                  <div className="flex min-w-0 flex-col items-center gap-0.5">
                    <span className="text-sm font-medium text-primary">
                      {hasEffort
                        ? labels[index]
                        : fast
                          ? "Fast"
                          : hasSpeed
                            ? "Standard"
                            : "Model"}
                    </span>
                    {!!choices?.length && (
                      <button
                        type="button"
                        className="flex max-w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                        disabled={disabled}
                        onClick={() => setShowModels(true)}
                      >
                        <Logo aria-hidden className="size-3.5 shrink-0" />
                        <span className="truncate">{label}</span>
                        <ChevronRightIcon className="size-3 shrink-0" />
                      </button>
                    )}
                  </div>
                  {hasEffort && reset && reset.id !== current && (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="absolute top-0 right-0"
                      aria-label="Reset effort"
                      title="Reset effort"
                      disabled={disabled}
                      onClick={() => changeEffort(reset.id)}
                    >
                      <RotateCcwIcon className="size-3.5 text-muted-foreground" />
                    </Button>
                  )}
                </div>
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
              </div>
            ) : choices?.length ? (
              <Command>
                <div className="flex h-12 items-center gap-1 border-b px-3">
                  {settings && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Back to effort"
                      onClick={() => setShowModels(false)}
                    >
                      <ChevronLeftIcon className="size-3" />
                    </Button>
                  )}
                  <span className="text-xs font-medium">Models</span>
                </div>
                <CommandInput autoFocus placeholder="Search all models…" />
                <CommandList className="max-h-[min(45vh,20rem)]">
                  <CommandEmpty>No models match your search.</CommandEmpty>
                  <CommandGroup>
                    {choices.map(({ id, name }) => (
                      <CommandItem
                        key={id}
                        value={id}
                        keywords={[name]}
                        disabled={disabled}
                        onSelect={() => {
                          if (id !== selected)
                            void controller.dispatch({
                              type: "model",
                              id,
                              chatId,
                            });
                          setShowModels(false);
                          if (!settings) setOpen(false);
                        }}
                      >
                        <Logo aria-hidden className="size-3.5" />
                        <span className="min-w-0 flex-1 truncate">{name}</span>
                        {id === selected && <CheckIcon className="size-3.5" />}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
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
                {!models && (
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
          </div>
        </motion.div>
      </PopoverContent>
    </Popover>
  );
}
