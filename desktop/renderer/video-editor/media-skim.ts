/** Tracks the frame a media tile should show, independently of picture IO. */
export class MediaSkim<T> {
  private target?: {
    tile: T;
    frame: number;
    explicit: boolean;
    requested?: number;
  };

  static sample(frames: number, width: number, x: number) {
    if (frames <= 1 || width < 1) return;
    const offset = Math.max(0, Math.min(width, x));
    return {
      frame: Math.min(frames - 1, Math.floor((offset * frames) / width)),
      offset: Math.min(offset, width - 1),
    };
  }

  get tile() {
    return this.target?.tile;
  }

  aim(tile: T, frame: number, explicit: boolean) {
    if (!this.target || this.target.tile !== tile)
      this.target = { tile, frame, explicit };
    else {
      this.target.frame = frame;
      this.target.explicit = explicit;
    }
  }

  clear() {
    this.target = undefined;
  }

  next(held: boolean) {
    const target = this.target;
    if (!target || (held && !target.explicit)) return;
    const { frame, tile } = target;
    if (frame === target.requested) return;
    target.requested = frame;
    return {
      tile,
      frame,
      settle: (held: boolean) => {
        if (this.target !== target) return false;
        // A comment captures the frame already showing. A pending hover must
        // wait until it closes, unless the comment explicitly aims at this frame.
        if (target.explicit) return target.frame === frame;
        if (!held) return true;
        target.requested = undefined;
        return false;
      },
    };
  }
}
