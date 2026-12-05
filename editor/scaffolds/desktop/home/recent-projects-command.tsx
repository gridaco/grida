"use client";

/**
 * Recent-projects quick switcher — a cmdk command palette (VS Code's ⌃R "Open
 * Recent"). Keeps the home itself minimal: instead of a persistent recents
 * list, projects live one keystroke away. Search matches name or path.
 */

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { FolderIcon, FolderOpenIcon } from "lucide-react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@app/ui/components/command";
import type { DesktopRecentProject } from "@grida/desktop-bridge";
import { getDesktopBridge } from "@/lib/desktop/bridge";

export function RecentProjectsCommand({
  open,
  onOpenChange,
  onOpenFolder,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenFolder: () => void;
}) {
  const router = useRouter();
  const projects = getDesktopBridge()?.projects;
  const [recent, setRecent] = useState<readonly DesktopRecentProject[]>([]);
  const [reopening, setReopening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !projects) return;
    let current = true;
    void projects.list().then(
      (rows) => {
        if (current) setRecent(rows);
      },
      () => {
        if (current) setError("Couldn’t load recent projects. Try again.");
      }
    );
    return () => {
      current = false;
    };
  }, [open, projects]);

  const openProject = async (id: string) => {
    if (!projects || reopening) return;
    setReopening(true);
    setError(null);
    try {
      const result = await projects.open_recent(id);
      if (result.kind === "cancelled") return;
      if (result.kind === "failed") {
        setError(result.message);
        return;
      }
      onOpenChange(false);
      if (result.requiresFullLoad) location.assign(result.href);
      else router.push(result.href);
    } catch {
      setError("Couldn’t open the project. Try again.");
    } finally {
      setReopening(false);
    }
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (reopening) return;
        setError(null);
        onOpenChange(next);
      }}
      title="Recent projects"
      description="Search and open a recent project"
    >
      <CommandInput placeholder="Search projects…" />
      {error && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <CommandList>
        <CommandEmpty>No projects found.</CommandEmpty>
        {recent.length > 0 && (
          <CommandGroup heading="Recent">
            {recent.map((w) => (
              <CommandItem
                key={w.id}
                value={`${w.name} ${w.path}`}
                disabled={reopening}
                onSelect={() => void openProject(w.id)}
              >
                <FolderIcon className="text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{w.name}</span>
                <span className="ml-auto min-w-0 max-w-[50%] truncate font-mono text-xs text-muted-foreground">
                  {w.path}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup>
          <CommandItem
            value="open folder existing project"
            disabled={reopening}
            onSelect={() => {
              onOpenChange(false);
              onOpenFolder();
            }}
          >
            <FolderOpenIcon className="text-muted-foreground" />
            Open folder…
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
