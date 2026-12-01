"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { AudioWaveform, FileUp, FolderSearch, X } from "lucide-react";
import { catalog as models } from "@grida/ai/catalogue";
import { Button } from "@app/ui/mira/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@app/ui/mira/components/empty";
import { AudioPlayer } from "@/kits/audio-player";
import { useDesktopBridge, type MediaItem } from "@/lib/desktop/bridge";
import { AudioCompatibility } from "../media-formats/audio-compatibility";
import { FileDownloadButton } from "../shared/file-download-button";
import {
  SoundEffectGenerationControls,
  type SoundEffectGeneratedPreview,
} from "./sound-effect-generation-controls";

/** ElevenLabs sound-effect playground with an MP3 output boundary. */
export function SoundEffectPlayground({
  initialModelId,
  modelIds,
  generationDisabled = false,
  onGenerationBusyChange,
  onStoredMediaCreated,
  onRevealStoredMedia,
}: {
  initialModelId?: models.audio.sound_effects.ModelId;
  modelIds?: readonly models.audio.sound_effects.ModelId[];
  generationDisabled?: boolean;
  onGenerationBusyChange?: (busy: boolean) => void;
  onStoredMediaCreated?: (item: MediaItem) => void;
  onRevealStoredMedia?: (item: MediaItem) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState<"local" | "generated" | null>(null);
  const [generatedModelId, setGeneratedModelId] =
    useState<models.audio.sound_effects.ModelId | null>(null);
  const [storedMedia, setStoredMedia] = useState<MediaItem | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bridge = useDesktopBridge();
  const revealLabel =
    bridge?.app.platform === "darwin" ? "Show in Finder" : "Show in folder";

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextFile = event.currentTarget.files?.[0] ?? null;
    event.currentTarget.value = "";
    if (!nextFile) return;
    setFile(nextFile);
    setSource("local");
    setGeneratedModelId(null);
    setStoredMedia(null);
  };

  const onGenerated = (result: SoundEffectGeneratedPreview) => {
    setFile(result.file);
    setSource("generated");
    setGeneratedModelId(result.modelId);
    setStoredMedia(result.storedMedia ?? null);
    if (result.storedMedia) onStoredMediaCreated?.(result.storedMedia);
  };

  const clear = () => {
    setFile(null);
    setSource(null);
    setGeneratedModelId(null);
    setStoredMedia(null);
  };

  return (
    <section
      data-testid="playground-sound-effect-generation"
      className="flex min-h-0 flex-1 flex-col"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-3 px-6 py-4">
        <h2 className="mr-2 min-w-0 text-2xl font-bold tracking-tight">SFX</h2>
        <div className="ml-auto flex items-center gap-2">
          {source === "generated" && file && <FileDownloadButton file={file} />}
          {file && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => inputRef.current?.click()}
              >
                <FileUp aria-hidden />
                Replace
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={clear}>
                <X aria-hidden />
                Clear
              </Button>
            </>
          )}
        </div>
      </header>

      <input
        ref={inputRef}
        id="sound-effect-generation-output-file"
        className="sr-only"
        tabIndex={-1}
        type="file"
        accept={AudioCompatibility.ACCEPT}
        aria-describedby="sound-effect-generation-output-help"
        onChange={onFileChange}
      />

      <div className="relative min-h-0 flex-1">
        <div className="h-full min-h-0 p-4 pb-40">
          {file ? (
            <div className="flex h-full items-center justify-center overflow-auto rounded-lg border bg-muted/20 p-6">
              <div className="w-full max-w-2xl">
                <AudioPlayer
                  source={file}
                  visualization="waveform"
                  active
                  title={
                    source === "generated"
                      ? "Generated sound effect"
                      : soundEffectTitle(file.name)
                  }
                  subtitle={
                    generatedModelId
                      ? models.audio.sound_effects.models[generatedModelId]
                          .label
                      : "Local audio"
                  }
                  eyebrow={
                    source === "generated"
                      ? "AI generated sound effect"
                      : undefined
                  }
                  details={`${file.name} · ${AudioCompatibility.probe(file).label}`}
                  actions={
                    storedMedia && onRevealStoredMedia
                      ? [
                          {
                            label: revealLabel,
                            icon: <FolderSearch aria-hidden />,
                            onSelect: () => onRevealStoredMedia(storedMedia),
                          },
                        ]
                      : []
                  }
                />
              </div>
            </div>
          ) : (
            <Empty className="h-full bg-transparent">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <AudioWaveform />
                </EmptyMedia>
                <EmptyTitle>Your sound effect will appear here</EmptyTitle>
                <EmptyDescription id="sound-effect-generation-output-help">
                  Describe the sound effect you want to create below.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-4">
          <div className="pointer-events-auto w-full">
            <SoundEffectGenerationControls
              initialModelId={initialModelId}
              modelIds={modelIds}
              onGenerated={onGenerated}
              disabled={generationDisabled}
              onBusyChange={onGenerationBusyChange}
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function soundEffectTitle(filename: string): string {
  const withoutExtension = filename.replace(/\.[^.]+$/, "").trim();
  return withoutExtension || "Untitled sound effect";
}
