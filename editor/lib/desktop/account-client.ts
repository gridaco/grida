import type {
  DesktopAccountProfile,
  DesktopBillingSummaryResponse,
} from "@grida/desktop-bridge";
import { getDesktopBridge } from "./bridge";

export namespace DesktopAccountClient {
  export async function profile(): Promise<DesktopAccountProfile | null> {
    const account = getDesktopBridge()?.account;
    if (!account?.profile) throw new Error("account_unavailable");
    return account.profile();
  }

  export async function billingSummary(): Promise<DesktopBillingSummaryResponse> {
    const account = getDesktopBridge()?.account;
    if (!account?.billing_summary) throw new Error("summary_failed");
    return account.billing_summary();
  }
}
