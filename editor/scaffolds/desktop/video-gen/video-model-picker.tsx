"use client";

import {
  mediaModelChoices,
  newestMediaModels,
  promptModels,
  type CurrentGGModel,
} from "@/lib/desktop/gg-models";
import { MediaModelAvailability } from "../shared/media-model-availability";
import { catalog as models } from "@grida/ai/catalogue";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectValue,
} from "@app/ui/mira/components/select";
import { MediaModelPickerTrigger } from "../shared/media-model-picker-trigger";

/**
 * Provider-hidden video-model picker. Lists only the curated
 * (`listed: true`) video models by friendly label — never by provider. The
 * agent host resolves the provider per request from the user's connected key.
 */
export function VideoModelPicker({
  value,
  onValueChange,
  disabled,
  current,
  providers,
}: {
  value: string;
  onValueChange: (id: string) => void;
  disabled?: boolean;
  current: readonly CurrentGGModel[] | null;
  providers: MediaModelAvailability.VideoProviderState;
}) {
  const listed = newestMediaModels(
    mediaModelChoices(
      providers.visual_models
        ? promptModels(providers.visual_models)
        : models.video.listed_models(),
      current,
      "video"
    )
  );
  return (
    <Select
      value={value}
      items={listed.map(({ id, label }) => ({ value: id, label }))}
      onValueChange={(id) => {
        if (id !== null) onValueChange(id);
      }}
      disabled={disabled}
    >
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
