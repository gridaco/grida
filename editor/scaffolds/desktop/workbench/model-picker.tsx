"use client";

import { useCallback, useState, type ReactNode } from "react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  RotateCcwIcon,
  SettingsIcon,
} from "lucide-react";
import { toast } from "sonner";
import { getAgentSettingsOpener } from "../shared/agent-preference";
import type { NativeChatSpeed } from "@grida/desktop-bridge";
import { Button } from "@app/ui/components/button";
import { cn } from "@app/ui/lib/utils";
import {
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
} from "@/kits/composer";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@app/ui/components/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandItem,
} from "@app/ui/components/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuRadioGroup,
} from "@app/ui/components/dropdown-menu";

const RESPONSE_SPEEDS = [
  { value: "standard", label: "Standard", description: "Default speed" },
  {
    value: "fast",
    label: "Fast",
    description: "Faster responses, more usage",
  },
  {
    value: "ultrafast",
    label: "Ultrafast",
    description: "Fastest available responses, more usage",
  },
] as const;

// Keep the rear bolt open from the turn at its crown to the lower tip.
const RESPONSE_SPEED_BOLT_RIGHT_EDGE =
  "M12.5 4.75 13.25 3.75Q14 3 13.75 4.25L12.75 9.5H18.5Q19.5 9.5 18.75 10.5L10.25 20.25";
const RESPONSE_SPEED_BOLT = `${RESPONSE_SPEED_BOLT_RIGHT_EDGE}Q9.25 21.5 9.5 20L10.5 15H5.25Q4.25 15 5 14Z`;

function ResponseSpeedIcon({
  speed,
  className,
}: {
  speed: NativeChatSpeed;
  className: string;
}) {
  const doubled = speed === "ultrafast";
  return (
    <svg
      aria-hidden="true"
      viewBox="1 1 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {doubled && (
        <path
          d={RESPONSE_SPEED_BOLT_RIGHT_EDGE}
          transform="translate(2.75)"
          strokeWidth="1.55"
        />
      )}
      <path
        d={RESPONSE_SPEED_BOLT}
        transform={doubled ? "translate(-2.25)" : undefined}
        fill={speed === "standard" ? undefined : "currentColor"}
      />
    </svg>
  );
}

export type ModelSpeed = {
  value: NativeChatSpeed;
  available: readonly ("fast" | "ultrafast")[];
  options?: readonly NativeChatSpeed[];
  onChange(speed: NativeChatSpeed): void;
};

function activeResponseSpeed(speed?: ModelSpeed) {
  return RESPONSE_SPEEDS.find(
    ({ value }) =>
      value !== "standard" &&
      value === speed?.value &&
      speed.available.includes(value)
  );
}

