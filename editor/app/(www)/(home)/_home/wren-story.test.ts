import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WrenBody } from "./wren-body";
import { WrenCanvas } from "./wren-canvas";
import { WrenRig } from "./wren-rig";
import { WrenStory } from "./wren-story";

const data: WrenCanvas.Data = JSON.parse(
  readFileSync("public/www/2026-12/wren/arms.json", "utf8")
);
const outlines: WrenBody.Data = JSON.parse(
  readFileSync("public/www/2026-12/wren/body.json", "utf8")
);
const still = [1, 0, 0, 1, 0, 0] as const;

describe("WrenStory", () => {
  const { GRAB, LET_GO, FOLD, LOOP, SULK, READY, HIP, LAST } = WrenStory;

  it("holds her hand, lets go, and only then waves", () => {
    expect(WrenStory.at(GRAB - 0.01)).toMatchObject({ held: 0, frame: SULK });
    expect(WrenStory.at(LET_GO - 0.01).held).toBe(1);
    expect(WrenStory.at(LET_GO + 0.4)).toMatchObject({ held: 0 });
    expect(WrenStory.at(LET_GO + 0.4).frame).toBeGreaterThan(READY);
    expect(WrenStory.at(FOLD).mesh).toBe(0);
  });

  it("never runs backwards, and ends in the pose it starts with", () => {
    let last = 0;
    for (let s = 0; s < LOOP; s += 0.02) {
      const { frame } = WrenStory.at(s);
      expect(frame).toBeGreaterThanOrEqual(last);
      last = frame;
    }
    expect(WrenStory.at(FOLD - 0.01).frame).toBe(HIP);
    expect(last).toBe(LAST);
    expect(data.frames).toHaveLength(LAST / 2 + 1);
    data.frames[LAST / 2].R.forEach((value, i) =>
      expect(value).toBeCloseTo(data.frames[SULK / 2].R[i], 0)
    );
  });

  it("takes her hand where she keeps it", () => {
    const [, upper, fore] = data.frames[SULK / 2].R;
    const { lead } = WrenStory.at(GRAB);
    expect(lead.upper).toBeCloseTo(upper, 0);
    expect(lead.fore).toBeCloseTo(upper + fore, 0);
  });

  it("waves back only when the hand was let go up high", () => {
    expect(WrenStory.after(215)).toBe(LET_GO);
    expect(WrenStory.after(120)).toBeLessThan(0);
    expect(WrenStory.at(WrenStory.after(120)).back).toBe(0);
    expect(WrenStory.at(0).back).toBe(1);
  });
});

describe("Her skeleton", () => {
  const { WIRED } = WrenCanvas;

  it("is only shown over drawings whose joints were measured", () => {
    expect(data.joints).toHaveLength(WIRED + 1);
    for (let s = -WrenStory.RETURN; s < WrenStory.LOOP; s += 0.02) {
      const { mesh, held, frame, lead } = WrenStory.at(s);
      if (mesh === 0) continue;
      const drawn = held > 0 ? WrenStory.drawing(lead.fore) : frame;
      expect(Math.floor(drawn / 2)).toBeLessThanOrEqual(WIRED);
    }
    expect(WrenStory.drawing(Infinity) / 2).toBeLessThanOrEqual(WIRED);
  });

  it("bends the arms exactly where the film does", () => {
    const from = WrenStory.SULK / 2;
    for (let cel = from; cel <= WIRED; cel++) {
      const { chest, shirt, ...arms } = data.frames[cel];
      (["R", "L"] as const).forEach((side, i) => {
        const [lift, upper, fore, wag, hand, near] = arms[side];
        const pose = { lift, upper, fore: upper + fore, wag, hand, near };
        const solved = new WrenRig(data[side]).solve(pose, shirt);
        [solved.shoulder, solved.elbow, solved.wrist].forEach((at, j) => {
          const [x, y] = WrenRig.apply(chest, at);
          const [fx, fy] = data.joints[cel][19 + i * 3 + j];
          expect(Math.hypot(x - fx, y - fy)).toBeLessThan(0.5);
        });
      });
    }
  });
});

