# `@/kits/image-preview`

Drop-in fullscreen inspection for one image. It owns only local preview state
and browser export actions; it has no agent, workspace, route, or global-state
dependency.

```tsx
import { FullscreenImagePreview } from "@/kits/image-preview";

<FullscreenImagePreview src={src} alt="Preview">
  <img src={src} alt="Preview" />
</FullscreenImagePreview>;
```

Viewport behavior lives in the shared `ZoomableImage` component and immutable
`ImageCamera` backend.

To use a link instead of a thumbnail, pass `trigger` in place of `children`.
It receives an open callback and returns a single element that forwards
its ref and dialog attributes. Closing the viewer returns focus to that link.

For retained images, pass `loadImage` in place of `src`. The loader runs
when the preview opens and returns a Blob. The preview releases its display
URL on close. Copy and Download use the loaded bytes directly.
Pass `allowTransfer={false}` for a source that can display in an image element
but cannot be fetched by the browser.
