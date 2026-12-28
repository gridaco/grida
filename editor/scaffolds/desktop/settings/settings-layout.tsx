"use client";

import {
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Tabs, TabsList, TabsTrigger } from "@app/ui/components/tabs";
import { Badge } from "@app/ui/components/badge";
import { getAgentSettingsOpener } from "../shared/agent-preference";
import { SettingsNavigation } from "@/lib/desktop/settings-navigation";
import { cn } from "@app/ui/lib/utils";

export function RecommendedBadge({ id }: { id: string }) {
  return (
    <Badge id={id} variant="secondary" className="text-[11px]">
      Recommended
    </Badge>
  );
}

export function SettingsSection({
  title,
  description,
  action,
  className,
  children,
  ...props
}: ComponentProps<"section"> & {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <section className={cn("space-y-5", className)} {...props}>
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {description && (
            <p className="mt-1 text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export function SettingsGroup({ className, ...props }: ComponentProps<"div">) {
  return (
    <div className={cn("divide-y rounded-xl border", className)} {...props} />
  );
}

/** Use the same categories and deep links in windows exposing a subset of Settings. */
export function SettingsTabs({
  sections,
  children,
}: {
  sections?: readonly SettingsNavigation.Section[];
  children: ReactNode;
}) {
  const section = useSyncExternalStore(
    SettingsNavigation.subscribe,
    SettingsNavigation.getSnapshot,
    SettingsNavigation.getServerSnapshot
  );
  const showAgents = !!getAgentSettingsOpener();
  const visible = SettingsNavigation.sections.filter(
    ({ id }) =>
      (id !== "agents" || showAgents) && (!sections || sections.includes(id))
  );
  return (
    <Tabs
      orientation="vertical"
      value={
        visible.some(({ id }) => id === section) ? section : visible[0]?.id
      }
      onValueChange={SettingsNavigation.select}
      className="min-h-0 flex-1 gap-0"
      data-testid="desktop-settings"
    >
      <aside className="flex w-40 shrink-0 flex-col overflow-y-auto border-r bg-muted/20 px-2 py-5 sm:w-44">
        <header className="px-3 pb-5">
          <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
        </header>
        <TabsList
          aria-label="Settings categories"
          className="w-full items-stretch justify-start gap-1 bg-transparent p-0"
        >
          {visible.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className="h-9 flex-none justify-start rounded-lg px-3 py-2 text-left text-xs font-normal data-[state=active]:bg-muted data-[state=active]:shadow-none"
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </aside>
      <main className="min-w-0 min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-7">
        {children}
      </main>
    </Tabs>
  );
}