describe("WrenRig", () => {
  const rig = new WrenRig(data.R);
  const pose = { lift: 0, wag: 0, hand: 0 };
  const pull = (
    point: WrenRig.Point,
    from: { upper: number; fore: number }
  ) => {
    const grip = rig.reach(point, 0, from);
    return { grip, ...rig.solve({ ...pose, ...grip }, still) };
  };

  it("puts the wrist where it is asked to", () => {
    for (const point of [
      [520, 700],
      [700, 480],
      [640, 380],
      [800, 640],
    ] as const) {
      const { wrist } = rig.solve(
        { ...pose, ...rig.reach(point, 0, { upper: -40, fore: 200 }) },
        still
      );
      expect(Math.hypot(wrist[0] - point[0], wrist[1] - point[1])).toBeLessThan(
        1
      );
    }
  });

  it("bends her arm the other way when her shoulder stops short", () => {
    // Taken from where she rests and pulled across her, as a visitor would.
    const target = [370, 420] as const;
    const cel = (fore: number) =>
      data.frames[Math.round(WrenStory.drawing(fore) / 2)];
    let grip = { upper: -21, fore: 114, near: 0 };
    for (let pass = 0; pass < 2; pass++) {
      const { chest, R } = cel(grip.fore);
      grip = rig.reach(WrenRig.invert(chest, target), R[0], grip);
    }
    const { chest, shirt, R } = cel(grip.fore);
    const { wrist } = rig.solve({ ...pose, lift: R[0], ...grip }, shirt);
    const [x, y] = WrenRig.apply(chest, wrist);
    expect(Math.hypot(x - target[0], y - target[1])).toBeLessThan(15);
  });

  it("keeps within her shoulder's limits and aims at what it cannot touch", () => {
    const [least, most] = WrenRig.UPPER;
    const { shoulder } = data.R;
    for (let angle = 0; angle < 360; angle += 5)
      for (const far of [60, 160, 260, 360]) {
        const turn = (angle * Math.PI) / 180;
        const x = shoulder[0] + far * Math.cos(turn);
        const y = shoulder[1] + far * Math.sin(turn);
        const { grip, wrist, elbow } = pull([x, y], { upper: -40, fore: 150 });
        expect(grip.upper).toBeGreaterThanOrEqual(least);
        expect(grip.upper).toBeLessThanOrEqual(most);
        const aim = Math.atan2(y - elbow[1], x - elbow[0]);
        const points = Math.atan2(wrist[1] - elbow[1], wrist[0] - elbow[0]);
        expect(Math.cos(aim - points)).toBeGreaterThan(0.99);
      }
  });

  it("stretches towards a point it cannot reach", () => {
    const far = rig.reach([2000, 616], 0, { upper: -40, fore: 200 });
    const { wrist } = rig.solve({ ...pose, ...far }, still);
    expect(wrist[0]).toBeGreaterThan(616 + 300);
    expect(wrist[1]).toBeCloseTo(616, -1);
  });

  it("leaves the sleeve as drawn when the arm hangs straight", () => {
    const { clip } = data.R.sleeve;
    const rest = rig.solve({ ...pose, upper: 0, fore: 0, near: 0 }, still);
    WrenRig.skin(clip, rest).forEach((value, i) =>
      expect(value).toBeCloseTo(clip.at[i], 0)
    );
  });

  it("trades one elbow key for the other as the arm swings over", () => {
    const keys = (fore: number) =>
      rig.solve({ ...pose, upper: -30, fore, near: 0 }, still).keys;
    expect(keys(100)).toMatchObject({ elbowOut: 1, elbowIn: 0 });
    expect(keys(220)).toMatchObject({ elbowOut: 0, elbowIn: 1 });
  });
});

describe("WrenBody", () => {
  const { shapes, points, mesh, unit } = outlines;
  const drawn = shapes.filter((shape) => shape !== "end");

  it("adds each drawing to the one before", () => {
    const rows = WrenBody.unpack(
      [
        [10, 20],
        [5, -10],
      ],
      10
    );
    expect(rows.map((row) => Array.from(row))).toEqual([
      [1, 2],
      [1.5, 1],
    ]);
  });

  it("has a full set of points for every drawing, and a mesh for the first", () => {
    const size = { M: 2, L: 2, C: 6, Z: 0 };
    const used = drawn
      .flatMap(({ d }) => [...d])
      .reduce((sum, key) => sum + size[key as keyof typeof size], 0);
    const verts = drawn.reduce((sum, shape) => sum + (shape.verts ?? 0), 0);
    expect(new Set(points.map((row) => row.length))).toEqual(new Set([used]));
    expect(points).toHaveLength(data.frames.length);
    expect(new Set(mesh.map((row) => row.length))).toEqual(
      new Set([verts * 2])
    );
    expect(mesh).toHaveLength(WrenCanvas.WIRED + 1);
  });

  it("lets go of every clip it takes", () => {
    let depth = 0;
    for (const shape of shapes) {
      depth += shape === "end" ? -1 : shape.clip ? 1 : 0;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });

  it("ends in the drawing she sulks in, so the loop has no jump", () => {
    const rows = WrenBody.unpack(points, unit);
    const [last, sulk] = [rows[rows.length - 1], rows[WrenStory.SULK / 2]];
    const off = last.map((value, i) => Math.abs(value - sulk[i]));
    expect(Math.max(...off)).toBeLessThan(6);
  });
});
