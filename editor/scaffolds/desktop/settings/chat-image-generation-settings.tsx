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
import { useChatGptSubscription } from "@/lib/desktop/chatgpt-subscription-react";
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
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const chatgptStatus = useChatGptSubscription();

  useEffect(() => {
    if (saving) return;
    let active = true;
    void api.get().then(
      (value) => {
        if (!active) return;
        setSettings(value);
        setLoadError(false);
      },
      () => {
        if (active) setLoadError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [api, chatgptStatus, providerKeysRevision, saving]);

  if (!settings)
    return loadError ? (
      <p role="alert" className="text-sm text-destructive">
        Couldn’t load the preferred media provider.
      </p>
    ) : null;

  async function change(value: string) {
    const provider = value === "off" ? null : value;
    if (!isDesktopChatImageGenerationPreference(provider)) return;
    setSaving(true);
    setSaveError(false);
    try {
      setSettings(await api.set(provider));
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  const subscription = settings.chatgptSubscription;
  const usesSubscription = settings.provider === "chatgpt-subscription";
  const selectedProvider =
    settings.provider === "openrouter" || settings.provider === "vercel"
      ? settings.provider
      : undefined;
  const selectedUnavailable =
    (usesSubscription && !subscription?.ready) ||
    (selectedProvider != null &&
      !settings.availableProviders.includes(selectedProvider));
  const selectedLabel = PROVIDERS.find(
    ([provider]) => provider === selectedProvider
  )?.[1];
  let description: string | undefined;
  if (settings.provider === null)
    description = "Turns off new media generation in chats.";
  else if (usesSubscription)
    description = subscription?.ready
      ? "Prefers your ChatGPT plan for eligible images in project chats. Other media can use a compatible configured provider."
      : "ChatGPT Subscription is unavailable. Check your connection in LLM Providers.";
  else if (selectedUnavailable)
    description = "The selected provider is unavailable.";
  else if (settings.provider === "auto" && subscription?.ready)
    description =
      "Automatic prefers your ChatGPT plan for text-to-image PNGs in eligible project chats. Other requests use a compatible saved provider.";
  else if (settings.provider === "auto")
    description = settings.availableProviders.length
      ? "Chooses a configured provider that supports your chat media request."
      : "Save a provider key to enable media generation in chats.";
  else if (selectedLabel)
    description = `Prefers ${selectedLabel} for chat media it supports. Other media can use a compatible configured provider.`;

  return (
    <SettingsGroup className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
      <div>
        <Label htmlFor={id}>Preferred media provider</Label>
        {description && (
          <p
            id={`${id}-description`}
            role={selectedUnavailable ? "status" : undefined}
            className="mt-1 text-sm text-muted-foreground"
          >
            {description}
          </p>
        )}
        {(loadError || saveError) && (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {saveError
              ? "Couldn’t save the preferred media provider. Check its connection and try again."
              : "Couldn’t refresh the preferred media provider."}
          </p>
        )}
        {subscription && !subscription.ready && !usesSubscription && (
          <p className="mt-1 text-sm text-muted-foreground">
            Connect ChatGPT in LLM Providers to use your plan for chat images.
          </p>
        )}
      </div>
      <NativeSelect
        id={id}
        aria-describedby={description ? `${id}-description` : undefined}
        value={
          usesSubscription && !subscription
            ? "off"
            : (settings.provider ?? "off")
        }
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
        {subscription && (
          <NativeSelectOption
            value="chatgpt-subscription"
            disabled={!subscription.ready}
          >
            ChatGPT Subscription
          </NativeSelectOption>
        )}
        <NativeSelectOption value="off">Off</NativeSelectOption>
      </NativeSelect>
    </SettingsGroup>
  );
}
