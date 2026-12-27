type Point = WrenRig.Point;
type Matrix = WrenRig.Matrix;

const turn = (degrees: number, [x, y]: Point): Matrix => {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [c, s, -s, c, x - c * x + s * y, y - s * x - c * y];
};
const move = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
const chain = (...matrices: Matrix[]): Matrix =>
  matrices.reduce((m, n) => [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ]);
const apply = (m: Matrix, [x, y]: Point): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];
/** Up between the first two stops, down between the last two. */
const hat = (v: number, [a, b, c, d]: readonly number[]) =>
  Math.max(0, Math.min(1, (v - a) / (b - a), (d - v) / (d - c)));

/**
 * One of Wren's arms, worked out the way her film does it: bones first, then
 * the sleeve's shape keys, then the sleeve skinned to the bones. Owns no DOM.
 */
export class WrenRig {
  /** How far her upper arm turns either way, in degrees. */
  static readonly UPPER = [-165, 12] as const;
  /** What it costs to stop a unit short, next to a degree of turning. */
  private static readonly MISS = 2;

  constructor(readonly arm: WrenRig.Arm) {}

  /** Bones and shape keys for a pose, in the space of her chest. */
  solve(pose: WrenRig.Pose, shirt: Matrix): WrenRig.Solved {
    const { shoulder, elbow, wrist, near, cuff } = this.arm;
    const bent = WrenRig.wrap(pose.fore - pose.upper);
    const bentHand = WrenRig.wrap(pose.fore - pose.upper + pose.wag);
    const keys: WrenRig.Keys = {
      near: pose.near,
      elbowOut: hat(bent, [0, 100, 140, 180]),
      elbowIn: hat(bent, [-180, -140, -100, 0]),
      cuffTurn: WrenRig.cuffTurn(bentHand),
    };
    const upper = chain(move(0, pose.lift), turn(pose.upper, shoulder));
    const hinge: Point = [
      elbow[0] + (shoulder[0] - elbow[0]) * pose.near,
      elbow[1] + (shoulder[1] - elbow[1]) * pose.near,
    ];
    const fore = chain(
      upper,
      move(near[0] * pose.near, near[1] * pose.near),
      turn(pose.fore - pose.upper + pose.wag, elbow)
    );
    return {
      keys,
      bones: [
        shirt,
        upper,
        ...cuff.map((by) => chain(upper, turn(by * keys.cuffTurn, hinge))),
      ],
      fore,
      hand: chain(fore, turn(pose.hand, wrist)),
      shoulder: apply(upper, shoulder),
      elbow: apply(fore, elbow),
      wrist: apply(fore, wrist),
      tip: apply(chain(fore, turn(pose.hand, wrist)), [
        wrist[0] + (wrist[0] - elbow[0]) * 0.5,
        wrist[1] + (wrist[1] - elbow[1]) * 0.5,
      ]),
    };
  }

  /** Bend the arm so the wrist lands on a point, or as close as it can. */
  reach(
    [x, y]: Point,
    lift: number,
    from: { upper: number; fore: number }
  ): { upper: number; fore: number; near: number } {
    const { shoulder, elbow, wrist } = this.arm;
    const upperRest = Math.atan2(
      elbow[1] - shoulder[1],
      elbow[0] - shoulder[0]
    );
    const foreRest = Math.atan2(wrist[1] - elbow[1], wrist[0] - elbow[0]);
    const full = Math.hypot(elbow[0] - shoulder[0], elbow[1] - shoulder[1]);
    const lower = Math.hypot(wrist[0] - elbow[0], wrist[1] - elbow[1]);
    const dx = x - shoulder[0];
    const dy = y - shoulder[1] - lift;
    const distance = Math.max(1, Math.hypot(dx, dy));
    // The upper arm points a little at the viewer until she has to stretch.
    const near = 0.24 * (1 - hat(distance, [160, 290, 1e6, 1e6 + 1]));
    const above = full * (1 - near);
    const d = Math.min(
      above + lower - 1,
      Math.max(Math.abs(above - lower) + 6, distance)
    );
    const inner = Math.acos(
      (above * above + d * d - lower * lower) / (2 * above * d)
    );
    const heading = Math.atan2(dy, dx);
    const [least, most] = WrenRig.UPPER;
    const [a, b] = [1, -1].map((side) => {
      const free = WrenRig.wrap(
        ((heading + side * inner - upperRest) * 180) / Math.PI
      );
      const upper = Math.min(most, Math.max(least, free));
      // The forearm is aimed from where the elbow really ends up.
      const u = upperRest + (upper * Math.PI) / 180;
      const ex = above * Math.cos(u);
      const ey = above * Math.sin(u);
      const f = Math.atan2(
        d * Math.sin(heading) - ey,
        d * Math.cos(heading) - ex
      );
      const miss = Math.hypot(
        ex + lower * Math.cos(f) - d * Math.cos(heading),
        ey + lower * Math.sin(f) - d * Math.sin(heading)
      );
      return {
        upper,
        fore: (((((f - foreRest) * 180) / Math.PI) % 360) + 360) % 360,
        // Her elbow hangs low, and does not flip without a good reason: her
        // shoulder may not turn far enough for one of the two to get there.
        cost:
          Math.abs(upper + 40) +
          0.6 * Math.abs(upper - from.upper) +
          WrenRig.MISS * miss,
      };
    });
    const { upper, fore } = a.cost <= b.cost ? a : b;
    return { upper, fore, near };
  }

