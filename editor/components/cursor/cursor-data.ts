import { staticImageUrl } from "@/lib/static-image-url";
import defaultImage from "../../public/assets/css-cursors-grida/default-64-x28y28-000000.png";
import lassoImage from "../../public/assets/css-cursors-grida/lasso-64-x12y12-000000.png";
import bendVertexMirrorAllImage from "../../public/assets/css-cursors-grida/bend-vertex-mirror-all-64-x12y12-000000.png";
import ewResizeImage from "../../public/assets/css-cursors-grida/ew-resize-64-x32y32-000000.png";
import nsResizeImage from "../../public/assets/css-cursors-grida/ns-resize-64-x32y32-000000.png";
import neswResizeImage from "../../public/assets/css-cursors-grida/nesw-resize-64-x32y32-000000.png";
import nwseResizeImage from "../../public/assets/css-cursors-grida/nwse-resize-64-x32y32-000000.png";
import ewResizeScaleImage from "../../public/assets/css-cursors-grida/ew-resize-scale-64-x32y32-000000.png";
import nsResizeScaleImage from "../../public/assets/css-cursors-grida/ns-resize-scale-64-x32y32-000000.png";
import neswResizeScaleImage from "../../public/assets/css-cursors-grida/nesw-resize-scale-64-x32y32-000000.png";
import nwseResizeScaleImage from "../../public/assets/css-cursors-grida/nwse-resize-scale-64-x32y32-000000.png";

