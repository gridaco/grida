"use client";

import { useEffect, useId, useState } from "react";
import { Label } from "@app/ui/components/label";
import {
  NativeSelect,
  NativeSelectOption,
} from "@app/ui/components/native-select";
import {
  isDesktopChatImageGenerationPreference,
  type DesktopChatImageGeneration,
  type DesktopChatImageGenerationSettings,
} from "@grida/desktop-bridge";
import { SettingsGroup } from "./settings-layout";

const PROVIDERS = [
  ["openrouter", "OpenRouter"],
  ["vercel", "Vercel AI Gateway"],
] as const;

export function ChatImageGenerationSettings({
  api,
  providerKeysRevision,
}: {
  api: DesktopChatImageGeneration;
  providerKeysRevision: number;
}) {
  const id = useId();
  const [settings, setSettings] =
    useState<DesktopChatImageGenerationSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api.get().then(
      (value) => {
        if (!active) return;
        setSettings(value);
        setError(null);
      },
      () => {
        if (active) setError("Couldn’t load chat image generation settings.");
      }
    );
    return () => {
      active = false;
    };
  }, [api, providerKeysRevision]);

  if (!settings)
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : null;

  async function change(value: string) {
    const provider = value === "off" ? null : value;
    if (!isDesktopChatImageGenerationPreference(provider)) return;
    setSaving(true);
    setError(null);
    try {
      setSettings(await api.set(provider));
    } catch {
      setError(
        "Couldn’t save the chat image provider. Check your provider key and try again."
      );
    } finally {
      setSaving(false);
    }
  }

  const selectedProvider =
    settings.provider === "auto"
      ? settings.availableProviders[0]
      : settings.provider;
  const selectedUnavailable =
    selectedProvider != null &&
    !settings.availableProviders.includes(selectedProvider);
  const selectedLabel = PROVIDERS.find(
    ([provider]) => provider === selectedProvider
  )?.[1];
  let description: string | undefined;
  if (selectedUnavailable)
    description = "The selected provider is unavailable.";
  else if (selectedLabel)
    description = `Chat images are billed to ${selectedLabel}.`;
  else if (settings.provider === "auto")
    description = "Save a provider key to enable chat images.";

  return (
    <SettingsGroup className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
      <div>
        <Label htmlFor={id}>Chat image generation</Label>
        {description && (
          <p
            id={`${id}-description`}
            role={selectedUnavailable ? "status" : undefined}
            className="mt-1 text-sm text-muted-foreground"
          >
            {description}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <NativeSelect
        id={id}
        aria-describedby={description ? `${id}-description` : undefined}
        value={settings.provider ?? "off"}
        disabled={saving}
        onChange={(event) => void change(event.currentTarget.value)}
      >
        <NativeSelectOption value="auto">Automatic</NativeSelectOption>
        {PROVIDERS.map(([provider, label]) => (
          <NativeSelectOption
            key={provider}
            value={provider}
            disabled={!settings.availableProviders.includes(provider)}
          >
            {label}
          </NativeSelectOption>
        ))}
        <NativeSelectOption value="off">Off</NativeSelectOption>
      </NativeSelect>
    </SettingsGroup>
  );
}
