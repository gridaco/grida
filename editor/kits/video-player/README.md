# `@/kits/video-player`

Use this player for one video in a chat, file tab or preview. It uses the
browser's decoder and Grida's controls. The caller owns the URL, including
revoking any object URL after use.

```tsx
import { VideoPlayer } from "@/kits/video-player";

<VideoPlayer src={url} label="Rough cut" active={isVisible} />;
```

The player loads metadata and waits for **Play** unless `autoPlay` is set.
An optional `poster` supplies a still. Use `crossOrigin="anonymous"` for
public media served with CORS headers. Set `active={false}` to pause an
inactive tab without losing its position. Changing `src` starts a new player.
Use `onError` for a surface-specific fallback when the source fails to load.

Controls fade after 2.2 seconds of inactivity or when the pointer leaves,
including on a paused frame. Move the pointer, tap, or focus the player to
bring them back. Keyboard focus on a control, dragging a slider and an open
playback speed menu keep the controls visible.

With the player focused, Space or K toggles playback, M toggles mute and
F toggles fullscreen. Left and right seek five seconds, up and down adjust
volume, and Home and End jump to the start or finish. Controls with focus
keep their own keyboard behavior. The volume slider, picture-in-picture
and speed controls depend on available space and browser support.

Try landscape and portrait clips at viewer and sidebar widths in
[the gallery](/ui/components/video-player).
