import { WrenBody } from "./wren-body";
import { WrenRig } from "./wren-rig";

const FOLDER = "/www/2026-12/wren";
/** Her body's bones, as runs of joints. The arms have their own, drawn live. */
const CHAINS = [
  // Hips to crown.
  [0, 1, 2, 3, 4],
  // Ponytail, which swings on springs.
  [5, 6, 7, 8, 9, 10],
  // Thighs.
  [11, 12],
  [13, 14],
  // The loose locks by her face, on springs too.
  [15, 16],
  [17, 18],
] as const;
const BONE = "#0b84ff";
const JOINT = "#a9a4bd";
const MESH = "#7a4dff";
/** The mesh is there to be noticed second. */
const FAINT = 0.6;

/**
 * Paints Wren. Her body comes as outlines, one set for each drawing; her arms
 * are rigged and drawn live from the film's own bones, weights and shape keys,
 * see `arms.json`.
 */
export class WrenCanvas {
  /** The size of one drawing, which is also the unit of every position here. */
  static readonly WIDTH = 760;
  static readonly HEIGHT = 700;
  /** The last drawing that comes with a mesh and measured joints. */
  static readonly WIRED = 30;

  private readonly controller = new AbortController();
  private body: WrenBody | null = null;
  private data: WrenCanvas.Data | null = null;
  private rigs: { R: WrenRig; L: WrenRig } | null = null;
  private view = { x: 0, y: 0, scale: 1 };

  constructor(private readonly canvas: HTMLCanvasElement) {}

  async load() {
    const { signal } = this.controller;
    const read = async <T>(name: string): Promise<T> =>
      (await fetch(`${FOLDER}/${name}.json`, { signal })).json();
    const [data, body] = await Promise.all([
      read<WrenCanvas.Data>("arms"),
      read<WrenBody.Data>("body"),
    ]);
    if (signal.aborted) return;
    this.data = data;
    this.body = new WrenBody(body);
    this.rigs = { R: new WrenRig(data.R), L: new WrenRig(data.L) };
  }

  dispose() {
    this.controller.abort();
  }

  get ready() {
    return this.rigs !== null;
  }

  resize(width: number, height: number, view: WrenCanvas["view"]) {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    this.view = view;
  }

  /** From the section to the drawing, and back. */
  toDrawing(x: number, y: number): WrenRig.Point {
    const { view } = this;
    return [(x - view.x) / view.scale, (y - view.y) / view.scale];
  }
  toPage([x, y]: WrenRig.Point): WrenRig.Point {
    const { view } = this;
    return [view.x + x * view.scale, view.y + y * view.scale];
  }

  /** Her arms on a frame of the film. */
  film(frame: number): { cel: number; R: WrenRig.Pose; L: WrenRig.Pose } {
    const cel = this.cel(frame);
    const pose = (side: "R" | "L"): WrenRig.Pose => {
      const [lift, upper, fore, wag, hand, near] = this.data!.frames[cel][side];
      return { lift, upper, fore: upper + fore, wag, hand, near };
    };
    return { cel, R: pose("R"), L: pose("L") };
  }

  /** Bend her right arm so the wrist lands on a point of the drawing. */
  reach(
    point: WrenRig.Point,
    frame: number,
    from: { upper: number; fore: number }
  ) {
    const { chest, R } = this.data!.frames[this.cel(frame)];
    return this.rigs!.R.reach(WrenRig.invert(chest, point), R[0], from);
  }

  paint({ frame, right, left, mesh }: WrenCanvas.Picture): WrenCanvas.Result {
    const c = this.canvas.getContext("2d")!;
    const { view } = this;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const cel = this.cel(frame);
    const { chest, shirt, R, L } = this.data!.frames[cel];
    const solved = this.rigs!.R.solve(right, shirt);
    const wrist = WrenRig.apply(chest, solved.wrist);

    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const k = ratio * view.scale;
    c.setTransform(k, 0, 0, k, ratio * view.x, ratio * view.y);
    c.lineCap = c.lineJoin = "round";

    // The mesh spreads out from the hand.
    const spread = new Path2D();
    spread.arc(wrist[0], wrist[1], mesh * 900, 0, Math.PI * 2);
    const reveal = (draw: () => void) => {
      if (mesh <= 0) return;
      c.save();
      c.setTransform(k, 0, 0, k, ratio * view.x, ratio * view.y);
      c.clip(spread);
      draw();
      c.restore();
    };

    // She is only ever held in the first drawings, so only they have a mesh.
    this.body!.paint(
      c,
      cel,
      mesh > 0
        ? (lines) => {
            c.save();
            c.clip(spread);
            c.globalAlpha = FAINT;
            c.strokeStyle = MESH;
            c.lineWidth = 1.3;
            c.stroke(lines);
            c.restore();
          }
        : undefined
    );
    const arm = (side: "R" | "L", bones: WrenRig.Solved, hand: number) => {
      c.save();
      c.transform(...chest);
      this.fill(c, this.data![side], bones, hand);
      c.restore();
      reveal(() => {
        c.transform(...chest);
        c.globalAlpha = FAINT;
        c.strokeStyle = MESH;
        this.mesh(c, this.data![side], bones, hand);
      });
    };
    const other = this.rigs!.L.solve(left, shirt);
    arm("R", solved, R[6]);
    arm("L", other, L[6]);
    reveal(() => {
      const joints = this.data!.joints[Math.min(cel, WrenCanvas.WIRED)];
      for (const chain of CHAINS)
        this.bones(
          c,
          chain.map((joint) => joints[joint])
        );
      for (const { shoulder, elbow, wrist, tip } of [other, solved])
        this.bones(
          c,
          [shoulder, elbow, wrist, tip].map((at) => WrenRig.apply(chest, at))
        );
    });
    return { wrist, keys: solved.keys };
  }

