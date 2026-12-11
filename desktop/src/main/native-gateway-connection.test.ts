// GRIDA-SEC-006 — the account-scoped bearer stays in the main connector.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import type {
  DesktopAccountSession,
  DesktopGatewayGrant,
} from "./account-session";
import { NativeGatewayConnection } from "./native-gateway-connection";
import type { NativeGatewayJobNetwork } from "./native-gateway-connection";
import type { NativeProviderNetwork } from "./native-provider-egress";
import { NativeAgentProcess } from "./native-agent-process";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeChatIpc } from "./native-chat-ipc";
import { IPC_CHANNELS } from "../bridge/contract";
import { NativeEditorSurfaceEndpoints } from "./native-editor-surfaces";

const origin = "https://grida.test";
const target = `${origin}/api/v1/ai/chat/completions`;
const body = Buffer.from("{}");

function fixture(first?: Partial<DesktopGatewayGrant>) {
  const grant = {
    token: "synthetic.fixture.initial",
    expiresAt: Date.now() + 120_000,
    subject: "fixture-user",
    organizationId: 12,
    isCurrent: () => true,
    ...first,
  };
  const mint = vi.fn<DesktopAccountSession["withGatewayGrant"]>(
    async (_, accept) => accept(grant)
  );
  const dispatch = vi.fn<
    (body: Buffer, signal: AbortSignal) => Promise<Response>
  >(async () => new Response("fixture"));
  const prepare = vi.fn<NativeProviderNetwork["prepare"]>(() => dispatch);
  return {
    grant,
    mint,
    dispatch,
    prepare,
    options: {
      origin,
      account: { withGatewayGrant: mint },
      network: { prepare },
    },
  };
}

it("keeps the enforced cost header and exact capped route through bearer injection", async () => {
  const f = fixture();
  const owner = await NativeGatewayConnection.open(f.options);
  const capped = target + "/capped";
  expect(owner.prepare(capped, new Headers())).toBeNull();
  expect(
    owner.prepare(target, new Headers({ "x-gg-max-cost-mills": "1" }))
  ).toBeNull();
  for (const value of ["0", "-1", "NaN", "1000000000000000000", "1e3"]) {
    expect(
      owner.prepare(capped, new Headers({ "x-gg-max-cost-mills": value }))
    ).toBeNull();
  }
  const dispatch = owner.prepare(
    capped,
    new Headers({ "x-gg-max-cost-mills": "1.000000000000000001" })
  );
  expect(dispatch).not.toBeNull();
  await dispatch!(body, new AbortController().signal);
  expect(f.prepare.mock.calls[0][0]).toBe(capped);
  expect(f.prepare.mock.calls[0][1].get("x-gg-max-cost-mills")).toBe(
    "1.000000000000000001"
  );
  expect(f.prepare.mock.calls[0][1].get("authorization")).toBe(
    "Bearer synthetic.fixture.initial"
  );
  owner.close();
});

it("injects only the current scoped bearer into the fixed Gateway chat request", async () => {
  let live = true;
  const owner = fixture({ isCurrent: () => live });
  const connection = await NativeGatewayConnection.open(owner.options);
  expect(connection.scope).toMatch(/^[a-f0-9]{64}$/);
  expect(connection.endpoint).toBe(`${origin}/api/v1/ai`);
  expect(JSON.stringify(connection)).not.toContain("synthetic.fixture.initial");
  expect(connection.prepare(`${target}?extra=1`, new Headers())).toBeNull();
  expect(
    connection.prepare(
      target,
      new Headers({ authorization: "Bearer untrusted" })
    )
  ).toBeNull();
  const headers = new Headers({ accept: "text/event-stream" });
  const request = connection.prepare(target, headers)!;
  expect(await request(body, new AbortController().signal)).toBeInstanceOf(
    Response
  );
  expect(headers.has("authorization")).toBe(false);
  expect(owner.prepare.mock.calls[0][0]).toBe(target);
  expect(owner.prepare.mock.calls[0][1].get("authorization")).toBe(
    "Bearer synthetic.fixture.initial"
  );
  expect(owner.prepare.mock.calls[0][1].get("x-grida-billing-receipt")).toBe(
    "1"
  );
  expect(owner.dispatch).toHaveBeenCalledTimes(1);
  live = false;
  expect(await request(body, new AbortController().signal)).toBeNull();
  expect(owner.dispatch).toHaveBeenCalledTimes(1);
  connection.close();
});

it("shares renewal within the captured account and organization", async () => {
  const owner = fixture({ expiresAt: Date.now() + 1_000 });
  const connection = await NativeGatewayConnection.open(owner.options);
  const replacement = Promise.withResolvers<void>();
  owner.mint.mockImplementationOnce(async (_, accept) => {
    await replacement.promise;
    accept({
      ...owner.grant,
      token: "synthetic.fixture.renewed",
      expiresAt: Date.now() + 120_000,
    });
  });
  const request = connection.prepare(target, new Headers())!;
  const signal = new AbortController().signal;
  const attempts = [request(body, signal), request(body, signal)];
  expect(owner.mint).toHaveBeenCalledTimes(2);
  expect(owner.mint.mock.calls[1][0]).toBe(12);
  expect(owner.dispatch).not.toHaveBeenCalled();
  replacement.resolve();
  await Promise.all(attempts);
  expect(owner.dispatch).toHaveBeenCalledTimes(2);
  expect(
    owner.prepare.mock.calls.map(([, headers]) => headers.get("authorization"))
  ).toEqual(Array(2).fill("Bearer synthetic.fixture.renewed"));
  connection.close();
});

it("does not dispatch after a scope change, a cancelled request, or close during renewal", async () => {
  const owner = fixture({ expiresAt: Date.now() + 1_000 });
  const connection = await NativeGatewayConnection.open(owner.options);
  const request = connection.prepare(target, new Headers())!;
  const signal = new AbortController();
  signal.abort();
  expect(await request(body, signal.signal)).toBeNull();
  owner.mint.mockImplementationOnce(async (_, accept) =>
    accept({
      ...owner.grant,
      subject: "someone-else",
      expiresAt: Date.now() + 120_000,
    })
  );
  expect(await request(body, new AbortController().signal)).toBeNull();
  const replacement = Promise.withResolvers<void>();
  owner.mint.mockImplementationOnce(async (_, accept) => {
    await replacement.promise;
    accept({ ...owner.grant, expiresAt: Date.now() + 120_000 });
  });
  const pending = request(body, new AbortController().signal);
  connection.close();
  replacement.resolve();
  expect(await pending).toBeNull();
  expect(owner.dispatch).not.toHaveBeenCalled();
});