/** Shared composer control. The host supplies its own supported choices and actions. */
export function ModelPickerPopover({
  open,
  onOpenChange,
  disabled,
  loading,
  editingEffort,
  label,
  icon,
  effort,
  speed,
  description,
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  disabled: boolean;
  loading?: boolean;
  editingEffort: boolean;
  label: string;
  icon: ReactNode;
  effort?: string;
  speed?: ModelSpeed;
  description?: string;
  children: ReactNode;
}) {
  const activeSpeed = activeResponseSpeed(speed);
  const speedDescription = activeSpeed && `${activeSpeed.label} response speed`;
  const openAgentSettings = getAgentSettingsOpener();
  const [panelHeight, setPanelHeight] = useState<number>();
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

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setPanelHeight(undefined);
        onOpenChange(next);
      }}
    >
      <ComposerToolbarTooltip
        label={
          speedDescription
            ? `Select efforts & models · ${speedDescription}`
            : "Select efforts & models"
        }
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            role="combobox"
            aria-label={editingEffort ? "Select effort" : "Model connection"}
            aria-description={description ?? speedDescription}
            aria-busy={loading}
            aria-expanded={open}
            disabled={disabled}
            className={cn(
              composerToolbarButtonClassName,
              "min-w-16 max-w-52 shrink gap-1.5 px-1.5 font-normal",
              editingEffort && "text-muted-foreground"
            )}
          >
            {activeSpeed ? (
              <ResponseSpeedIcon
                speed={activeSpeed.value}
                className="size-3.5 shrink-0"
              />
            ) : (
              icon
            )}
            <span className="truncate">
              {editingEffort ? "Select effort" : label}
            </span>
            {effort && !editingEffort && (
              <span className="max-w-[55%] shrink-0 truncate text-muted-foreground">
                {effort}
              </span>
            )}
            {open && !editingEffort && (
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground"
              />
            )}
          </Button>
        </PopoverTrigger>
      </ComposerToolbarTooltip>
      <PopoverContent
        align="end"
        side="top"
        collisionPadding={8}
        className="max-h-(--radix-popover-content-available-height) w-72 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-xl p-0"
      >
        {/* The popover scales on entry. Start at natural height so that
            transform never feeds back into the measured panel size. */}
        <div
          style={{ height: panelHeight }}
          className="overflow-hidden transition-[height] duration-180 ease-out motion-reduce:transition-none"
        >
          <div ref={measurePanel} className="relative">
            {children}
            {openAgentSettings && (
              <div className="border-t p-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start gap-2 px-2 text-xs font-normal text-muted-foreground"
                  onClick={() => {
                    onOpenChange(false);
                    void openAgentSettings().catch(() => {
                      toast.error("Couldn’t open Agent settings.");
                    });
                  }}
                >
                  <SettingsIcon aria-hidden className="size-3.5" />
                  Agent settings…
                </Button>
              </div>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ResponseSpeedMenu({
  speed,
  disabled,
}: {
  speed?: ModelSpeed;
  disabled?: boolean;
}) {
  const speedAvailable = !!speed?.available.length;
  const activeSpeed = activeResponseSpeed(speed);
  const speedDescription = activeSpeed && `${activeSpeed.label} response speed`;
  return (
    <DropdownMenu
      key={speedAvailable ? "speed-available" : "speed-unavailable"}
      modal={false}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="absolute top-0 left-0"
          aria-label="Response speed"
          aria-description={speedDescription}
          title="Response speed"
          disabled={disabled || !speedAvailable}
        >
          <ResponseSpeedIcon
            speed={activeSpeed?.value ?? "standard"}
            className="size-3.5 text-muted-foreground"
          />
        </Button>
      </DropdownMenuTrigger>
      {speedAvailable && speed && (
        <DropdownMenuContent
          side="right"
          align="start"
          collisionPadding={12}
          className="w-60 max-w-[calc(100vw-1.5rem)] rounded-xl"
        >
          <DropdownMenuRadioGroup value={speed.value}>
            {RESPONSE_SPEEDS.filter(
              ({ value }) => !speed.options || speed.options.includes(value)
            ).map(({ value, label, description }) => (
              <DropdownMenuPrimitive.RadioItem
                key={value}
                value={value}
                textValue={label}
                disabled={
                  disabled ||
                  (value !== "standard" && !speed.available.includes(value))
                }
                onSelect={() => {
                  if (value !== speed.value) speed.onChange(value);
                }}
                className="flex cursor-default items-center gap-3 rounded-lg px-2.5 py-1.5 outline-none select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:opacity-50"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm font-medium">{label}</span>
                  <span className="text-xs text-muted-foreground">
                    {description}
                  </span>
                </span>
                <DropdownMenuPrimitive.ItemIndicator>
                  <CheckIcon aria-hidden="true" className="size-3.5" />
                </DropdownMenuPrimitive.ItemIndicator>
              </DropdownMenuPrimitive.RadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  );
}

export function ModelEffortPanel({
  title,
  label,
  icon,
  onModels,
  disabled,
  speed,
  onReset,
  children,
}: {
  title: string;
  label?: string;
  icon: ReactNode;
  onModels?: () => void;
  disabled?: boolean;
  speed?: ModelSpeed;
  onReset?: () => void;
  children: ReactNode;
}) {
  return (
    <div data-testid="native-effort-panel" className="flex flex-col gap-3 p-3">
      <div className="relative px-8">
        <ResponseSpeedMenu speed={speed} disabled={disabled} />
        <div className="flex min-w-0 flex-col items-center gap-0.5">
          <span className="text-sm font-medium text-primary">{title}</span>
          {label &&
            (onModels ? (
              <button
                type="button"
                className="flex max-w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                disabled={disabled}
                onClick={onModels}
              >
                {icon}
                <span className="truncate">{label}</span>
                <ChevronRightIcon className="size-3 shrink-0" />
              </button>
            ) : (
              <span className="flex max-w-full items-center gap-1 text-xs text-muted-foreground">
                {icon}
                <span className="truncate">{label}</span>
              </span>
            ))}
        </div>
        {onReset && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className="absolute top-0 right-0"
            aria-label="Reset effort"
            title="Reset effort"
            disabled={disabled}
            onClick={onReset}
          >
            <RotateCcwIcon className="size-3.5 text-muted-foreground" />
          </Button>
        )}
      </div>
      {children}
    </div>
  );
}

export function ModelPickerList({
  onBack,
  search,
  onSearchChange,
  empty,
  children,
}: {
  onBack?: () => void;
  search: string;
  onSearchChange(value: string): void;
  empty?: string;
  children: ReactNode;
}) {
  return (
    <Command>
      <div className="flex h-12 items-center gap-1 border-b px-3">
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Back to effort"
            onClick={onBack}
          >
            <ChevronLeftIcon className="size-3" />
          </Button>
        )}
        <span className="text-xs font-medium">Models</span>
      </div>
      <CommandInput
        autoFocus
        placeholder="Search all models…"
        value={search}
        onValueChange={onSearchChange}
      />
      <CommandList className="max-h-[min(45vh,20rem)]">
        <CommandEmpty>
          {search.trim() || !empty ? "No models match your search." : empty}
        </CommandEmpty>
        {children}
      </CommandList>
    </Command>
  );
}

export function ModelPickerOption({
  value,
  label,
  icon,
  selected,
  disabled,
  onSelect,
  children,
}: {
  value: string;
  label: string;
  icon: ReactNode;
  selected: boolean;
  disabled?: boolean;
  onSelect(): void;
  children?: ReactNode;
}) {
  return (
    <CommandItem value={value} disabled={disabled} onSelect={onSelect}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
      {selected && <CheckIcon className="size-3.5" />}
    </CommandItem>
  );
}