  // Pieces

  private cel(frame: number) {
    const last = this.data!.frames.length - 1;
    return Math.min(last, Math.max(0, Math.floor(frame / 2)));
  }

  private fill(c: Ctx, arm: WrenRig.Arm, solved: WrenRig.Solved, hand: number) {
    const rigid = (d: string, bone: WrenRig.Matrix) => {
      const path = new Path2D();
      path.addPath(new Path2D(d), new DOMMatrix([...bone]));
      return path;
    };
    for (const { d, color } of arm.forearm) {
      const path = rigid(d, solved.fore);
      c.fillStyle = color;
      c.fill(path);
    }
    const palm = arm.hands[hand];
    if (palm) {
      const path = rigid(palm.fill, solved.hand);
      c.fillStyle = palm.color;
      c.fill(path);
      c.strokeStyle = "#c8603c";
      c.lineWidth = 3;
      for (const line of palm.lines) c.stroke(rigid(line, solved.hand));
    }
    const { clip, paint } = arm.sleeve;
    const sleeve = trace(clip.d, WrenRig.skin(clip, solved));
    c.save();
    c.clip(sleeve);
    c.fillStyle = "#f9e0c2";
    c.fill(sleeve);
    for (const shape of paint) {
      c.globalCompositeOperation = shape.multiply ? "multiply" : "source-over";
      c.fillStyle = shape.color!;
      c.fill(trace(shape.d, WrenRig.skin(shape, solved)));
    }
    c.restore();
  }

  private mesh(c: Ctx, arm: WrenRig.Arm, solved: WrenRig.Solved, hand: number) {
    const draw = (at: number[], edges: number[]) => {
      c.lineWidth = 1.6;
      c.beginPath();
      for (let i = 0; i < edges.length; i += 2) {
        c.moveTo(at[edges[i] * 2], at[edges[i] * 2 + 1]);
        c.lineTo(at[edges[i + 1] * 2], at[edges[i + 1] * 2 + 1]);
      }
      c.stroke();
    };
    const rigid = ({ at, edges }: WrenRig.Wire, bone: WrenRig.Matrix) => {
      const moved: number[] = [];
      for (let i = 0; i < at.length; i += 2)
        moved.push(...WrenRig.apply(bone, [at[i], at[i + 1]]));
      draw(moved, edges);
    };
    for (const { mesh } of arm.forearm) rigid(mesh, solved.fore);
    if (arm.hands[hand]) rigid(arm.hands[hand].mesh, solved.hand);
    const { mesh } = arm.sleeve;
    draw(WrenRig.skin(mesh, solved), mesh.edges);
  }

  /**
   * Bones the way animators know them: a round head where it turns, a sharp
   * end, and a dot for each joint in the gaps between.
   */
  private bones(c: Ctx, joints: readonly WrenRig.Point[]) {
    for (const [x, y] of joints) {
      c.beginPath();
      c.arc(x, y, 4, 0, Math.PI * 2);
      c.fillStyle = JOINT;
      c.fill();
    }
    c.fillStyle = BONE;
    c.strokeStyle = "#fff";
    c.lineWidth = 2;
    joints.slice(1).forEach(([bx, by], i) => {
      const [ax, ay] = joints[i];
      const length = Math.hypot(bx - ax, by - ay);
      const gap = Math.min(9, length * 0.16);
      const head = Math.min(11, length * 0.13);
      c.save();
      c.translate(ax, ay);
      c.rotate(Math.atan2(by - ay, bx - ax));
      c.beginPath();
      c.arc(gap + head, 0, head, Math.PI * 0.47, Math.PI * 1.53);
      c.lineTo(length - gap, -1.4);
      c.lineTo(length - gap, 1.4);
      c.closePath();
      c.stroke();
      c.fill();
      c.restore();
    });
  }
}

/** A path from its commands and a flat list of points. */
function trace(commands: string, at: number[]): Path2D {
  const path = new Path2D();
  WrenBody.trace(path, commands, at);
  return path;
}

type Ctx = CanvasRenderingContext2D;

export namespace WrenCanvas {
  /** Lift, upper arm, forearm, wag, hand, near, and which hand is drawn. */
  type Row = [number, number, number, number, number, number, number];
  export type Data = {
    /**
     * Where her joints are in each drawing that has a mesh, measured from
     * renders of the film with a dot pinned to every bone, springs and all.
     * The body's come first, then shoulder, elbow and wrist, right and left.
     */
    joints: WrenRig.Point[][];
    R: WrenRig.Arm;
    L: WrenRig.Arm;
    frames: {
      chest: WrenRig.Matrix;
      shirt: WrenRig.Matrix;
      R: Row;
      L: Row;
    }[];
  };
  export type Picture = {
    /** Which drawing of her body. */
    frame: number;
    right: WrenRig.Pose;
    left: WrenRig.Pose;
    mesh: number;
  };
  export type Result = { wrist: WrenRig.Point; keys: WrenRig.Keys };
}
