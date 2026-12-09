"use client";

import { useEffect, useId, useState } from "react";
import { Label } from "@app/ui/components/label";
import {
  NativeSelect,
  NativeSelectOption,
} from "@app/ui/components/native-select";
import {
  isDesktopImageGenerationProvider,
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
    if (value !== "off" && !isDesktopImageGenerationProvider(value)) return;
    setSaving(true);
    setError(null);
    try {
      setSettings(await api.set(value === "off" ? null : value));
    } catch {
      setError(
        "Couldn’t save the chat image provider. Check your provider key and try again."
      );
    } finally {
      setSaving(false);
    }
  }

  const selectedUnavailable =
    settings.provider !== null &&
    !settings.availableProviders.includes(settings.provider);

  return (
    <SettingsGroup className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
      <div>
        <Label htmlFor={id}>Chat image generation</Label>
        <p
          id={`${id}-description`}
          className="mt-1 text-sm text-muted-foreground"
        >
          Chat images are billed to this provider.
        </p>
        {selectedUnavailable && (
          <p role="status" className="mt-1 text-sm text-muted-foreground">
            The selected provider is unavailable.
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
        aria-describedby={`${id}-description`}
        value={settings.provider ?? "off"}
        disabled={saving}
        onChange={(event) => void change(event.currentTarget.value)}
      >
        <NativeSelectOption value="off">Off</NativeSelectOption>
        {PROVIDERS.map(([provider, label]) => (
          <NativeSelectOption
            key={provider}
            value={provider}
            disabled={!settings.availableProviders.includes(provider)}
          >
            {label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </SettingsGroup>
  );
}
