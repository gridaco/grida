// GRIDA-SEC-004 / GRIDA-SEC-006 — fixed hosted reads and scoped media custody.
// GRIDA-GG: desktop
import {
  DesktopLibrary,
  type DesktopAccountProfile,
  type DesktopBillingSummaryResponse,
  type DesktopGatewayMediaState,
} from "@grida/desktop-bridge";
import {
  DesktopGatewayGrantUnavailable,
  type DesktopAccountSession,
  type DesktopGatewayGrant,
} from "./account-session";
import { servicesSidecarClient } from "./services-sidecar-client";

export class DesktopWorkbenchServices {
  readonly #origin: string;
  #gatewayWrite: Promise<unknown> = Promise.resolve();
  #gatewayEpoch = 0;

  constructor(
    baseUrl: string,
    private readonly account: DesktopAccountSession,
    private readonly fetchHosted: (
      url: string,
      init: RequestInit
    ) => Promise<Response>
  ) {
    this.#origin = new URL(baseUrl).origin;
  }

  async libraryPage(
    raw: unknown,
    signal: AbortSignal
  ): Promise<DesktopLibrary.Page> {
    const input = DesktopLibrary.parseRequest(raw);
    if (!input || !("range" in input))
      throw new Error("library_request_invalid");
    return this.#request(
      DesktopLibrary.path,
      signal,
      DesktopLibrary.readPage,
      input
    );
  }

  async libraryReferences(
    ids: unknown,
    signal: AbortSignal
  ): Promise<DesktopLibrary.References> {
    const input = DesktopLibrary.parseRequest({ kind: "references", ids });
    if (input?.kind !== "references")
      throw new Error("library_request_invalid");
    return this.#request(
      DesktopLibrary.path,
      signal,
      (response) =>
        DesktopLibrary.readReferences(response, input.ids, this.#origin),
      input
    );
  }

  async openLibraryReference(
    id: unknown,
    signal: AbortSignal,
    sha256?: string
  ): Promise<DesktopLibrary.OpenReference> {
    const input = DesktopLibrary.parseRequest({
      kind: "open_reference",
      id,
      sha256,
    });
    if (input?.kind !== "open_reference")
      throw new Error("library_request_invalid");
    return this.#request(
      DesktopLibrary.path,
      signal,
      DesktopLibrary.readOpenReference,
      input
    );
  }

  async libraryPreview(
    id: unknown,
    signal: AbortSignal,
    sha256?: string
  ): Promise<DesktopLibrary.Attachment | null> {
    const input = DesktopLibrary.parseRequest({ kind: "preview", id, sha256 });
    if (input?.kind !== "preview") throw new Error("library_request_invalid");
    return this.#request(
      DesktopLibrary.path,
      signal,
      DesktopLibrary.readPreview,
      input
    );
  }

  async libraryAttachment(
    raw: unknown,
    signal: AbortSignal
  ): Promise<DesktopLibrary.Attachment | null> {
    const input = DesktopLibrary.parseRequest({ kind: "attachment", id: raw });
    if (!input) throw new Error("library_request_invalid");
    return this.#request(
      DesktopLibrary.path,
      signal,
      DesktopLibrary.readAttachment,
      input
    );
  }

  async profile(signal: AbortSignal): Promise<DesktopAccountProfile | null> {
    return this.#request(
      "/desktop/auth/me",
      signal,
      async (response, subject) => {
        if (!response.ok) throw new Error("account_unavailable");
        const { user } = (await response.json()) as {
          user?: { id?: unknown; email?: unknown; name?: unknown } | null;
        };
        if (user === null) return null;
        if (!user || user.id !== subject)
          throw new Error("account_unavailable");
        return {
          email: typeof user.email === "string" ? user.email : null,
          name: typeof user.name === "string" ? user.name : null,
        };
      }
    );
  }

  async billingSummary(
    signal: AbortSignal
  ): Promise<DesktopBillingSummaryResponse> {
    return this.#request(
      "/desktop/billing/summary",
      signal,
      async (response) => {
        if (!response.ok) throw new Error("summary_failed");
        const summary =
          (await response.json()) as DesktopBillingSummaryResponse;
        if (
          summary.state === "signed_out" ||
          summary.state === "no_organization"
        )
          return { state: summary.state };
        if (summary.state !== "ready") throw new Error("summary_failed");
        const { organization, plan, credits, manage_path } = summary;
        const manage = new URL(manage_path, this.#origin);
        const expected = `/organizations/${encodeURIComponent(organization.name)}/settings/billing`;
        if (manage.href !== `${this.#origin}${expected}`)
          throw new Error("summary_failed");
        return {
          state: "ready",
          organization: {
            id: organization.id,
            name: organization.name,
            display_name: organization.display_name,
          },
          plan,
          credits: {
            balance_cents: credits.balance_cents,
            entitled: credits.entitled,
            blocked_reason: credits.blocked_reason,
            as_of: credits.as_of,
          },
          manage_path: manage.href,
        };
      }
    );
  }

  ensureGateway(signal: AbortSignal): Promise<DesktopGatewayMediaState> {
    const epoch = this.#gatewayEpoch;
    return this.#enqueueGateway(async () => {
      if (epoch !== this.#gatewayEpoch || signal.aborted)
        return { kind: "error" };
      let grant: DesktopGatewayGrant | undefined;
      try {
        await this.account.withGatewayGrant(
          undefined,
          (value) => {
            grant = value;
          },
          signal
        );
        if (
          !grant?.organizationName ||
          !grant.isCurrent() ||
          signal.aborted ||
          epoch !== this.#gatewayEpoch
        )
          return { kind: "error" };
        const organization = {
          id: grant.organizationId,
          name: grant.organizationName,
        };
        await servicesSidecarClient.gridaGatewaySession.set({
          access_token: grant.token,
          expires_at: grant.expiresAt,
          organization,
        });
        if (
          !grant.isCurrent() ||
          signal.aborted ||
          epoch !== this.#gatewayEpoch
        )
          return { kind: "error" };
        return { kind: "active", expires_at: grant.expiresAt, organization };
      } catch (error) {
        const kind =
          error instanceof DesktopGatewayGrantUnavailable
            ? error.kind
            : "error";
        if (kind !== "error")
          await servicesSidecarClient
            .clearGridaGatewaySession()
            .catch(() => {});
        return { kind };
      }
    });
  }

  clearGateway(): Promise<void> {
    this.#gatewayEpoch++;
    // A clear waits for any active push so a late response cannot re-seed it.
    return this.#enqueueGateway(() =>
      servicesSidecarClient.clearGridaGatewaySession()
    );
  }

  gatewayStatus() {
    return servicesSidecarClient.gridaGatewaySession.status();
  }

  #enqueueGateway<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#gatewayWrite.then(run);
    this.#gatewayWrite = next.catch(() => {});
    return next;
  }

  async #request<T>(
    path: string,
    signal: AbortSignal,
    read: (response: Response, subject: string) => Promise<T>,
    input?: DesktopLibrary.Request
  ): Promise<T> {
    const subject = this.account.currentSubject();
    if (!subject) throw new Error("account_unavailable");
    const response = await this.fetchHosted(new URL(path, this.#origin).href, {
      credentials: "include",
      cache: "no-store",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      ...(input && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    });
    try {
      if (response.redirected || subject !== this.account.currentSubject())
        throw new Error("account_unavailable");
      const data = await read(response, subject);
      if (subject !== this.account.currentSubject())
        throw new Error("account_unavailable");
      return data;
    } finally {
      if (response.body && !response.bodyUsed)
        void response.body.cancel().catch(() => {});
    }
  }
}
