"use client";

import type { CurrentGGModel, MediaModelChoice } from "@/lib/desktop/gg-models";
import { MediaModelAvailability } from "../shared/media-model-availability";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectValue,
} from "@app/ui/components/select";
import { MediaModelPickerTrigger } from "../shared/media-model-picker-trigger";

/**
 * Prompt-capable video models. The host resolves the connected provider.
 */
export function VideoModelPicker({
  value,
  onValueChange,
  disabled,
  current,
  providers,
  listed,
}: {
  value: string;
  onValueChange: (id: string) => void;
  disabled?: boolean;
  current: readonly CurrentGGModel[] | null;
  providers: MediaModelAvailability.VideoProviderState;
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
        {listed.map((card) => (
          <SelectItem
            key={card.id}
            value={card.id}
            disabled={
              !MediaModelAvailability.video(card.id, current, providers)
                .available
            }
          >
            {card.label}
            {card.deprecated && (
              <span className="text-muted-foreground"> · Legacy</span>
            )}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
