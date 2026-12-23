"use client";

import type { MediaModelChoice } from "@/lib/desktop/gg-models";
import { catalog as models } from "@grida/ai/catalogue";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectValue,
} from "@app/ui/components/select";
import { MediaModelPickerTrigger } from "../shared/media-model-picker-trigger";
import { MediaModelAvailability } from "../shared/media-model-availability";

/**
 * Prompt-capable image models. The host resolves the connected provider.
 */
export function ImageModelPicker({
  value,
  onValueChange,
  disabled,
  providers,
  listed,
}: {
  value: string;
  onValueChange: (id: string) => void;
  disabled?: boolean;
  providers: MediaModelAvailability.ImageProviderState;
  listed: readonly MediaModelChoice[];
}) {
  return (
    <Select value={value} onValueChange={onValueChange} disabled={disabled}>
      <MediaModelPickerTrigger>
        <SelectValue placeholder="Choose a model" />
      </MediaModelPickerTrigger>
      <SelectContent>
        {value && !listed.some((card) => card.id === value) && (
          <SelectItem value={value} disabled>
            {value} · Unavailable
          </SelectItem>
        )}
        {listed.map((card) => {
          const access = MediaModelAvailability.image(
            providers.visual_models ? undefined : models.image.models[card.id],
            providers,
            false,
            card.id
          );
          return (
            <SelectItem
              key={card.id}
              value={card.id}
              disabled={!access.available}
            >
              {card.label}
              {card.deprecated && (
                <span className="text-muted-foreground"> · Legacy</span>
              )}
              {access.available &&
                providers.configured.includes("fal") &&
                card.providers &&
                Object.hasOwn(card.providers, "fal") &&
                Object.keys(card.providers).length === 1 && (
                  <span className="text-muted-foreground">
                    {" "}
                    · fal key required
                  </span>
                )}
              {!access.available && (
                <span className="text-muted-foreground">
                  {" "}
                  · {access.reason}
                </span>
              )}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
