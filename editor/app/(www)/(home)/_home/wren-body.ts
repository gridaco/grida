/**
 * Everything of Wren but her arms, as outlines worked out from the film's own
 * rig for every drawing, so she is sharp at any size. Owns no canvas.
 */
export class WrenBody {
  private readonly shapes: WrenBody.Shape[];
  private readonly points: Float32Array[];
  private readonly nets: Float32Array[];

  constructor(data: WrenBody.Data) {
    this.shapes = data.shapes;
    this.points = WrenBody.unpack(data.points, data.unit);
    this.nets = WrenBody.unpack(data.mesh, data.unit);
  }

  get drawings() {
    return this.points.length;
  }

  /** Paints a drawing. `net` runs after each shape with its mesh, if it has one. */
  paint(c: WrenBody.Brush, drawing: number, net?: (path: Path2D) => void) {
    const points = this.points[drawing];
    const nets = this.nets[Math.min(this.nets.length - 1, drawing)];
    let at = 0;
    let netAt = 0;
    for (const shape of this.shapes) {
      if (shape === "end") {
        c.restore();
        continue;
      }
      const path = new Path2D();
      at = WrenBody.trace(path, shape.d, points, at);
      const alpha = shape.alpha?.[drawing] ?? 1;
      if (shape.clip) {
        c.save();
        c.clip(path);
      } else if (alpha > 0) {
        c.globalAlpha = alpha;
        if (shape.multiply) c.globalCompositeOperation = "multiply";
        if (shape.fill) {
          c.fillStyle = shape.fill;
          c.fill(path);
        }
        if (shape.stroke) {
          c.strokeStyle = shape.stroke;
          c.lineWidth = shape.width ?? 1;
          c.stroke(path);
        }
        c.globalAlpha = 1;
        c.globalCompositeOperation = "source-over";
      }
      if (!shape.mesh) continue;
      if (net) {
        const lines = new Path2D();
        for (let i = 0; i < shape.mesh.length; i += 2) {
          const a = netAt + shape.mesh[i] * 2;
          const b = netAt + shape.mesh[i + 1] * 2;
          lines.moveTo(nets[a], nets[a + 1]);
          lines.lineTo(nets[b], nets[b + 1]);
        }
        net(lines);
      }
      netAt += (shape.verts ?? 0) * 2;
    }
  }

  /** Each drawing is stored as its difference from the one before. */
  static unpack(rows: number[][], unit: number): Float32Array[] {
    const sum = new Int32Array(rows[0].length);
    return rows.map((row) => {
      row.forEach((value, i) => (sum[i] += value));
      return Float32Array.from(sum, (value) => value / unit);
    });
  }

  /** Adds a path's commands, taking its points from `at` on. Returns the next. */
  static trace(
    path: Pick<Path2D, "moveTo" | "lineTo" | "bezierCurveTo" | "closePath">,
    commands: string,
    p: ArrayLike<number>,
    at = 0
  ): number {
    let i = at;
    for (const command of commands)
      if (command === "M") path.moveTo(p[i++], p[i++]);
      else if (command === "L") path.lineTo(p[i++], p[i++]);
      else if (command === "C")
        path.bezierCurveTo(p[i++], p[i++], p[i++], p[i++], p[i++], p[i++]);
      else path.closePath();
    return i;
  }
}

export namespace WrenBody {
  export type Brush = CanvasRenderingContext2D;
  /** "end" lets go of the last clip. */
  export type Shape =
    | "end"
    | {
        /** One letter per path command. */
        d: string;
        clip?: boolean;
        fill?: string;
        stroke?: string;
        width?: number;
        multiply?: boolean;
        /** For each drawing. */
        alpha?: number[];
        /** Pairs of vertices, and how many there are. */
        mesh?: number[];
        verts?: number;
      };
  export type Data = {
    shapes: Shape[];
    points: number[][];
    mesh: number[][];
    /** Steps in one pixel of the drawing. */
    unit: number;
  };
}