it("reads only exact job billing and discards a response after account withdrawal", async () => {
  let live = true;
  const owner = fixture({ isCurrent: () => live });
  const jobNetwork = vi.fn<NativeGatewayJobNetwork>(async () =>
    Response.json({
      id: "req_accepted",
      request_id: "req_accepted",
      billing: { status: "settled", charged_mills: "0" },
      result: { private: "ignored" },
    })
  );
  const connection = await NativeGatewayConnection.open({
    ...owner.options,
    jobNetwork,
  });
  const signal = new AbortController().signal;
  try {
    await expect(
      connection.readJobBilling("../arbitrary", signal)
    ).resolves.toEqual({ kind: "unavailable" });
    expect(jobNetwork).not.toHaveBeenCalled();
    await expect(
      connection.readJobBilling("req_accepted", signal)
    ).resolves.toEqual({ kind: "settled", chargedMills: "0" });
    expect(jobNetwork).toHaveBeenLastCalledWith(
      "req_accepted",
      owner.grant.token,
      expect.any(AbortSignal)
    );
    await expect(
      connection.readJobBilling("req_other", signal)
    ).resolves.toEqual({ kind: "unavailable" });
    jobNetwork.mockImplementationOnce(async () => {
      live = false;
      return Response.json({
        id: "req_accepted",
        request_id: "req_accepted",
        billing: { status: "settled", charged_mills: "3" },
      });
    });
    await expect(
      connection.readJobBilling("req_accepted", signal)
    ).resolves.toEqual({ kind: "unavailable" });
    expect(owner.dispatch).not.toHaveBeenCalled();
  } finally {
    connection.close();
  }
});

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
it.skipIf(!resourcesPath)(
  "retains only the exact Gateway billing receipt across native restart",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-gateway-receipt-")
    );
    const cwd = path.join(root, "workspace");
    const stateDirectory = path.join(root, "state");
    const genericDirectory = path.join(root, "generic");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    let billing: {
      status: "pending" | "settled";
      charged_mills: string | null;
    } = { status: "pending", charged_mills: null };
    const jobNetwork = vi.fn<NativeGatewayJobNetwork>(async (requestId) =>
      Response.json({ id: requestId, request_id: requestId, billing })
    );
    const connection = await NativeGatewayConnection.open({
      ...owner.options,
      jobNetwork,
    });
    const { gatewayScope, gatewayJobBilling, ...generic } =
      connection.launch("fixture");
    const scope = createHash("sha256")
      .update(
        JSON.stringify(["supervised-gg-chat-scope-v1", origin, gatewayScope])
      )
      .digest("hex");
    const observations = [
      { request_id: "req_settled", status: "settled", charged_mills: "0.125" },
      { request_id: "req_pending", status: "pending", charged_mills: null },
      { request_id: "req_other", status: "settled", charged_mills: "7" },
      { request_id: "req_zero", status: "settled", charged_mills: "0" },
      { request_id: "req_interrupted", status: "pending", charged_mills: null },
      { request_id: "req_recovered", status: "settled", charged_mills: "0.5" },
      { request_id: "req_generic", status: "settled", charged_mills: "9" },
    ];
    const requestIds = [
      "req_settled",
      "req_pending",
      "req_mismatch",
      "req_zero",
      "req_interrupted",
      "req_recovered",
      "req_generic",
    ];
    let calls = 0;
    owner.dispatch.mockImplementation(async () => {
      const index = calls++;
      const frame = {
        id: "fixture-completion",
        choices: [
          {
            index: 0,
            delta: { content: "Fixture answer." },
            finish_reason: "stop",
          },
        ],
        grida_billing: { version: 1, ...observations[index] },
      };
      const done =
        requestIds[index] === "req_interrupted" ? "" : "data: [DONE]\n\n";
      return new Response(`data: ${JSON.stringify(frame)}\n\n${done}`, {
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": requestIds[index],
        },
      });
    });
    const open = (directory: string, trusted: boolean) =>
      NativeAgentProcess.start({
        ...(trusted
          ? { ...generic, gatewayScope, gatewayJobBilling }
          : generic),
        resourcesPath: resourcesPath!,
        stateDirectory: directory,
      });
    const retainedAttempts = (directory: string, session: string) => {
      const db = new DatabaseSync(path.join(directory, "agent.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare(
            "SELECT id, CAST(head AS TEXT) AS head FROM turns WHERE session = ? ORDER BY ordinal"
          )
          .all(session);
        // Each operation is its own row beside the turn's head.
        const parts = db.prepare(
          "SELECT CAST(body AS TEXT) AS body FROM turn_parts WHERE session = ? AND turn = ? AND key LIKE 'o/%' ORDER BY key"
        );
        return rows.flatMap(({ id, head }) => {
          const turn = JSON.parse(String(head));
          // Envelope payloads are stored as padded standard base64.
          type Receipt = { schema: string; bytes: string };
          const operations = parts
            .all(session, String(id))
            .map(({ body }) => JSON.parse(String(body))) as Array<{
            record: { id: string };
            attempts: Array<{
              id: string;
              outcome: {
                value: { receipt: Receipt; terminal_receipt?: Receipt };
              };
            }>;
          }>;
          return operations.flatMap(({ record, attempts }) =>
            attempts.map(({ id, outcome }) => {
              const { receipt, terminal_receipt } = outcome.value;
              expect(receipt.schema).toBe("http.request-id");
              if (
                terminal_receipt &&
                terminal_receipt.schema !== "grida.gateway.billing-receipt"
              )
                throw new Error("unexpected terminal receipt schema");
              return {
                attempt: {
                  sessionId: session,
                  turnId: String(turn.binding.turn),
                  operationId: record.id,
                  attemptId: id,
                },
                requestId: Buffer.from(receipt.bytes, "base64").toString(
                  "utf8"
                ),
                billing: terminal_receipt
                  ? JSON.parse(
                      Buffer.from(terminal_receipt.bytes, "base64").toString(
                        "utf8"
                      )
                    )
                  : null,
              };
            })
          );
        });
      } finally {
        db.close();
      }
    };
    const receipts = (directory: string, session: string) =>
      retainedAttempts(directory, session)
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map(({ requestId, billing }) => [requestId, billing]);
    const start = async (agent: NativeAgentProcess) =>
      (await agent.request("session/new", {
        cwd,
        mcpServers: [],
      })) as { sessionId: string };
    const prompt = (agent: NativeAgentProcess, sessionId: string) =>
      agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Fixture prompt" }],
      });
    let agent: NativeAgentProcess | undefined;
    let foreign: NativeGatewayConnection | undefined;
    try {
      agent = await open(stateDirectory, true);
      const { sessionId } = await start(agent);
      for (let index = 0; index < 5; index++) {
        await expect(prompt(agent, sessionId)).resolves.toMatchObject({
          stopReason: "end_turn",
        });
      }
      // A missing terminator can restart sampling within the same turn.
      // The failed and successful requests still have distinct receipts.
      const attempts = new Map(
        retainedAttempts(stateDirectory, sessionId).map(
          ({ requestId, attempt }) => [requestId, attempt]
        )
      );
      const first = attempts.get("req_settled")!;
      const pending = attempts.get("req_pending")!;
      const interrupted = attempts.get("req_interrupted")!;
      const recovered = attempts.get("req_recovered")!;
      expect(recovered.turnId).toBe(interrupted.turnId);
      expect(recovered.attemptId).not.toBe(interrupted.attemptId);
      await expect(agent.gatewayBillingStatus(pending)).resolves.toEqual({
        kind: "pending",
      });
      await expect(
        agent.gatewayBillingStatus({ ...pending, attemptId: "stale" })
      ).resolves.toEqual({ kind: "unavailable" });
      await expect(
        agent.gatewayBillingStatus({
          ...pending,
          turnId: first.turnId,
        })
      ).resolves.toEqual({ kind: "unavailable" });
      expect(jobNetwork).toHaveBeenCalledTimes(1);
      await agent.close();
      const expected = [
        ["req_interrupted", null],
        ["req_mismatch", null],
        ["req_pending", { ...observations[1], scope }],
        ["req_recovered", { ...observations[5], scope }],
        ["req_settled", { ...observations[0], scope }],
        ["req_zero", { ...observations[3], scope }],
      ];
      expect(receipts(stateDirectory, sessionId)).toEqual(expected);
      billing = { status: "settled", charged_mills: "0.125" };
      agent = await open(stateDirectory, true);
      await agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      await expect(agent.gatewayBillingStatus(pending)).resolves.toEqual({
        kind: "settled",
        chargedMills: "0.125",
      });
      await expect(agent.gatewayBillingStatus(interrupted)).resolves.toEqual({
        kind: "settled",
        chargedMills: "0.125",
      });
      expect(jobNetwork.mock.calls.map(([id]) => id)).toEqual([
        "req_pending",
        "req_pending",
        "req_interrupted",
      ]);
      await agent.close();
      expect(receipts(stateDirectory, sessionId)).toEqual(expected);
      expect(calls).toBe(6);

      foreign = await NativeGatewayConnection.open({
        ...fixture({ organizationId: 13 }).options,
        jobNetwork,
      });
      agent = await NativeAgentProcess.start({
        ...foreign.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory,
      });
      await agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      await expect(agent.gatewayBillingStatus(pending)).resolves.toEqual({
        kind: "unavailable",
      });
      expect(jobNetwork).toHaveBeenCalledTimes(3);
      await agent.close();

      agent = await open(genericDirectory, false);
      const genericSession = await start(agent);
      await expect(
        prompt(agent, genericSession.sessionId)
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      await agent.close();
      expect(receipts(genericDirectory, genericSession.sessionId)).toEqual([
        ["req_generic", null],
      ]);
      expect(calls).toBe(7);
    } finally {
      try {
        await agent?.close();
      } finally {
        connection.close();
        foreign?.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  20_000
);

it.skipIf(!resourcesPath).each([
  {
    capped: false,
    name: "accounts for the exact funded Goal review and its Gateway charges after restart",
  },
  {
    capped: true,
    name: "enforces one shared Goal spending ceiling through Desktop and exact restart",
  },
])(
  "$name",
  async ({ capped }) => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-goal-funding-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const reviewRequest = "req_funded_review";
    const jobNetwork = vi.fn<NativeGatewayJobNetwork>(async (id) =>
      Response.json({
        id,
        request_id: id,
        billing: { status: "settled", charged_mills: "0.75" },
      })
    );
    const connection = await NativeGatewayConnection.open({
      ...owner.options,
      jobNetwork,
    });
    const release = Promise.withResolvers<void>();
    const endpoint = "https://editor.fixture.invalid";
    const frame = { url: `${endpoint}/desktop/workspace?id=workspace` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
    }) as unknown as WebContents;
    const event = {
      sender,
      senderFrame: frame,
    } as unknown as IpcMainInvokeEvent;
    const finish = (
      delta: unknown,
      reason: "stop" | "tool_calls",
      requestId: string,
      amount: string | null
    ) =>
      new Response(
        `data: ${JSON.stringify({
          id: "goal-fixture",
          choices: [{ index: 0, delta, finish_reason: reason }],
          grida_billing: {
            version: 1,
            request_id: requestId,
            status: amount === null ? "pending" : "settled",
            charged_mills: amount,
          },
        })}\n\ndata: [DONE]\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            "x-request-id": requestId,
          },
        }
      );
    owner.dispatch.mockImplementation(async (bytes) => {
      const body = JSON.parse(bytes.toString("utf8"));
      if (!body.tools) {
        await release.promise;
        return finish(
          { content: "Independent review result." },
          "stop",
          reviewRequest,
          null
        );
      }
      expect(
        body.tools.some(
          (entry: { function: { name: string } }) =>
            entry.function.name === "goal_report"
        )
      ).toBe(true);
      if (
        body.messages.some((entry: { role: string }) => entry.role === "tool")
      ) {
        return finish(
          { content: "Parent finished first." },
          "stop",
          "req_parent_finish",
          "0"
        );
      }
      return finish(
        {
          tool_calls: [
            {
              index: 0,
              id: "review-call",
              type: "function",
              function: {
                name: "delegate_review",
                arguments: '{"instructions":"Check the export independently."}',
              },
            },
          ],
        },
        "tool_calls",
        "req_parent_start",
        "0.025"
      );
    });
    let chat: NativeAgentChat | undefined;
    const open = async () => {
      const selected = (chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        subagents: true,
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      }));
      return new NativeChatIpc(endpoint, (candidate) =>
        candidate === sender
          ? { workspaceId: "workspace", chat: selected }
          : null
      );
    };
    try {
      let ipc = await open();
      expect(ipc.acceptsGoalEffort(event)).toBe(true);
      const initial = await ipc.create(event);
      const request = {
        ...(capped && { maxCostMills: "7" }),
        objective: "Check the export",
        criteria: ["The export opens"],
        allowance: { workTurns: 2, inferenceSteps: 7 },
        automatic: true,
        effort: "ultra",
      };
      await expect(
        ipc.startGoal(event, initial.attachmentId, "funded", {
          ...request,
          allowance: { workTurns: 2, inferenceSteps: 2 },
        })
      ).rejects.toThrow("goal_child_allowance_unavailable");
      expect(owner.dispatch).not.toHaveBeenCalled();
      const accepted = await ipc.startGoal(
        event,
        initial.attachmentId,
        "funded",
        request
      );
      expect(
        (await ipc.startGoal(event, initial.attachmentId, "funded", request))
          .inputId
      ).toBe(accepted.inputId);
      await expect(
        ipc.startGoal(event, initial.attachmentId, "funded", {
          ...request,
          effort: "standard",
        })
      ).rejects.toThrow("input_identity_reused");
      const inspect = async (attachmentId: string) =>
        ipc.goal(
          event,
          attachmentId,
          (await ipc.observe(event, attachmentId)).observationId
        );
      const held = await vi.waitFor(
        async () => {
          const state = await inspect(initial.attachmentId);
          expect(state.goal?.reservation).toMatchObject({
            inferenceSteps: 7,
            reviewInferenceSteps: 2,
            uncertain: true,
          });
          expect(state.goal?.effort).toBe("ultra");
          return state;
        },
        // The review is held while the parent finishes: several model calls and
        // a review agent's start, slower under a full suite.
        { timeout: 30_000 }
      );
      const change = {
        action: "reconcile_review",
        observationId: held.observationId,
        requestId: "early-review",
      };
      await expect(
        ipc.controlGoal(event, initial.attachmentId, change)
      ).rejects.toThrow("goal_review_still_held");
      await ipc.controlGoal(event, initial.attachmentId, {
        ...change,
        action: "clear",
        requestId: "clear-held-goal",
      });
      expect(owner.dispatch).toHaveBeenCalledTimes(3);
      release.resolve();
      const children = await ipc.listSubagents(
        event,
        initial.attachmentId,
        undefined
      );
      expect(children.children).toHaveLength(1);
      await vi.waitFor(async () => {
        const child = await ipc.inspectSubagent(
          event,
          initial.attachmentId,
          children.children[0].childId,
          undefined
        );
        expect(child.child.assignment?.result?.status).toBe("succeeded");
      });
      await chat?.close();

      ipc = await open();
      const reopened = await ipc.load(event, initial.sessionId);
      const observed = await inspect(reopened.attachmentId);
      expect(observed.goal?.reservation).toEqual(held.goal?.reservation);
      const exact = {
        ...change,
        observationId: observed.observationId,
        requestId: "account-review",
      };
      const accounted = await ipc.controlGoal(
        event,
        reopened.attachmentId,
        exact
      );
      await expect(
        ipc.controlGoal(event, reopened.attachmentId, exact)
      ).resolves.toEqual(accounted);
      expect((await inspect(reopened.attachmentId)).goal).toMatchObject({
        effort: "ultra",
        state: { status: "cleared" },
        spent: { workTurns: 1, inferenceSteps: 3 },
        remaining: { workTurns: 1, inferenceSteps: 4 },
        reservation: null,
      });
      const { observationId } = await ipc.observe(event, reopened.attachmentId);
      const readSummary = () =>
        ipc.turnSummary(event, reopened.attachmentId, observationId);
      const summary = await readSummary();
      expect(summary.gatewayBilling?.attempts).toHaveLength(2);
      expect(summary.gatewayBilling?.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "settled", chargedMills: "0" }),
          expect.objectContaining({ kind: "settled", chargedMills: "0.025" }),
        ])
      );
      expect(summary.gatewayBilling?.review?.attempts).toEqual([
        expect.objectContaining({ kind: "pending", refreshable: true }),
      ]);
      expect(JSON.stringify(summary)).not.toContain(reviewRequest);
      expect(jobNetwork).not.toHaveBeenCalled();
      const { operationId, attemptId } =
        summary.gatewayBilling!.review!.attempts[0];
      await expect(
        ipc.turnSummary(event, reopened.attachmentId, observationId, {
          operationId,
          attemptId,
        })
      ).resolves.toMatchObject({
        gatewayBilling: {
          attempts: summary.gatewayBilling?.attempts,
          review: {
            attempts: [
              {
                operationId,
                attemptId,
                kind: "settled",
                chargedMills: "0.75",
                refreshable: false,
              },
            ],
          },
        },
      });
      expect(jobNetwork.mock.calls.map(([id]) => id)).toEqual([reviewRequest]);
      await expect(readSummary()).resolves.toEqual(summary);
      expect(owner.dispatch).toHaveBeenCalledTimes(3);
      expect(owner.prepare.mock.calls).toHaveLength(3);
      for (const [route, headers] of owner.prepare.mock.calls) {
        expect(route).toBe(target + (capped ? "/capped" : ""));
        expect(headers.get("x-gg-max-cost-mills")).toBe(capped ? "1" : null);
      }
      expect((await inspect(reopened.attachmentId)).goal?.spending).toEqual(
        capped
          ? {
              maxCostMills: "7",
              perRequestMaxCostMills: "1",
              chargedMills: "0.775",
              heldMills: "0",
              remainingMills: "6.225",
              unsettledAttempts: 0,
            }
          : undefined
      );
    } finally {
      release.resolve();
      connection.close();
      await chat?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  60_000
);

it.skipIf(!resourcesPath)(
  "retries the first-party admission throttle once and preserves downstream uncertainty",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-gateway-retry-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const connection = await NativeGatewayConnection.open(owner.options);
    const times: number[] = [];
    const rateLimit = (type: string, retryAfter?: string) =>
      Response.json(
        { error: { code: "rate_limit_exceeded", type } },
        {
          status: 429,
          headers: retryAfter ? { "retry-after": retryAfter } : undefined,
        }
      );
    owner.dispatch.mockImplementation(async () => {
      times.push(performance.now());
      switch (times.length) {
        case 1:
          return rateLimit("rate_limit_error", "1");
        case 2:
          return new Response(
            'data: {"id":"retry","choices":[{"index":0,"delta":{"content":"Recovered reply."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } }
          );
        case 3:
          // A downstream 429 offers no admission proof, and a server-directed
          // sampling retry requires advice from that server.
          return rateLimit("server_error");
        case 4:
          return rateLimit("rate_limit_error", "5");
        default:
          throw new Error("unexpected provider request");
      }
    });
    let chat: NativeAgentChat | undefined;
    try {
      const active = (chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      }));
      const session = await active.create();
      const first = await active.submit(
        session,
        "first",
        "Wait for admission."
      );
      await vi.waitFor(
        async () =>
          expect((await active.observe(session)).latest).toMatchObject({
            turnId: first.turnId,
            status: "succeeded",
          }),
        { timeout: 5000 }
      );
      expect(times).toHaveLength(2);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(900);
      expect(owner.dispatch.mock.calls[0][0]).toEqual(
        owner.dispatch.mock.calls[1][0]
      );

      const second = await active.submit(
        session,
        "second",
        "Check a downstream failure."
      );
      await vi.waitFor(async () => {
        const snapshot = await active.observe(session);
        expect(snapshot.latest).toMatchObject({
          turnId: second.turnId,
          status: "uncertain",
        });
        expect(snapshot.retryNotBeforeMs).toBeUndefined();
      });
      expect(times).toHaveLength(3);

      const third = await active.submit(session, "third", "Stop the retry.");
      await vi.waitFor(async () =>
        expect((await active.observe(session)).retryNotBeforeMs).toBeTypeOf(
          "number"
        )
      );
      await active.stop(session, await active.observe(session), "stop-retry");
      await vi.waitFor(async () =>
        expect((await active.observe(session)).latest).toMatchObject({
          turnId: third.turnId,
          status: "cancelled",
        })
      );
      expect(times).toHaveLength(4);
      for (const [url, headers] of owner.prepare.mock.calls) {
        expect(url).toBe(target);
        expect(headers.get("authorization")).toBe(
          `Bearer ${owner.grant.token}`
        );
      }
    } finally {
      connection.close();
      await chat?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  20_000
);

it.skipIf(!resourcesPath)(
  "shows recorded Gateway billing offline and refreshes only the attached attempt",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-gateway-summary-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const requestId = "req_summary_fixture";
    const jobNetwork = vi.fn<NativeGatewayJobNetwork>(async (id) =>
      Response.json({
        id,
        request_id: id,
        billing: { status: "settled", charged_mills: "0.125" },
      })
    );
    const connection = await NativeGatewayConnection.open({
      ...owner.options,
      jobNetwork,
    });
    const reply = {
      id: "fixture-completion",
      choices: [
        { index: 0, delta: { content: "Finished." }, finish_reason: "stop" },
      ],
      grida_billing: {
        version: 1,
        request_id: requestId,
        status: "pending",
        charged_mills: null,
      },
    };
    owner.dispatch.mockResolvedValueOnce(
      new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, {
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": requestId,
        },
      })
    );
    let chat: NativeAgentChat | undefined;
    try {
      const active = (chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      }));
      const endpoint = "https://editor.fixture.invalid";
      const frame = {
        url: `${endpoint}/desktop/workspace?id=workspace`,
        send: vi.fn<(channel: string, payload: unknown) => void>(),
      };
      const sender = Object.assign(new EventEmitter(), {
        mainFrame: frame,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
      });
      const event = {
        sender,
        senderFrame: frame,
      } as unknown as IpcMainInvokeEvent;
      const ipc = new NativeChatIpc(endpoint, (candidate) =>
        candidate === event.sender
          ? { workspaceId: "workspace", chat: active }
          : null
      );
      const { attachmentId } = await ipc.create(event);
      const turn = await ipc.submit(
        event,
        attachmentId,
        "billing",
        "Finish.",
        "act"
      );
      const { observationId } = await vi.waitFor(async () => {
        const observation = await ipc.observe(event, attachmentId);
        expect(observation.snapshot.latest).toMatchObject({
          turnId: turn.turnId,
          status: "succeeded",
        });
        return observation;
      });
      const read = () => ipc.turnSummary(event, attachmentId, observationId);
      const summary = await read();
      expect(summary.gatewayBilling).toMatchObject({
        attempts: [
          expect.objectContaining({ kind: "pending", refreshable: true }),
        ],
        omittedAttempts: 0,
      });
      expect(JSON.stringify(summary)).not.toContain(requestId);
      expect(jobNetwork).not.toHaveBeenCalled();
      const { operationId, attemptId } = summary.gatewayBilling!.attempts[0];
      await expect(
        ipc.turnSummary(event, attachmentId, observationId, {
          operationId,
          attemptId: "stale",
        })
      ).rejects.toThrow("native_chat_gateway_billing_unavailable");
      expect(jobNetwork).not.toHaveBeenCalled();
      await expect(
        ipc.turnSummary(event, attachmentId, observationId, {
          operationId,
          attemptId,
        })
      ).resolves.toMatchObject({
        gatewayBilling: {
          attempts: [
            {
              operationId,
              attemptId,
              kind: "settled",
              chargedMills: "0.125",
              refreshable: false,
            },
          ],
        },
      });
      expect(jobNetwork.mock.calls.map(([id]) => id)).toEqual([requestId]);
      await expect(read()).resolves.toEqual(summary);
      expect(jobNetwork).toHaveBeenCalledTimes(1);
      expect(owner.dispatch).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await chat?.close();
      } finally {
        connection.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  15_000
);

it.skipIf(!resourcesPath || !["darwin", "linux"].includes(process.platform))(
  "retains an unconfirmed presentation without repeating the send or stopping artifact work",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-desktop-presentation-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const connection = await NativeGatewayConnection.open(owner.options);
    const editor = "https://editor.fixture.invalid";
    const paths = ["/ready.svg", "/unconfirmed.svg", "/lost.svg"];
    const send = vi.fn<(channel: string, payload: unknown) => void>();
    const frame = { url: `${editor}/desktop/workspace?id=workspace`, send };
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
    });
    const event = {
      sender: contents,
      senderFrame: frame,
    } as unknown as IpcMainInvokeEvent;
    const legacyOpen = vi.spyOn(NativeEditorSurfaceEndpoints.prototype, "open");
    const desktopTools = vi.spyOn(
      NativeEditorSurfaceEndpoints.prototype,
      "desktopTools"
    );
    const channel = NativeAgentProcess.prototype as unknown as {
      tryWrite(bytes: Buffer): boolean;
    };
    const sendFrame = channel.tryWrite;
    let droppedAcks = 0;
    let mismatchedAcks = 0;
    const write = vi
      .spyOn(channel, "tryWrite")
      .mockImplementation(function (this: NativeAgentProcess, bytes) {
        const message = JSON.parse(bytes.toString());
        const result = message.result;
        const ack = result?.message;
        const path = ack?.result?.structuredContent?.path;
        if (path === "/lost.svg") {
          droppedAcks++;
          return true;
        }
        if (path === "/unconfirmed.svg") {
          mismatchedAcks++;
          const unconfirmed = {
            ...message,
            result: { ...result, message: { ...ack, id: randomUUID() } },
          };
          return sendFrame.call(
            this,
            Buffer.from(JSON.stringify(unconfirmed) + "\n")
          );
        }
        return sendFrame.call(this, bytes);
      });
    const providerInputs: {
      messages: { role: string; content: string }[];
      tools: { function: { name: string } }[];
    }[] = [];
    owner.dispatch.mockImplementation(async (body) => {
      providerInputs.push(JSON.parse(body.toString()));
      const step = providerInputs.length;
      const chunk = (delta: unknown, reason: string | null) =>
        `data: ${JSON.stringify({ id: `presentation-${step}`, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
      const tool =
        step === 1
          ? { name: "tool_search", arguments: '{"query":"workbench_show"}' }
          : {
              name: "workbench_show",
              arguments: JSON.stringify({
                target: {
                  kind: "file",
                  path: paths[step - 2],
                },
              }),
            };
      const reply =
        step <= 4
          ? chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `present-${step}`,
                    type: "function",
                    function: tool,
                  },
                ],
              },
              null
            ) + chunk({}, "tool_calls")
          : chunk({ content: "Artifact work finished." }, null) +
            chunk({}, "stop");
      return new Response(reply + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    });
    let chat: NativeAgentChat | undefined;
    try {
      chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      });
      const active = { workspaceId: "workspace", chat };
      const ipc = new NativeChatIpc(
        editor,
        (sender) => (sender === event.sender ? active : null),
        undefined,
        async () => true
      );
      const attached = await ipc.create(event);
      const id = attached.attachmentId;
      ipc.publishEditorSurfaces(
        event,
        id,
        { active: null, open: [], truncated: false },
        1
      );
      const accepted = await ipc.submit(
        event,
        id,
        "present",
        "Show the artifact.",
        "act"
      );
      const observed = await vi.waitFor(
        async () => {
          const observation = await ipc.observe(event, id);
          expect(observation.snapshot.current).toBeNull();
          expect(observation.snapshot.latest).toMatchObject({
            turnId: accepted.turnId,
            status: "succeeded",
          });
          return observation;
        },
        { timeout: 8000 }
      );
      expect(providerInputs).toHaveLength(5);
      const initialTools = providerInputs[0].tools.map(
        (tool) => tool.function.name
      );
      expect(initialTools).toContain("tool_search");
      expect(initialTools).not.toContain("workbench_show");
      expect(
        providerInputs[1].tools.map((tool) => tool.function.name)
      ).toContain("workbench_show");
      expect(
        providerInputs.flatMap((input) =>
          input.tools.map((tool) => tool.function.name)
        )
      ).not.toContain("surface_open");
      const results = providerInputs[4].messages
        .filter((message) => message.role === "tool")
        .map((message) => JSON.parse(message.content));
      expect(results).toEqual([
        expect.objectContaining({
          status: "succeeded",
          structured: {
            matches: expect.arrayContaining([
              expect.objectContaining({
                kind: "tool",
                name: "workbench_show",
                revision: 2,
              }),
            ]),
          },
        }),
        expect.objectContaining({
          status: "succeeded",
          structured: expect.objectContaining({
            path: "/ready.svg",
            requested: true,
          }),
        }),
        expect.objectContaining({ status: "uncertain" }),
        expect.objectContaining({ status: "uncertain" }),
      ]);
      expect(send.mock.calls).toEqual(
        paths.map((path) => [
          IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN,
          {
            attachmentId: id,
            path,
            revision: 1,
            expiresAtMs: expect.any(Number),
          },
        ])
      );
      expect(desktopTools.mock.calls.map(([params]) => params)).toEqual([
        expect.objectContaining({
          scope: { presentation: true, sources: true },
          message: expect.objectContaining({ method: "tools/list" }),
        }),
        ...paths.map((path) =>
          expect.objectContaining({
            scope: { presentation: true, sources: true },
            message: expect.objectContaining({
              method: "tools/call",
              params: expect.objectContaining({
                name: "workbench_show",
                arguments: { path },
                _meta: expect.objectContaining({
                  "co.grida/definitionRevision": 2,
                  "co.grida/source": {
                    id: "workbench",
                    generation: expect.any(String),
                  },
                }),
              }),
            }),
          })
        ),
      ]);
      expect(legacyOpen).not.toHaveBeenCalled();
      expect(droppedAcks).toBe(1);
      expect(mismatchedAcks).toBe(1);
      await expect(
        ipc.turnSummary(event, id, observed.observationId)
      ).resolves.toMatchObject({
        status: "succeeded",
        text: "Artifact work finished.",
        unresolvedOperations: 2,
        toolActivity: { succeeded: 2, unresolved: 2 },
      });
      expect(chat.acceptsSavedChatDeletion).toBe(true);
      const entry = await ipc.catalogEntry(event, id);
      await expect(
        ipc.deleteSavedChat(event, id, observed.observationId, entry.revision)
      ).resolves.toBe(true);
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      write.mockRestore();
      desktopTools.mockRestore();
      legacyOpen.mockRestore();
      try {
        await chat?.close();
      } finally {
        connection.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  20_000
);

