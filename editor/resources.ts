// ───────────────────────────────────────────────────────────────────────────
// Resources — symbolic references to assets under /public, organized to
// mirror the directory tree. Like Android's R class: callsites use
// `Resources.assets.<...>` instead of hardcoded paths so the asset layout
// stays the single source of truth.
//
// Layout mirrors /public/* exactly. To add a new asset, drop the file under
// /public/<path> and register a leaf here in the matching namespace.
// ───────────────────────────────────────────────────────────────────────────

import { staticImageUrl } from "@/lib/static-image-url";
import finderImage from "./public/assets/macos/icons/finder.webp";
import safariImage from "./public/assets/macos/icons/safari.webp";
import messagesImage from "./public/assets/macos/icons/messages.webp";
import mapsImage from "./public/assets/macos/icons/maps.webp";
import notesImage from "./public/assets/macos/icons/notes.webp";
import remindersImage from "./public/assets/macos/icons/reminders.webp";
import freeformImage from "./public/assets/macos/icons/freeform.webp";
import musicImage from "./public/assets/macos/icons/music.webp";
import logicProImage from "./public/assets/macos/icons/logic-pro.webp";
import xcodeImage from "./public/assets/macos/icons/xcode.webp";
import vscodeImage from "./public/assets/macos/icons/vscode.webp";
import cursorImage from "./public/assets/macos/icons/cursor.webp";
import sublimeImage from "./public/assets/macos/icons/sublime.webp";
import terminalImage from "./public/assets/macos/icons/terminal.webp";
import warpImage from "./public/assets/macos/icons/warp.webp";
import figmaImage from "./public/assets/macos/icons/figma.webp";
import blenderImage from "./public/assets/macos/icons/blender.webp";
import notionImage from "./public/assets/macos/icons/notion.webp";
import gridaImage from "./public/assets/macos/icons/grida.webp";
import trashEmptyImage from "./public/assets/macos/icons/trash-empty.webp";
import trashFullImage from "./public/assets/macos/icons/trash-full.webp";
import tahoeBeachImage from "./public/assets/macos/wallpapers/tahoe-beach.webp";

export namespace Resources {
  // TODO: brand kit. 8 files referenced by app/(www)/(brand)/brand/page.tsx.
  // Uncomment + adopt at callsite in a follow-up PR.
  // export const brand = {
  //   symbol: {
  //     light: {
  //       png: "/brand/grida-symbol-240.png",
  //       svg: "/brand/grida-symbol-240.svg",
  //     },
  //     dark: {
  //       png: "/brand/grida-symbol-240-dark.png",
  //       svg: "/brand/grida-symbol-240-dark.svg",
  //     },
  //   },
  //   wordmark: {
  //     light: {
  //       png: "/brand/grida-wordmark-400.png",
  //       svg: "/brand/grida-wordmark-400.svg",
  //     },
  //     dark: {
  //       png: "/brand/grida-wordmark-400-dark.png",
  //       svg: "/brand/grida-wordmark-400-dark.svg",
  //     },
  //   },
  // } as const;

  // TODO: brand logos. Referenced from navbar-logo, favicon, template samples.
  // export const logos = {
  //   grida: "/logos/grida.png",
  //   gridaDark: "/logos/grida-dark.png",
  //   gridaFavicon: "/logos/grida-favicon.png",
  //   gridaFaviconDark: "/logos/grida-favicon-dark.png",
  //   thebundle: "/logos/thebundle.png",
  //   thebundleDark: "/logos/thebundle-dark.png",
  // } as const;

  // TODO: misc product imagery. `abstractPlaceholder` is the hot one — 7 callers.
  // export const images = {
  //   abstractPlaceholder: "/images/abstract-placeholder.jpg",
  //   customerSupportCeo: "/images/customer-support-ceo.png",
  //   customerSupportCeoWink: "/images/customer-support-ceo-wink.png",
  //   download: "/images/download.png",
  // } as const;

  // TODO: dummy media (audio/image/video) for the canvas + media-player demos.
  // export const dummy = {
  //   audio: {
  //     mp3: "/dummy/audio/mp3/mp3-40s-700kb.mp3",
  //   },
  //   image: {
  //     png: "/dummy/image/png/png-square-transparent-1k.png",
  //   },
  //   video: {
  //     mp4: "/dummy/video/mp4/mp4-30s-5mb.mp4",
  //   },
  // } as const;

  // TODO: West (referral sub-product) marketing assets. 3 callers.
  // export const west = {
  //   logoWithType: "/west/logo-with-type.png",
  //   poster: "/west/poster.png",
  // } as const;

  export namespace assets {
    export namespace macos {
      export const icons = {
        finder: staticImageUrl(finderImage),
        safari: staticImageUrl(safariImage),
        messages: staticImageUrl(messagesImage),
        maps: staticImageUrl(mapsImage),
        notes: staticImageUrl(notesImage),
        reminders: staticImageUrl(remindersImage),
        freeform: staticImageUrl(freeformImage),
        music: staticImageUrl(musicImage),
        logicPro: staticImageUrl(logicProImage),
        xcode: staticImageUrl(xcodeImage),
        vscode: staticImageUrl(vscodeImage),
        cursor: staticImageUrl(cursorImage),
        sublime: staticImageUrl(sublimeImage),
        terminal: staticImageUrl(terminalImage),
        warp: staticImageUrl(warpImage),
        figma: staticImageUrl(figmaImage),
        blender: staticImageUrl(blenderImage),
        notion: staticImageUrl(notionImage),
        grida: staticImageUrl(gridaImage),
        trashEmpty: staticImageUrl(trashEmptyImage),
        trashFull: staticImageUrl(trashFullImage),
      } as const;

      export const wallpapers = {
        tahoeBeach: staticImageUrl(tahoeBeachImage),
      } as const;
    }
  }
}