export namespace cursors {
  /**
   * - size 72x72
   * - center 32x32 (0.45 * width, 0.45 * height) (0.444..)
   *
   * @preview
   * ![default](https://github.com/gridaco/grida/blob/canary/editor/public/assets/css-cursors-grida/default-64-x28y28-000000.png?raw=true)
   */
  const template_default_svg = (
    width: number = 64,
    height: number = 64,
    fill: string = "#000",
    hue: string = "#fff"
  ) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" fill="none" viewBox="0 0 64 64"><g filter="url(#a)"><path fill="${fill}" d="M26.366 30.143c-.992-2.38 1.396-4.77 3.777-3.777l18.436 7.681c2.54 1.058 2.303 4.73-.35 5.454l-5.265 1.436a2.889 2.889 0 0 0-2.027 2.027L39.5 48.228c-.724 2.654-4.396 2.89-5.454.351l-7.681-18.436Z"/><path stroke="${hue}" stroke-width="1.55" d="M27.076 29.847c-.727-1.746 1.025-3.498 2.77-2.77l18.437 7.68c1.861.777 1.688 3.47-.257 4l-5.265 1.437a3.659 3.659 0 0 0-2.567 2.567l-1.437 5.265c-.53 1.945-3.223 2.118-4 .257l-7.68-18.436Z"/></g><defs><filter id="a" width="35.777" height="35.777" x="20.357" y="22.283" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feColorMatrix in="SourceAlpha" result="hardAlpha" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"/><feOffset dy="1.926"/><feGaussianBlur stdDeviation="2.889"/><feComposite in2="hardAlpha" operator="out"/><feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.45 0"/><feBlend in2="BackgroundImageFix" result="effect1_dropShadow_3436_1176"/><feBlend in="SourceGraphic" in2="effect1_dropShadow_3436_1176" result="shape"/></filter></defs></svg>`;

  const template_rotate_svg = (angle: number) => {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="24" fill="none">
      <g filter="url(#a)" transform="rotate(${angle}, 13, 12), scale(0.75)">
        <path fill="#000" fill-rule="evenodd" d="M23 15.5h-6.43l2.65-2.79A7.72 7.72 0 0 0 13 9.5a7.72 7.72 0 0 0-6.22 3.21l2.65 2.79H3V8.75l1.74 1.83A10.5 10.5 0 0 1 13 6.5c3.32 0 6.3 1.59 8.26 4.08L23 8.75v6.75Z" clip-rule="evenodd"/>
        <path stroke="#fff" stroke-width=".75" d="M23 15.88h.38V7.8l-.65.68-1.45 1.52A10.85 10.85 0 0 0 13 6.13c-3.3 0-6.25 1.5-8.28 3.88L3.27 8.5l-.64-.68v8.07h7.67l-.6-.64-2.43-2.55A7.32 7.32 0 0 1 13 9.88c2.3 0 4.36 1.08 5.73 2.8l-2.43 2.56-.6.63H23Z"/>
      </g>
      <defs>
        <filter id="a" width="25.1" height="14.1" x=".45" y="4.95" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse">
          <feFlood flood-opacity="0" result="BackgroundImageFix"/>
          <feColorMatrix in="SourceAlpha" result="hardAlpha" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"/>
          <feOffset dy="1"/>
          <feGaussianBlur stdDeviation=".9"/>
          <feComposite in2="hardAlpha" operator="out"/>
          <feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.65 0"/>
          <feBlend in2="BackgroundImageFix" result="effect1_dropShadow_443_204"/>
          <feBlend in="SourceGraphic" in2="effect1_dropShadow_443_204" result="shape"/>
        </filter>
      </defs>
    </svg>`;
  };

  const _default_png_url = staticImageUrl(defaultImage);
  export const default_png = {
    url: _default_png_url,
    css: pngsetcss(_default_png_url, 28, 28),
  };

  const _lasso_png_url = staticImageUrl(lassoImage);
  export const lasso_png = {
    url: _lasso_png_url,
    css: pngsetcss(_lasso_png_url, 12, 12),
  };

  const _bend_vertex_mirror_all_png_url = staticImageUrl(
    bendVertexMirrorAllImage
  );
  export const bend_vertex_png = {
    url: _bend_vertex_mirror_all_png_url,
    css: pngsetcss(_bend_vertex_mirror_all_png_url, 12, 12),
  };

  const _ew_resize_png_url = staticImageUrl(ewResizeImage);
  const _ns_resize_png_url = staticImageUrl(nsResizeImage);
  const _nesw_resize_png_url = staticImageUrl(neswResizeImage);
  const _nwse_resize_png_url = staticImageUrl(nwseResizeImage);

  export const default_svg = {
    data: (
      width: number = 32,
      height: number = 32,
      fill: string = "#000",
      hue: string = "#fff"
    ) => {
      const svgData = template_default_svg(width, height, fill, hue);
      return `data:image/svg+xml;base64,${btoa(svgData)}`;
    },
    url: (
      width: number = 32,
      height: number = 32,
      fill: string = "#000",
      hue: string = "#fff"
    ) => {
      const svgData = default_svg.data(width, height, fill, hue);
      return `url(${svgData})`;
    },
    css: (
      width: number = 32,
      height: number = 32,
      fill: string = "#000",
      hue: string = "#fff"
    ) => {
      const svgData = default_svg.data(width, height, fill, hue);
      return `url(${svgData}) ${width * 0.45} ${height * 0.45}, default`;
    },
  };

  export const rotate_svg_data = (angle: number) => {
    const svgData = template_rotate_svg(angle);
    return `data:image/svg+xml;base64,${btoa(svgData)}`;
  };

  /**
   * Scale tool (K) cursor set — uses designed resize cursors.
   *
   * Files live under `editor/public/assets/css-cursors-grida/`.
   */
  const _ew_resize_scale_png_url = staticImageUrl(ewResizeScaleImage);
  const _ns_resize_scale_png_url = staticImageUrl(nsResizeScaleImage);
  const _nesw_resize_scale_png_url = staticImageUrl(neswResizeScaleImage);
  const _nwse_resize_scale_png_url = staticImageUrl(nwseResizeScaleImage);

  export const resize_handle_scale_cursor_map = {
    nw: pngsetcss(_nwse_resize_scale_png_url, 32, 32, "nwse-resize"),
    n: pngsetcss(_ns_resize_scale_png_url, 32, 32, "ns-resize"),
    ne: pngsetcss(_nesw_resize_scale_png_url, 32, 32, "nesw-resize"),
    e: pngsetcss(_ew_resize_scale_png_url, 32, 32, "ew-resize"),
    se: pngsetcss(_nwse_resize_scale_png_url, 32, 32, "nwse-resize"),
    s: pngsetcss(_ns_resize_scale_png_url, 32, 32, "ns-resize"),
    sw: pngsetcss(_nesw_resize_scale_png_url, 32, 32, "nesw-resize"),
    w: pngsetcss(_ew_resize_scale_png_url, 32, 32, "ew-resize"),
  } as const;

  export const resize_handle_cursor_map = {
    nw: pngsetcss(_nwse_resize_png_url, 32, 32, "nwse-resize"),
    n: pngsetcss(_ns_resize_png_url, 32, 32, "ns-resize"),
    ne: pngsetcss(_nesw_resize_png_url, 32, 32, "nesw-resize"),
    e: pngsetcss(_ew_resize_png_url, 32, 32, "ew-resize"),
    se: pngsetcss(_nwse_resize_png_url, 32, 32, "nwse-resize"),
    s: pngsetcss(_ns_resize_png_url, 32, 32, "ns-resize"),
    sw: pngsetcss(_nesw_resize_png_url, 32, 32, "nesw-resize"),
    w: pngsetcss(_ew_resize_png_url, 32, 32, "ew-resize"),
  } as const;

  function pngsetcss(
    url: string,
    x: number,
    y: number,
    keyword: string = "default"
  ) {
    // Always advertise the 64px asset as 2x density so it renders at 32 CSS px
    // on every display. Listing the same image as `1x` made browsers on 1x
    // displays (typical Windows) render it at 64 CSS px — visually 2x bigger
    // with the hotspot offset by half its intended distance.
    return `image-set(url("${url}") 2x) ${x / 2} ${y / 2}, ${keyword}`;
  }
}
