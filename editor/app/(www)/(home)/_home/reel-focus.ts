/**
 * Where to look in each take of the reel, for a screen that is too tall to show
 * the whole width of the picture. 0 is its left edge and 1 its right.
 */
export class ReelFocus {
  /** First frame of the take, then frame and place. Straight lines in between. */
  private static readonly TAKES: readonly ReelFocus.Take[] = [
    [[0, 0.5]],
    // The mouse on the keys, on the wire, and the dancer.
    [
      [120, 0.41],
      [138, 0.4],
      [147, 0.36],
    ],
    [
      [152, 0.18],
      [156, 0.22],
      [165, 0.47],
      [174, 0.5],
      [219, 0.5],
      [227, 0.55],
    ],
    [
      [228, 0.62],
      [237, 0.45],
      [255, 0.49],
      [264, 0.55],
      [282, 0.58],
      [300, 0.49],
    ],
    [[301, 0.4]],
    [[333, 0.62]],
    [[360, 0.68]],
    [
      [381, 0.2],
      [396, 0.5],
    ],
    // The swift.
    [
      [431, 0.3],
      [435, 0.36],
      [444, 0.5],
      [462, 0.66],
      [478, 0.7],
    ],
    [
      [479, 0.58],
      [498, 0.53],
      [507, 0.64],
    ],
    [
      [513, 0.5],
      [525, 0.57],
      [544, 0.68],
    ],
    // The taxi and the rally car.
    [
      [545, 0.44],
      [570, 0.48],
      [579, 0.6],
      [588, 0.58],
      [597, 0.5],
    ],
    [[598, 0.61]],
    [
      [616, 0.5],
      [652, 0.44],
      [697, 0.4],
    ],
    [
      [712, 0.4],
      [724, 0.5],
      [736, 0.5],
      [742, 0.45],
      [751, 0.58],
      [761, 0.7],
    ],
    // The match.
    [[762, 0.36]],
    [
      [776, 0.74],
      [787, 0.7],
      [796, 0.52],
      [805, 0.57],
      [814, 0.56],
      [823, 0.5],
    ],
    [[840, 0.5]],
    [[847, 0.47]],
    [
      [856, 0.54],
      [868, 0.56],
      [877, 0.51],
    ],
    [[893, 0.47]],
    [
      [908, 0.57],
      [922, 0.53],
      [949, 0.53],
    ],
    [[956, 0.5]],
    [
      [994, 0.5],
      [1003, 0.4],
      [1012, 0.52],
      [1021, 0.45],
      [1030, 0.26],
      [1043, 0.3],
    ],
    // The whale.
    [
      [1044, 0.42],
      [1053, 0.54],
    ],
    [[1060, 0.68]],
    [
      [1108, 0.57],
      [1134, 0.63],
    ],
    [
      [1140, 0.74],
      [1152, 0.72],
      [1164, 0.5],
    ],
    [[1179, 0.55]],
    // The thumb, the trip around the Sun, and the wink.
    [
      [1229, 0.62],
      [1251, 0.58],
    ],
    [
      [1269, 0.61],
      [1278, 0.64],
      [1296, 0.55],
      [1305, 0.47],
      [1323, 0.5],
      [1332, 0.62],
      [1350, 0.56],
      [1386, 0.55],
      [1395, 0.4],
      [1410, 0.32],
      [1424, 0.31],
    ],
    [
      [1425, 0.56],
      [1458, 0.56],
      [1476, 0.53],
    ],
    [[1477, 0.5]],
  ];
  /** Rounds the corners between two straight lines, in frames to either side. */
  private static readonly SOFT = 6;

  static at(frame: number): number {
    const { TAKES, SOFT } = ReelFocus;
    const next = TAKES.findIndex(([[from]]) => from > frame);
    const take = TAKES[Math.max(0, (next < 0 ? TAKES.length : next) - 1)];
    // Never looks across a cut: the line stays level outside the take.
    let sum = 0;
    for (let step = -SOFT; step <= SOFT; step++)
      sum += ReelFocus.along(take, frame + step);
    return sum / (2 * SOFT + 1);
  }

  private static along(take: ReelFocus.Take, frame: number): number {
    const index = take.findIndex(([at]) => at > frame);
    if (index === 0) return take[0][1];
    if (index < 0) return take[take.length - 1][1];
    const [[from, start], [to, end]] = [take[index - 1], take[index]];
    return start + ((end - start) * (frame - from)) / (to - from);
  }
}

export namespace ReelFocus {
  export type Take = readonly [Key, ...Key[]];
  type Key = readonly [frame: number, place: number];
}
