# `@/kits/audio-player`

For Grida feature authors who need single-track playback, this kit is a
drop-in player for one audio source. It owns playback, speed, seeking, volume,
metadata loading and object URL cleanup. Its compact, artwork and waveform
layouts share the same controls. It has no model, storage, route, or desktop
dependency.

Use `visualization="compact"` in paragraphs, narrow panes and chat replies.
The seek slider works as soon as the browser reads the metadata. Visible
clips up to 60 seconds and 2 MiB can show a waveform on the same slider.
The player schedules one preview at a time during idle periods, samples
at 8 kHz and keeps only the peak envelope. Larger files, unknown sizes and
decode failures keep the ordinary seek bar. Browser previews support same-origin
HTTP, blob and data URLs with a known content length. For a custom media
scheme, wrap the player or its container in
`<AudioWaveformLoader value={loadWaveform}>`. The host validates the URL,
checks file access and size, and returns normalized peaks only.

The controls and title are siblings, so the player can sit next to a link.
Pass a trusted `titleHref` and optionally `onTitleClick` to open the file.
The player suppresses browser navigation and dragging on that title.
Try the three layouts at viewer and sidebar widths in
[the gallery](/ui/components/audio-player).

The source may be a browser-loadable URL or a `Blob`/`File`. Product-specific
metadata and side effects stay with the consumer:

```tsx
import { FolderSearch } from "lucide-react";
import { AudioPlayer } from "@/kits/audio-player";

<AudioPlayer
  source={file}
  title="Generated track"
  subtitle="Lyria"
  eyebrow="AI generated track"
  details="track.mp3 · MP3 audio"
  actions={[
    {
      label: "Show in Finder",
      icon: <FolderSearch aria-hidden />,
      onSelect: revealStoredFile,
    },
  ]}
/>;
```

Pass `artwork={{ src, alt }}` when real artwork is available. Without it, the
kit renders a deliberate, platform-neutral music placeholder.
`active={false}` pauses audio and disables the play control without discarding
the current position. A file inspector can use `onDurationChange` to show the
loaded duration in seconds or clear it on error.

For short voice or sound-effect clips, select the waveform visualization:

```tsx
<AudioPlayer
  source={file}
  visualization="waveform"
  title="Generated sound effect"
  subtitle="ElevenLabs Sound Effects"
/>
```

The waveform variant decodes the complete source with the browser's Web Audio
API, reduces all channels into a normalized peak envelope, and falls back to a
regular seek slider if decoding is unavailable. URL sources must therefore be
fetchable under the page's CORS policy; Blob and File sources have no network
dependency.
