/**
 * Home tabs, output intents and gallery choices. The shared composer displays the
 * selected intent; prompt lowering makes that choice explicit to the agent.
 * These are ordinary user instructions, not a separate agent or skill protocol.
 */

import type { ComponentType } from "react";
import {
  ClapperboardIcon,
  HouseIcon,
  LibraryIcon,
  PresentationIcon,
  WorkflowIcon,
} from "lucide-react";
import imageArt from "./artwork/image.svg";
import slidesArt from "./artwork/slides.svg";
import videoArt from "./artwork/video.svg";
import workflowsArt from "./artwork/workflows.svg";

export type ApplicationPresetId =
  | "general"
  | "slides"
  | "image"
  | "workflows"
  | "video";

export interface ApplicationPresetSpec {
  id: ApplicationPresetId;
  /** Rail tooltip + composer chip label. */
  label: string;
  /** Short description of the selected preset shown on the composer chip. */
  composerTooltip?: string;
  /** Icon-only rail glyph + composer chip glyph. */
  icon: ComponentType<{ className?: string }>;
  /** Question above the composer, before the workspace picker. */
  composerQuestion: string;
  /**
   * Short description for the rail's hover card.
   */
  description: string;
  /**
   * URL of the hover card's 16:9 artwork. Presets without artwork use a plain tooltip.
   */
  art?: string;
  /** Tone of the artwork behind the hover-card caption. */
  artTone?: "light" | "dark";
  /** Still artwork for viewers who prefer reduced motion. */
  reducedMotionArt?: string;
  /** User intent prepended to the first message. */
  promptPrefix?: string;
  /**
   * Marks a mode as not-yet-available: the rail shows it dimmed + non-clickable
   * with a "coming soon" hint, and it can't be selected as the active preset.
   */
  comingSoon?: boolean;
}

export namespace ApplicationPreset {
  export const DEFAULT: ApplicationPresetId = "general";

  /** Registry — rail order is list order; `general` (home) leads. */
  export const list: readonly ApplicationPresetSpec[] = [
    {
      id: "general",
      label: "Home",
      icon: HouseIcon,
      composerQuestion: "What would you like to do",
      description:
        "Start anywhere. Describe an idea or drop a reference — Grida drafts the first version for you.",
    },
    {
      id: "video",
      label: "Videos",
      icon: ClapperboardIcon,
      composerQuestion: "",
      description: "Create and edit video projects.",
      art: videoArt,
      reducedMotionArt: `${videoArt}#still`,
    },
    {
      id: "slides",
      label: "Slides",
      composerTooltip: "Create a slide deck",
      icon: PresentationIcon,
      composerQuestion: "What deck are we making",
      description: "Create editable decks.",
      art: slidesArt,
      artTone: "light",
      reducedMotionArt: `${slidesArt}#still`,
      promptPrefix: "Create an editable slide deck.",
    },
    {
      id: "workflows",
      label: "Workflows",
      composerTooltip: "Create a workflow",
      icon: WorkflowIcon,
      composerQuestion: "What should we automate",
      description: "Build and run FX workflows.",
      art: workflowsArt,
      reducedMotionArt: `${workflowsArt}#still`,
    },
    {
      id: "image",
      label: "Images",
      composerTooltip: "Generate an image",
      icon: LibraryIcon,
      composerQuestion: "What image should we make",
      description: "Generate images from a prompt.",
      art: imageArt,
      reducedMotionArt: `${imageArt}#still`,
    },
  ];

  export function byId(id: ApplicationPresetId): ApplicationPresetSpec {
    return list.find((p) => p.id === id) ?? list[0];
  }

  export function isAvailable(
    preset: ApplicationPresetSpec,
    videoAvailable: boolean
  ): boolean {
    return preset.id === "video" ? videoAvailable : !preset.comingSoon;
  }

  export function fromParam(
    value: string | null,
    videoAvailable: boolean
  ): ApplicationPresetId {
    return (
      list.find(
        (preset) => preset.id === value && isAvailable(preset, videoAvailable)
      )?.id ?? DEFAULT
    );
  }

  /** Preserve the user's words and make the selected output explicit. */
  export function prompt(id: ApplicationPresetId, text: string): string {
    const intent = byId(id).promptPrefix;
    return [intent, text.trim()].filter(Boolean).join("\n\n");
  }
}