  /** Move points by the shape keys, then by the bones that hold them. */
  static skin(
    { at, keys, skin }: WrenRig.Skinned,
    { keys: weights, bones }: WrenRig.Solved
  ): number[] {
    const by = [weights.near, weights.elbowOut, weights.elbowIn];
    const out: number[] = [];
    for (let i = 0; i < at.length; i += 2) {
      let x = at[i];
      let y = at[i + 1];
      keys.forEach((key, k) => {
        x += by[k] * (key[i] - at[i]);
        y += by[k] * (key[i + 1] - at[i + 1]);
      });
      let px = 0;
      let py = 0;
      bones.forEach((bone, b) => {
        const weight = skin[(i / 2) * bones.length + b];
        if (weight === 0) return;
        const [qx, qy] = apply(bone, [x, y]);
        px += weight * qx;
        py += weight * qy;
      });
      out.push(px, py);
    }
    return out;
  }

  static wrap(degrees: number): number {
    const v = ((degrees % 360) + 360) % 360;
    return v > 180 ? v - 360 : v;
  }

  /** The cuff follows the elbow, then lets go as the arm folds shut. */
  private static cuffTurn(angle: number): number {
    const size = Math.abs(angle);
    const folded = size <= 140 ? size / 100 : (1.4 * (180 - size)) / 40;
    return Math.sign(angle) * folded;
  }

  static invert([a, b, c, d, e, f]: Matrix, [x, y]: Point): Point {
    const det = a * d - b * c;
    return [
      (d * (x - e) - c * (y - f)) / det,
      (a * (y - f) - b * (x - e)) / det,
    ];
  }

  static apply = apply;
}

export namespace WrenRig {
  export type Point = readonly [number, number];
  /** The canvas order: a, b, c, d, e, f. */
  export type Matrix = readonly [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  export type Pose = {
    /** The shoulder's shrug. */
    lift: number;
    /** Degrees on the page, not relative to each other. */
    upper: number;
    fore: number;
    wag: number;
    hand: number;
    near: number;
  };
  export type Keys = {
    near: number;
    elbowOut: number;
    elbowIn: number;
    cuffTurn: number;
  };
  export type Skinned = {
    at: number[];
    keys: number[][];
    skin: number[];
  };
  export type Painted = Skinned & {
    /** One letter per path command. */
    d: string;
    color?: string;
    multiply?: boolean;
  };
  export type Wire = { at: number[]; edges: number[] };
  export type Rigid = { color: string; mesh: Wire };
  export type Arm = {
    shoulder: Point;
    elbow: Point;
    wrist: Point;
    near: Point;
    cuff: number[];
    sleeve: { clip: Painted; mesh: Wire & Skinned; paint: Painted[] };
    forearm: (Rigid & { d: string })[];
    hands: (Rigid & { fill: string; lines: string[] })[];
  };
  export type Solved = {
    keys: Keys;
    bones: Matrix[];
    fore: Matrix;
    hand: Matrix;
    shoulder: Point;
    elbow: Point;
    wrist: Point;
    /** The end of the hand. */
    tip: Point;
  };
}
