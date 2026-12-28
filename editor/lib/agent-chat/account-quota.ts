/** Account allowances reported by the agent. IDs are opaque and scoped to
 * this snapshot. Missing measurements are unknown, including balances. */
export type AccountQuota = {
  pools: {
    poolId: string;
    label?: string;
    meters: {
      meterId: string;
      label?: string;
      window?: string;
      usedPercent?: number;
      used?: number;
      limit?: number;
      remaining?: number;
      unit?: string;
      /** Unix time in milliseconds. */
      resetsAt?: number;
    }[];
  }[];
};