it.skipIf(!resourcesPath)(
  "reads the current tabs through one exact workbench attachment and refuses replacement state",
  async () => {
    const root = await fs.mkdtemp(
      path.join(
        await fs.realpath(os.tmpdir()),
        "grida-desktop-editor-surfaces-"
      )
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const connection = await NativeGatewayConnection.open(owner.options);
    const editor = "https://editor.fixture.invalid";
    const window = () => {
      const frame = { url: `${editor}/desktop/workspace?id=workspace` };
      const contents = Object.assign(new EventEmitter(), {
        mainFrame: frame,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
      });
      return {
        contents,
        event: {
          sender: contents,
          senderFrame: frame,
        } as unknown as IpcMainInvokeEvent,
      };
    };
    const first = window();
    const other = window();
    const accepted = Promise.withResolvers<void>();
    const providerInputs: {
      messages: { role: string; content: string }[];
      tools: { function: { name: string } }[];
    }[] = [];
    let chat: NativeAgentChat | undefined;
    try {
      chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      });
      const active = { workspaceId: "workspace", chat };
      const ipc = new NativeChatIpc(editor, (sender) =>
        sender === first.event.sender || sender === other.event.sender
          ? active
          : null
      );
      const parent = await ipc.create(first.event);
      const alternative = await ipc.load(other.event, parent.sessionId);
      const open = ["/first.svg", "/second.canvas"];
      const snapshot = (active: string) => ({ active, open, truncated: false });
      ipc.publishEditorSurfaces(
        first.event,
        parent.attachmentId,
        snapshot(open[0])
      );
      ipc.publishEditorSurfaces(other.event, alternative.attachmentId, {
        active: "/unrelated.svg",
        open: ["/unrelated.svg"],
        truncated: false,
      });
      owner.dispatch.mockImplementation(async (body) => {
        providerInputs.push(JSON.parse(body.toString()));
        const step = providerInputs.length;
        if (step === 3)
          ipc.publishEditorSurfaces(
            first.event,
            parent.attachmentId,
            snapshot(open[1])
          );
        if (step === 4) {
          await accepted.promise;
          first.contents.emit("did-start-navigation", { isMainFrame: true });
        }
        const event = (delta: unknown, reason: string | null) =>
          `data: ${JSON.stringify({ id: `step-${step}`, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
        const tool =
          step === 1
            ? {
                name: "tool_search",
                arguments: '{"query":"workbench_list_tabs"}',
              }
            : { name: "workbench_list_tabs", arguments: "{}" };
        const reply =
          step <= 4
            ? event(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `read-${step}`,
                      type: "function",
                      function: tool,
                    },
                  ],
                },
                null
              ) + event({}, "tool_calls")
            : event({ content: "Finished reading editor tabs." }, null) +
              event({}, "stop");
        return new Response(reply + "data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      });
      const submitted = await ipc.submit(
        first.event,
        parent.attachmentId,
        "surface-fixture",
        "Tell me what is open.",
        "act"
      );
      accepted.resolve();
      await vi.waitFor(
        async () => {
          const { snapshot } = await ipc.observe(
            other.event,
            alternative.attachmentId
          );
          expect(snapshot.current).toBeNull();
          expect(snapshot.latest).toMatchObject({
            turnId: submitted.turnId,
            status: "succeeded",
          });
        },
        { timeout: 5000 }
      );
      expect(providerInputs).toHaveLength(5);
      const initialTools = providerInputs[0].tools.map(
        (tool) => tool.function.name
      );
      expect(initialTools).toContain("tool_search");
      expect(initialTools).not.toContain("workbench_list_tabs");
      expect(
        providerInputs[1].tools.map((tool) => tool.function.name)
      ).toContain("workbench_list_tabs");
      expect(
        providerInputs.flatMap((input) =>
          input.tools.map((tool) => tool.function.name)
        )
      ).not.toContain("surface_list_open");
      const results = providerInputs[4].messages
        .filter((message) => message.role === "tool")
        .map((message) => JSON.parse(message.content));
      expect(results).toEqual([
        expect.objectContaining({
          status: "succeeded",
          structured: {
            matches: expect.arrayContaining([
              expect.objectContaining({
                kind: "tool",
                name: "workbench_list_tabs",
                revision: 2,
              }),
            ]),
          },
        }),
        expect.objectContaining({
          status: "succeeded",
          structured: { interactive: true, ...snapshot(open[0]) },
        }),
        expect.objectContaining({
          status: "succeeded",
          structured: { interactive: true, ...snapshot(open[1]) },
        }),
        expect.objectContaining({
          status: "failed",
          content: ["editor_surface_endpoint_unavailable"],
          structured: null,
        }),
      ]);
      expect(JSON.stringify(providerInputs)).not.toContain("/unrelated.svg");
    } finally {
      accepted.resolve();
      try {
        await chat?.close();
      } finally {
        connection.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  20_000
);

it.skipIf(!resourcesPath)(
  "retains same-scope continuation and accepts an explicitly selected scope for an idle Gateway chat",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-gateway-scope-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd);
    const first = fixture();
    const rotated = fixture({ token: "synthetic.fixture.rotated" });
    const changed = fixture({ organizationId: 19 });
    const connections = await Promise.all(
      [first, rotated, changed].map((owner) =>
        NativeGatewayConnection.open(owner.options)
      )
    );
    expect(connections[0].scope).toBe(connections[1].scope);
    expect(connections[2].scope).not.toBe(connections[0].scope);
    for (const owner of [first, rotated, changed]) {
      owner.dispatch.mockImplementation(async (data) => {
        expect(JSON.parse(data.toString()).model).toBe("fixture");
        const reply =
          'data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"Scoped reply"},"finish_reason":null}]}\n\n' +
          'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n";
        return new Response(reply, {
          headers: { "content-type": "text/event-stream" },
        });
      });
    }
    const stateDirectory = path.join(root, "state");
    const open = (connection: NativeGatewayConnection) =>
      NativeAgentProcess.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory,
      });
    const prompt = (
      agent: NativeAgentProcess,
      sessionId: string,
      text: string
    ) =>
      agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      });
    let agent: NativeAgentProcess | undefined;
    try {
      agent = await open(connections[0]);
      const { sessionId } = (await agent.request("session/new", {
        cwd,
        mcpServers: [],
      })) as { sessionId: string };
      await expect(
        prompt(agent, sessionId, "First captured question")
      ).resolves.toMatchObject({
        stopReason: "end_turn",
      });
      await agent.close();
      agent = await open(connections[1]);
      await agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      await expect(
        prompt(agent, sessionId, "Same captured owner follow-up")
      ).resolves.toMatchObject({
        stopReason: "end_turn",
      });
      await agent.close();
      agent = await open(connections[2]);
      await agent.request("session/load", { sessionId, cwd, mcpServers: [] });
      expect(changed.dispatch).not.toHaveBeenCalled();
      await expect(
        prompt(agent, sessionId, "New explicitly selected owner follow-up")
      ).resolves.toMatchObject({
        stopReason: "end_turn",
      });
      expect(first.dispatch).toHaveBeenCalledTimes(1);
      expect(rotated.dispatch).toHaveBeenCalledTimes(1);
      expect(changed.dispatch).toHaveBeenCalledTimes(1);
      const portable = JSON.parse(changed.dispatch.mock.calls[0][0].toString());
      expect(portable.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: "First captured question",
          }),
          expect.objectContaining({
            role: "assistant",
            content: "Scoped reply",
          }),
          expect.objectContaining({
            role: "user",
            content: "Same captured owner follow-up",
          }),
          expect.objectContaining({
            role: "user",
            content: "New explicitly selected owner follow-up",
          }),
        ])
      );
      expect(JSON.stringify(portable)).not.toContain(connections[0].scope);
      expect(JSON.stringify(portable)).not.toContain("synthetic.fixture");
    } finally {
      try {
        await agent?.close();
      } finally {
        connections.forEach((connection) => connection.close());
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  20_000
);

it.skipIf(!resourcesPath)(
  "keeps a named child's exact assignment under the captured supervised Gateway scope",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-gateway-child-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const initial = fixture();
    const rotated = fixture({ token: "synthetic.fixture.rotated" });
    const changed = fixture({ organizationId: 19 });
    const connections = await Promise.all(
      [initial, rotated, changed].map((owner) =>
        NativeGatewayConnection.open(owner.options)
      )
    );
    const [first, renewed, other] = connections;
    let cancelledStream = false;
    function reply(text: string, hold = false): Response {
      const event = (delta: unknown, reason: string | null) =>
        `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
      const content = event({ role: "assistant", content: text }, null);
      const stream = hold
        ? new ReadableStream<Uint8Array>({
            start: (controller) =>
              controller.enqueue(new TextEncoder().encode(content)),
            cancel: () => {
              cancelledStream = true;
            },
          })
        : content + event({}, "stop") + "data: [DONE]\n\n";
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    initial.dispatch.mockImplementation(async (body) => {
      const prompt = JSON.parse(body.toString());
      expect(prompt.model).toBe("fixture");
      const input = prompt.messages.at(-1)?.content;
      if (input === "First child assignment")
        return reply("First child result.");
      if (input === "Held child assignment")
        return reply("Partial child answer.", true);
      return reply("Parent result.");
    });
    rotated.dispatch.mockImplementation(async (body) => {
      expect(body.includes("Held child assignment")).toBe(true);
      return reply("Continued child result.");
    });
    const stateDirectory = path.join(root, "state");
    const open = (connection: NativeGatewayConnection) =>
      NativeAgentProcess.start({
        ...connection.launch("fixture"),
        resourcesPath: resourcesPath!,
        stateDirectory,
        subagents: true,
        capabilities: { "co.grida/session/snapshot": 1 },
      });
    type ChildTurn = {
      turnId: string;
      epoch: number;
      journalPosition: number;
      controlRevision: number;
      paused: boolean;
      disposition: string;
    };
    type ChildView = {
      sessionRevision: number;
      current: ChildTurn | null;
      assignment: {
        inputId: string;
        parentTurnId: string;
        turn: ChildTurn | null;
        result: { turnId: string; status: string; text: string } | null;
      } | null;
    };
    let agent: NativeAgentProcess | undefined;
    try {
      agent = await open(first);
      expect(agent.acceptsSubagents).toBe(true);
      const { sessionId: parentSessionId } = (await agent.request(
        "session/new",
        {
          cwd,
          mcpServers: [],
        }
      )) as { sessionId: string };
      await expect(
        agent.request("session/prompt", {
          sessionId: parentSessionId,
          prompt: [{ type: "text", text: "Private parent context" }],
        })
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      const { latest } = (await agent.request("_co.grida/session/snapshot", {
        sessionId: parentSessionId,
      })) as { latest: { turnId: string } };
      const { childId } = (await agent.request("_co.grida/subagent/create", {
        parentSessionId,
        requestId: "create-reviewer",
        name: "Reviewer",
        workTurns: 3,
      })) as { childId: string };
      const assign = (inputId: string, instructions: string) =>
        agent!.request("_co.grida/subagent/assign", {
          parentSessionId,
          childId,
          parentTurnId: latest.turnId,
          inputId,
          instructions,
        });
      const inspect = (inputId: string) =>
        agent!.request("_co.grida/subagent/inspect", {
          parentSessionId,
          childId,
          inputId,
        }) as Promise<ChildView>;
      const load = () =>
        agent!.request("session/load", {
          sessionId: parentSessionId,
          cwd,
          mcpServers: [],
        });
      const control = (view: ChildView, requestId: string) => ({
        parentSessionId,
        childId,
        requestId,
        turnId: view.current!.turnId,
        expectedSessionRevision: view.sessionRevision,
        expectedControlRevision: view.current!.controlRevision,
      });
      const resume = (view: ChildView, requestId: string) =>
        agent!.request("_co.grida/subagent/resume", {
          task: control(view, requestId),
          expectedEpoch: view.current!.epoch,
          expectedJournalPosition: view.current!.journalPosition,
        });
      await assign("first-assignment", "First child assignment");
      const completed = await vi.waitFor(async () => {
        const view = await inspect("first-assignment");
        expect(view.assignment?.result?.text).toBe("First child result.");
        expect(view.assignment?.result?.turnId).toBe(
          view.assignment?.turn?.turnId
        );
        return view.assignment;
      });
      expect(initial.dispatch).toHaveBeenCalledTimes(2);
      const childRequest = initial.dispatch.mock.calls[1][0].toString();
      expect(JSON.parse(childRequest).tools).toBeUndefined();
      expect(childRequest).not.toContain("Private parent context");
      await assign("held-assignment", "Held child assignment");
      const active = await vi.waitFor(async () => {
        expect(initial.dispatch).toHaveBeenCalledTimes(3);
        const view = await inspect("held-assignment");
        expect(view.current?.disposition).toBe("running");
        return view;
      });
      await agent.request(
        "_co.grida/subagent/pause",
        control(active, "pause-child")
      );
      await vi.waitFor(async () => {
        const view = await inspect("held-assignment");
        expect(view.current).toMatchObject({
          paused: true,
          disposition: "suspended",
        });
      });
      await agent.close();
      expect(cancelledStream).toBe(true);

      agent = await open(other);
      await load();
      const held = await inspect("held-assignment");
      expect(held.current?.turnId).toBe(active.current?.turnId);
      await expect(resume(held, "other-resume")).rejects.toThrow(
        "subagent_authority_changed"
      );
      await expect(assign("other-input", "New work")).rejects.toThrow(
        "session_delegated_route_changed"
      );
      expect(changed.dispatch).not.toHaveBeenCalled();
      await agent.close();

      agent = await open(renewed);
      await load();
      expect((await inspect("first-assignment")).assignment).toEqual(completed);
      await expect(
        resume(await inspect("held-assignment"), "same-resume")
      ).resolves.toMatchObject({
        turn: { turnId: active.current?.turnId },
      });
      await vi.waitFor(async () => {
        const view = await inspect("held-assignment");
        expect(view.assignment).toMatchObject({
          inputId: "held-assignment",
          parentTurnId: latest.turnId,
          result: {
            text: "Continued child result.",
            turnId: active.current?.turnId,
          },
        });
      });
      expect(rotated.dispatch).toHaveBeenCalledTimes(1);
      expect(rotated.prepare.mock.calls[0][0]).toBe(target);
      expect(rotated.prepare.mock.calls[0][1].get("authorization")).toBe(
        "Bearer synthetic.fixture.rotated"
      );
      expect(initial.prepare.mock.calls.every(([url]) => url === target)).toBe(
        true
      );
    } finally {
      try {
        await agent?.close();
      } finally {
        connections.forEach((connection) => connection.close());
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  30_000
);

it.skipIf(!resourcesPath)(
  "pages ordinary child charges and drops a refresh after Desktop navigation",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-child-billing-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const lookupStarted = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<void>();
    let holdLookup = false;
    const jobNetwork = vi.fn<NativeGatewayJobNetwork>(
      async (requestId, token) => {
        expect(token).toBe(owner.grant.token);
        if (holdLookup) {
          lookupStarted.resolve();
          await releaseLookup.promise;
        }
        return Response.json({
          id: requestId,
          request_id: requestId,
          billing: { status: "settled", charged_mills: "0.75" },
        });
      }
    );
    const connection = await NativeGatewayConnection.open({
      ...owner.options,
      jobNetwork,
    });
    owner.dispatch.mockImplementation(async (body) => {
      const input = JSON.parse(body.toString()).messages.at(-1).content;
      const assignment = /^Review assignment (\d+)$/.exec(input);
      const requestId = assignment
        ? `req_child_${assignment[1]}`
        : "req_parent";
      const result = {
        id: "fixture",
        choices: [
          {
            index: 0,
            delta: { content: "Review complete." },
            finish_reason: "stop",
          },
        ],
        grida_billing: {
          version: 1,
          request_id: requestId,
          status: assignment ? "pending" : "settled",
          charged_mills: assignment ? null : "0",
        },
      };
      return new Response(
        `data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            "x-request-id": requestId,
          },
        }
      );
    });
    let chat: NativeAgentChat | undefined;
    try {
      chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        subagents: true,
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      });
      const editor = "https://editor.fixture.invalid";
      const frame = { url: `${editor}/desktop/workspace?id=workspace` };
      const contents = Object.assign(new EventEmitter(), {
        mainFrame: frame,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
      });
      const sender = contents as unknown as WebContents;
      const event = {
        sender,
        senderFrame: frame,
      } as unknown as IpcMainInvokeEvent;
      const active = { workspaceId: "workspace", chat };
      const ipc = new NativeChatIpc(editor, (candidate) =>
        candidate === sender ? active : null
      );
      const { attachmentId } = await ipc.create(event);
      const parent = await ipc.submit(
        event,
        attachmentId,
        "parent-input",
        "Sponsor independent reviews."
      );
      const { observationId } = await vi.waitFor(async () => {
        const observed = await ipc.observe(event, attachmentId);
        expect(observed.snapshot.current).toBeNull();
        expect(observed.snapshot.latest?.turnId).toBe(parent.turnId);
        return observed;
      });
      expect(
        (await ipc.turnSummary(event, attachmentId, observationId))
          .gatewayBilling?.children
      ).toEqual({ assignments: [], coverageIncomplete: false });
      const assignments = new Map<string, string>();
      for (const [group, workTurns] of [8, 8, 1].entries()) {
        const child = await ipc.createSubagent(event, attachmentId, {
          requestId: randomUUID(),
          name: `Reviewer ${group}`,
          workTurns,
        });
        for (let turn = 0; turn < workTurns; turn++) {
          const index = assignments.size;
          const inputId = randomUUID();
          await ipc.assignSubagent(event, attachmentId, {
            childId: child.childId,
            parentObservationId: observationId,
            inputId,
            instructions: `Review assignment ${index}`,
          });
          await vi.waitFor(async () => {
            const observed = await ipc.inspectSubagent(
              event,
              attachmentId,
              child.childId,
              inputId
            );
            expect(observed.child.assignment?.result?.status).toBe("succeeded");
          });
          assignments.set(inputId, `req_child_${index}`);
        }
      }
      const read = (after?: { childId: string; inputId: string }) =>
        ipc.turnSummary(event, attachmentId, observationId, undefined, after);
      const first = (await read()).gatewayBilling!;
      expect(first.attempts).toMatchObject([
        { kind: "settled", chargedMills: "0" },
      ]);
      expect(first.review).toBeUndefined();
      expect(first.children?.assignments).toHaveLength(16);
      expect(first.children?.coverageIncomplete).toBe(false);
      const after = first.children!.nextAfter!;
      const second = (await read(after)).gatewayBilling!;
      expect(second.children?.assignments).toHaveLength(1);
      expect(second.children?.nextAfter).toBeUndefined();
      const [selected] = second.children!.assignments;
      const inputIds = [...first.children!.assignments, selected].map(
        ({ inputId }) => inputId
      );
      expect(new Set(inputIds)).toEqual(new Set(assignments.keys()));
      expect(jobNetwork).not.toHaveBeenCalled();

      const [{ operationId, attemptId }] = selected.billing!.attempts;
      const refresh = {
        operationId,
        attemptId,
        child: { childId: selected.childId, inputId: selected.inputId },
      };
      await expect(
        ipc.turnSummary(event, attachmentId, observationId, refresh)
      ).rejects.toThrow("native_chat_gateway_billing_unavailable");
      await expect(
        ipc.turnSummary(
          event,
          attachmentId,
          observationId,
          {
            ...refresh,
            child: after,
          },
          after
        )
      ).rejects.toThrow("native_chat_gateway_billing_unavailable");
      expect(jobNetwork).not.toHaveBeenCalled();
      const fresh = await ipc.turnSummary(
        event,
        attachmentId,
        observationId,
        refresh,
        after
      );
      expect(
        fresh.gatewayBilling?.children?.assignments[0].billing?.attempts
      ).toEqual([
        {
          operationId,
          attemptId,
          kind: "settled",
          chargedMills: "0.75",
          refreshable: false,
        },
      ]);
      const expectedJob = assignments.get(selected.inputId);
      expect(jobNetwork.mock.calls.map(([id]) => id)).toEqual([expectedJob]);
      expect((await read(after)).gatewayBilling).toEqual(second);

      holdLookup = true;
      const stale = ipc
        .turnSummary(event, attachmentId, observationId, refresh, after)
        .catch((error: unknown) => error);
      await Promise.race([
        lookupStarted.promise,
        stale.then(() => {
          throw new Error("child lookup did not start");
        }),
      ]);
      contents.emit("did-start-navigation", { isMainFrame: true });
      releaseLookup.resolve();
      expect(await stale).toEqual(
        new Error("native_chat_attachment_unavailable")
      );
      await expect(read(after)).rejects.toThrow(
        "native_chat_attachment_unavailable"
      );
      expect(jobNetwork.mock.calls.map(([id]) => id)).toEqual([
        expectedJob,
        expectedJob,
      ]);
      expect(owner.dispatch).toHaveBeenCalledTimes(18);
    } finally {
      releaseLookup.resolve();
      try {
        await chat?.close();
      } finally {
        connection.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  30_000
);

it.skipIf(!resourcesPath)(
  "controls exact named work, messages, and its held queue through the guarded Desktop bridge",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-desktop-subagent-")
    );
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd, { mode: 0o700 });
    const owner = fixture();
    const connection = await NativeGatewayConnection.open(owner.options);
    let cancellations = 0;
    const correction = "Use the newer draft.";
    owner.dispatch.mockImplementation(async (body) => {
      const messages = JSON.parse(body.toString()).messages;
      const input = messages.at(-1).content;
      const steered = input === correction;
      const hold =
        !steered &&
        (input === "Hold this review." || input === "Stop this review.");
      const text = steered
        ? "Review of the newer draft."
        : input === "Review the first draft."
          ? "First review."
          : "Fixture answer.";
      const chunk = `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`;
      const response = hold
        ? new ReadableStream<Uint8Array>({
            start: (stream) => stream.enqueue(new TextEncoder().encode(chunk)),
            cancel: () => {
              cancellations++;
            },
          })
        : chunk +
          'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n";
      return new Response(response, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    let chat: NativeAgentChat | undefined;
    try {
      chat = await NativeAgentChat.start({
        ...connection.launch("fixture"),
        subagents: true,
        resourcesPath: resourcesPath!,
        stateDirectory: path.join(root, "state"),
        cwd,
      });
      const editor = "https://editor.fixture.invalid";
      const window = () => {
        const frame = { url: `${editor}/desktop/workspace?id=workspace` };
        const sender = Object.assign(new EventEmitter(), {
          mainFrame: frame,
          isDestroyed: () => false,
          isLoadingMainFrame: () => false,
        }) as unknown as WebContents;
        return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
      };
      const first = window();
      const second = window();
      const active = { workspaceId: "workspace", chat };
      const ipc = new NativeChatIpc(editor, (sender) =>
        sender === first.sender || sender === second.sender ? active : null
      );
      const parent = await ipc.create(first);
      const aid = parent.attachmentId;
      const submitted = await ipc.submit(
        first,
        aid,
        "sponsor",
        "Review the project."
      );
      const sponsor = await vi.waitFor(async () => {
        const observed = await ipc.observe(first, aid);
        expect(observed.snapshot.subagentsAvailable).toBe(true);
        expect(observed.snapshot.current).toBeNull();
        expect(observed.snapshot.latest?.turnId).toBe(submitted.turnId);
        return observed;
      });
      const create = {
        requestId: randomUUID(),
        name: "Reviewer",
        workTurns: 5,
      };
      const child = await ipc.createSubagent(first, aid, create);
      await expect(ipc.createSubagent(first, aid, create)).resolves.toEqual(
        child
      );
      await expect(ipc.listSubagents(first, aid, undefined)).resolves.toEqual({
        children: [child],
        nextAfterChildId: null,
      });
      const assign = (instructions: string) => ({
        childId: child.childId,
        parentObservationId: sponsor.observationId,
        inputId: randomUUID(),
        instructions,
      });
      const completed = assign("Review the first draft.");
      await ipc.assignSubagent(first, aid, completed);
      await vi.waitFor(async () => {
        const observed = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          undefined
        );
        expect(observed.child.assignment).toMatchObject({
          inputId: completed.inputId,
          parentTurnId: submitted.turnId,
          instructionPreview: completed.instructions,
          result: { text: "First review." },
        });
      });
      const held = assign("Hold this review.");
      await ipc.assignSubagent(first, aid, held);
      const running = await vi.waitFor(async () => {
        expect(owner.dispatch).toHaveBeenCalledTimes(3);
        const observed = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          held.inputId
        );
        expect(observed.stopObservationId).toEqual(expect.any(String));
        expect(observed.turnControls).toEqual(["pause", "steer"]);
        return observed;
      });
      const old = await ipc.inspectSubagent(
        first,
        aid,
        child.childId,
        completed.inputId
      );
      expect(old.stopObservationId).toBeNull();
      expect(old.turnControls).toBeUndefined();
      expect(old.child.assignment?.result?.text).toBe("First review.");
      const attached = await ipc.load(second, parent.sessionId);
      const pause = { kind: "pause" };
      const pauseId = randomUUID();
      await expect(
        ipc.controlSubagentTurn(
          first,
          aid,
          running.stopObservationId!,
          randomUUID(),
          {
            kind: "pause",
            expectedControlRevision: 0,
          }
        )
      ).rejects.toThrow("native_chat_subagent_invalid_input");
      await expect(
        ipc.controlSubagentTurn(
          first,
          aid,
          running.stopObservationId!,
          randomUUID(),
          {
            kind: "resume",
          }
        )
      ).rejects.toThrow("native_chat_subagent_invalid_input");
      await expect(
        ipc.controlSubagentTurn(
          second,
          attached.attachmentId,
          running.stopObservationId!,
          pauseId,
          pause
        )
      ).rejects.toThrow("native_chat_subagent_observation_unavailable");
      await ipc.controlSubagentTurn(
        first,
        aid,
        running.stopObservationId!,
        pauseId,
        pause
      );
      await ipc.controlSubagentTurn(
        first,
        aid,
        running.stopObservationId!,
        pauseId,
        pause
      );
      const paused = await vi.waitFor(async () => {
        const view = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          held.inputId
        );
        expect(view.child.current).toMatchObject({
          paused: true,
          disposition: "suspended",
        });
        expect(view.turnControls).toEqual(["resume", "steer"]);
        expect(cancellations).toBe(1);
        return view;
      });
      const steer = { kind: "steer", instructions: correction };
      const steerId = randomUUID();
      await ipc.controlSubagentTurn(
        first,
        aid,
        paused.stopObservationId!,
        steerId,
        steer
      );
      await ipc.controlSubagentTurn(
        first,
        aid,
        paused.stopObservationId!,
        steerId,
        steer
      );
      expect(owner.dispatch).toHaveBeenCalledTimes(3);
      const steered = await ipc.inspectSubagent(
        first,
        aid,
        child.childId,
        held.inputId
      );
      expect(steered.stopObservationId).not.toBe(paused.stopObservationId);
      const resume = { kind: "resume" };
      const resumeId = randomUUID();
      await ipc.controlSubagentTurn(
        first,
        aid,
        steered.stopObservationId!,
        resumeId,
        resume
      );
      await ipc.controlSubagentTurn(
        first,
        aid,
        steered.stopObservationId!,
        resumeId,
        resume
      );
      await vi.waitFor(async () => {
        const view = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          held.inputId
        );
        expect(view.child.assignment?.result).toMatchObject({
          turnId: running.child.current?.turnId,
          text: "Review of the newer draft.",
        });
      });
      expect(owner.dispatch).toHaveBeenCalledTimes(4);

      const stopping = assign("Stop this review.");
      await ipc.assignSubagent(first, aid, stopping);
      const activeStop = await vi.waitFor(async () => {
        expect(owner.dispatch).toHaveBeenCalledTimes(5);
        const observed = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          stopping.inputId
        );
        expect(observed.stopObservationId).toEqual(expect.any(String));
        return observed;
      });
      const stopId = randomUUID();
      await ipc.stopSubagent(first, aid, activeStop.stopObservationId!, stopId);
      await ipc.stopSubagent(first, aid, activeStop.stopObservationId!, stopId);
      await vi.waitFor(async () => {
        const ended = await ipc.inspectSubagent(
          first,
          aid,
          child.childId,
          stopping.inputId
        );
        expect(ended.child.admissionPaused).toBe(true);
        expect(ended.child.assignment?.disposition).toBe("completed");
        expect(ended.stopObservationId).toBeNull();
        expect(cancellations).toBe(2);
      });
      expect(owner.dispatch).toHaveBeenCalledTimes(5);

      const inspect = (inputId?: string) =>
        ipc.inspectSubagent(first, aid, child.childId, inputId);
      const heldQueue = (await inspect()).childControls!;
      expect(heldQueue.available).toEqual(["message", "resume-queue"]);
      const message = { kind: "message", text: "Use the author's checklist." };
      const messageId = randomUUID();
      await expect(
        ipc.controlSubagentChild(
          second,
          attached.attachmentId,
          heldQueue.observationId,
          messageId,
          message
        )
      ).rejects.toThrow("native_chat_subagent_observation_unavailable");
      const childControl = (
        observationId: string,
        requestId: string,
        control: unknown
      ) =>
        ipc.controlSubagentChild(first, aid, observationId, requestId, control);
      await childControl(heldQueue.observationId, messageId, message);
      await childControl(heldQueue.observationId, messageId, message);
      expect((await inspect()).childControls?.pendingMessages).toBe(1);
      expect(owner.dispatch).toHaveBeenCalledTimes(5);

      const withdrawn = assign("Do not start this assignment.");
      await ipc.assignSubagent(first, aid, withdrawn);
      const stale = (await inspect(withdrawn.inputId)).childControls!;
      const retained = assign("Use the retained assignment.");
      await ipc.assignSubagent(first, aid, retained);
      const withdraw = { kind: "withdraw", inputId: withdrawn.inputId };
      await expect(
        childControl(stale.observationId, randomUUID(), withdraw)
      ).rejects.toThrow("stale_session_revision");
      const withBoth = (await inspect(withdrawn.inputId)).childControls!;
      const withdrawalId = randomUUID();
      await childControl(withBoth.observationId, withdrawalId, withdraw);
      await childControl(withBoth.observationId, withdrawalId, withdraw);
      expect((await inspect(withdrawn.inputId)).child).toMatchObject({
        admissionPaused: true,
        queuedInputIds: [retained.inputId],
        assignment: { disposition: "withdrawn" },
      });
      expect(owner.dispatch).toHaveBeenCalledTimes(5);

      const afterWithdrawal = (await inspect()).childControls!;
      const queueResumeId = randomUUID();
      const resumeQueue = { kind: "resume-queue" };
      await childControl(
        afterWithdrawal.observationId,
        queueResumeId,
        resumeQueue
      );
      await vi.waitFor(async () => {
        const next = await inspect(retained.inputId);
        expect(next.child.assignment?.result?.status).toBe("succeeded");
        expect(next.child.admissionPaused).toBe(false);
        expect(next.childControls?.pendingMessages).toBe(0);
      });
      await childControl(
        afterWithdrawal.observationId,
        queueResumeId,
        resumeQueue
      );
      expect(owner.dispatch).toHaveBeenCalledTimes(6);
      const nextRequest = owner.dispatch.mock.calls[5][0].toString();
      expect(nextRequest).toContain(message.text);
      expect(nextRequest).toContain(retained.instructions);
      expect(nextRequest).not.toContain(withdrawn.instructions);
    } finally {
      try {
        await chat?.close();
      } finally {
        connection.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  30_000
);
