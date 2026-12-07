export const CommentGeometry = {
  contains({ left, right, top, bottom }, [x, y]) {
    return x >= left && x < right && y >= top && y < bottom;
  },

  clip(start, end, bounds) {
    const left = Math.max(bounds.left, Math.min(start[0], end[0]));
    const top = Math.max(bounds.top, Math.min(start[1], end[1]));
    const right = Math.min(bounds.right, Math.max(start[0], end[0]));
    const bottom = Math.min(bounds.bottom, Math.max(start[1], end[1]));
    if (left < right && top < bottom)
      return {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      };
  },

  /** The selection may extend off stage, but must contain visible stage area. */
  stageRegion(start, end, viewport, picture) {
    const box = CommentGeometry.clip(start, end, viewport);
    if (
      box &&
      Math.max(box.left, picture.left) < Math.min(box.right, picture.right) &&
      Math.max(box.top, picture.top) < Math.min(box.bottom, picture.bottom)
    )
      return box;
  },
};
