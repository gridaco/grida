import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  NativeAgentChat,
  type NativeAgentChatLaunch,
} from "./native-agent-chat";
import { NativeChatIpc } from "./native-chat-ipc";
import { NativeGatewayConnection } from "./native-gateway-connection";

const packaged = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

function chunk(index: number, delta: unknown, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: `queue-response-${index}`,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function provider() {
  const requests: string[] = [];
  const held = new Map<number, ServerResponse>();
  const server = createServer((request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (part: string) => {
      body += part;
    });
    request.on("end", () => {
      requests.push(body);
      const index = requests.length;
      if (
        (request.url !== "/v1/chat/completions" &&
          request.url !== "/api/v1/ai/chat/completions") ||
        index > 4
      ) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        chunk(index, { role: "assistant", content: `Fixture reply ${index}` })
      );
      if (index <= 2) held.set(index, response);
      else response.end(chunk(index, {}, "stop") + "data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("fixture_listener_unavailable");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    requests,
    release: (index: number) =>
      held.get(index)?.end(chunk(index, {}, "stop") + "data: [DONE]\n\n"),
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function heldChat(effortEnabled: boolean) {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "grida-queue-")
  );
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd, { mode: 0o700 });
  const endpoint = await provider();
  const origin = "https://editor.fixture.invalid";
  const frame = { url: `${origin}/desktop/workspace?id=workspace` };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  }) as unknown as WebContents;
  const event = {
    sender,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  let chat: NativeAgentChat | undefined;
  let gateway: NativeGatewayConnection | undefined;
  const onLifecycle =
    vi.fn<NonNullable<NativeAgentChatLaunch["onLifecycle"]>>();
  onTestFinished(async () => {
    try {
      await chat?.close();
    } finally {
      gateway?.close();
      await endpoint.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  if (effortEnabled)
    gateway = await NativeGatewayConnection.open({
      origin: endpoint.origin,
      account: {
        withGatewayGrant: async (_, accept) =>
          accept({
            token: "synthetic.queue.fixture",
            expiresAt: Date.now() + 120_000,
            subject: "queue-fixture",
            organizationId: 1,
            isCurrent: () => true,
          }),
      },
      network: {
        prepare: (target, headers) => (body, signal) =>
          fetch(target, {
            method: "POST",
            body: new Uint8Array(body),
            headers,
            signal,
          }),
      },
    });
  chat = await NativeAgentChat.start({
    resourcesPath: packaged!,
    stateDirectory: path.join(root, "state"),
    cwd,
    onLifecycle,
    ...(gateway
      ? { ...gateway.launch("fixture"), subagents: true }
      : {
          provider: "openai-compatible",
          endpoint: endpoint.endpoint,
          model: "fixture",
        }),
  });
  const active = { workspaceId: "workspace", chat };
  const ipc = new NativeChatIpc(origin, (candidate) =>
    candidate === sender ? active : null
  );
  const { attachmentId } = await ipc.create(event);
  expect(ipc.acceptsEffort(event)).toBe(effortEnabled);
  const snapshot = () => ipc.observe(event, attachmentId);
  const page = async () => {
    const basis = await snapshot();
    return ipc.queue(event, attachmentId, basis.observationId, 0);
  };
  const initial = await ipc.submit(
    event,
    attachmentId,
    "active",
    "Initial task."
  );
  await vi.waitFor(() => expect(endpoint.requests).toHaveLength(1));
  return {
    ipc,
    event,
    sender,
    attachmentId,
    initial,
    endpoint,
    snapshot,
    page,
    onLifecycle,
  };
}

describe.runIf(Boolean(packaged))("Desktop queue admission", () => {
  it("transfers a queued Ultra Act message only when Steer is requested on its row", async () => {
    const { ipc, event, attachmentId, initial, endpoint, snapshot } =
      await heldChat(true);
    const inputId = "queued-ultra";
    const text = "Use the revised budget.";
    const queued = await ipc.enqueue(
      event,
      attachmentId,
      inputId,
      text,
      "act",
      "ultra"
    );
    expect(queued).toMatchObject({
      inputId,
      disposition: "queued",
      turnId: null,
    });
    const observed = await snapshot();
    const { observationId } = observed;
    expect(observed.snapshot.current?.turnId).toBe(initial.turnId);
    const queue = await ipc.queue(event, attachmentId, observationId, 0);
    expect(queue.items).toMatchObject([
      { inputId, preview: text, effort: "ultra", steerable: true },
    ]);
    expect(queue.items[0].operatingRegime ?? "act").toBe("act");
    expect(endpoint.requests).toHaveLength(1);

    const requestId = "steer-row";
    const transfer = await ipc.steerQueued(event, attachmentId, {
      observationId,
      inputId,
      requestId,
    });
    expect(transfer).toMatchObject({
      action: "steer",
      inputId,
      turnId: initial.turnId,
    });
    await expect(
      ipc.queueActionReceipt(event, attachmentId, requestId)
    ).resolves.toEqual(transfer);
    await expect(
      ipc.inputReceipt(event, attachmentId, inputId)
    ).resolves.toMatchObject({
      disposition: "transferred",
      turnId: initial.turnId,
    });
    expect((await snapshot()).snapshot.queuedInputs).toBe(0);
    endpoint.release(1);
    await vi.waitFor(() => expect(endpoint.requests).toHaveLength(2));
    expect(endpoint.requests[1].split(text)).toHaveLength(2);
    expect(endpoint.requests[1]).not.toContain("collect_review");
    endpoint.release(2);
    await vi.waitFor(async () => {
      const { snapshot: settled } = await snapshot();
      expect(settled.current).toBeNull();
      expect(settled.latest).toMatchObject({
        turnId: initial.turnId,
        status: "succeeded",
      });
    });
    expect(endpoint.requests).toHaveLength(2);
  }, 15_000);

  it.each([false, true])(
    "edits the retained queue and steers the active turn with effort opt-in %s",
    async (effortEnabled) => {
      const {
        ipc,
        event,
        sender,
        attachmentId,
        initial,
        endpoint,
        snapshot,
        page,
        onLifecycle,
      } = await heldChat(effortEnabled);
      await ipc.enqueue(event, attachmentId, "a", "Alpha next.");
      await expect(
        ipc.enqueue(event, attachmentId, "b", "Beta next.", "invalid-mode")
      ).rejects.toThrow("native_chat_operating_regime_invalid");
      await expect(
        ipc.enqueue(
          event,
          attachmentId,
          "b",
          "Beta next.",
          "plan",
          "invalid-effort"
        )
      ).rejects.toThrow("native_chat_effort_invalid");
      await ipc.enqueue(
        event,
        attachmentId,
        "b",
        "Beta next.",
        "plan",
        effortEnabled ? "ultra" : undefined
      );
      await expect(
        ipc.enqueue(
          event,
          attachmentId,
          "b",
          "Beta next.",
          "plan",
          effortEnabled ? "standard" : "ultra"
        )
      ).rejects.toThrow(
        effortEnabled
          ? "submission_effort_changed"
          : "native_chat_effort_unavailable"
      );
      await ipc.enqueue(event, attachmentId, "c", "Gamma next.");
      expect((await page()).items).toEqual([
        {
          inputId: "a",
          preview: "Alpha next.",
          checkoutable: true,
          steerable: true,
          textOnly: true,
          textEditable: true,
        },
        {
          inputId: "b",
          preview: "Beta next.",
          checkoutable: true,
          steerable: false,
          textOnly: true,
          textEditable: true,
          operatingRegime: "plan",
          ...(effortEnabled && { effort: "ultra" }),
        },
        {
          inputId: "c",
          preview: "Gamma next.",
          checkoutable: true,
          steerable: true,
          textOnly: true,
          textEditable: true,
        },
      ]);
      const captured = await snapshot();
      await expect(
        ipc.queuedText(event, attachmentId, captured.observationId, "b")
      ).resolves.toBe("Beta next.");
      const replacement = {
        action: "replace",
        inputId: "b",
        text: "Beta revised.",
        observationId: captured.observationId,
        requestId: "replace-beta",
      };
      const replaced = await ipc.editQueue(event, attachmentId, replacement);
      await expect(
        ipc.editQueue(event, attachmentId, replacement)
      ).resolves.toEqual(replaced);
      await expect(
        ipc.editQueue(event, attachmentId, {
          ...replacement,
          text: "Different beta.",
        })
      ).rejects.toThrow("submission_input_changed");
      await expect(
        ipc.editQueue(event, attachmentId, {
          action: "withdraw",
          inputId: "a",
          observationId: captured.observationId,
          requestId: "stale",
        })
      ).rejects.toThrow("stale_session_revision");
      const prior = await ipc.inputReceipt(event, attachmentId, "b");
      expect(prior.disposition).toBe("superseded");
      expect(prior.replacementInputId).toEqual(expect.any(String));
      expect((await page()).items.map((item) => item.preview)).toEqual([
        "Alpha next.",
        "Beta revised.",
        "Gamma next.",
      ]);
      expect((await page()).items[1].operatingRegime).toBe("plan");
      expect((await page()).items[1].effort).toBe(
        effortEnabled ? "ultra" : undefined
      );

      await ipc.editQueue(event, attachmentId, {
        action: "move",
        inputId: "c",
        direction: "up",
        observationId: (await snapshot()).observationId,
        requestId: "move-gamma",
      });
      expect((await page()).items.map((item) => item.inputId)).toEqual([
        "a",
        "c",
        prior.replacementInputId,
      ]);
      // Dragging places a message at any position, not just one step.
      await ipc.editQueue(event, attachmentId, {
        action: "place",
        inputId: prior.replacementInputId!,
        index: 0,
        observationId: (await snapshot()).observationId,
        requestId: "place-beta",
      });
      expect((await page()).items.map((item) => item.inputId)).toEqual([
        prior.replacementInputId,
        "a",
        "c",
      ]);
      await ipc.editQueue(event, attachmentId, {
        action: "place",
        inputId: prior.replacementInputId!,
        index: 2,
        observationId: (await snapshot()).observationId,
        requestId: "place-beta-back",
      });
      expect((await page()).items.map((item) => item.inputId)).toEqual([
        "a",
        "c",
        prior.replacementInputId,
      ]);
      await ipc.editQueue(event, attachmentId, {
        action: "withdraw",
        inputId: "a",
        observationId: (await snapshot()).observationId,
        requestId: "remove-alpha",
      });
      expect(
        (await ipc.inputReceipt(event, attachmentId, "a")).disposition
      ).toBe("withdrawn");
      const target = (await snapshot()).snapshot.steerTarget;
      expect(target?.turnId).toBe(initial.turnId);
      const steering = {
        expectedTurnId: target!.turnId,
        inputId: "correct-active",
        text: "Correction for the active turn.",
        ...(effortEnabled && { effort: "ultra" }),
      };
      const staleSelection = { ...steering, selectionRevision: 99 };
      const corrected = await ipc.steerFollowUp(
        event,
        attachmentId,
        staleSelection
      );
      expect(corrected).toMatchObject({
        disposition: "transferred",
        outcome: { kind: "steered", turnId: initial.turnId },
      });
      await expect(
        ipc.steerFollowUp(event, attachmentId, staleSelection)
      ).resolves.toEqual(corrected);
      await expect(
        ipc.inputReceipt(event, attachmentId, steering.inputId)
      ).resolves.toEqual(corrected);
      expect((await page()).items.map((item) => item.preview)).toEqual([
        "Gamma next.",
        "Beta revised.",
      ]);
      endpoint.release(1);
      await vi.waitFor(() => expect(endpoint.requests).toHaveLength(2));
      expect(endpoint.requests[1]).toContain("Correction for the active turn.");
      expect(endpoint.requests[1]).not.toContain("Gamma next.");
      await ipc.control(event, attachmentId, {
        action: "stop",
        observationId: (await snapshot()).observationId,
        requestId: "stop-active",
      });
      await vi.waitFor(async () => {
        const basis = await snapshot();
        expect(basis.snapshot.current).toBeNull();
        expect(basis.snapshot.admissionPaused).toBe(true);
      });
      expect(endpoint.requests).toHaveLength(2);
      await expect(
        ipc.steerFollowUp(event, attachmentId, {
          ...staleSelection,
          inputId: "stale-fallback",
        })
      ).rejects.toThrow("chat_selection_revision_changed");
      const fallback = await ipc.steerFollowUp(event, attachmentId, {
        ...steering,
        inputId: "late",
      });
      expect(fallback).toMatchObject({
        disposition: "queued",
        outcome: { kind: "queued", reason: "target_unavailable" },
      });
      expect((await page()).items.map((row) => row.inputId)).toEqual([
        "c",
        prior.replacementInputId,
        "late",
      ]);
      await ipc.editQueue(event, attachmentId, {
        action: "withdraw",
        observationId: (await snapshot()).observationId,
        inputId: "late",
        requestId: "remove-late",
      });
      await expect(
        ipc.inputReceipt(event, attachmentId, "late")
      ).resolves.toMatchObject({
        disposition: "withdrawn",
        outcome: fallback.outcome,
      });
      await ipc.editQueue(event, attachmentId, {
        action: "resume",
        observationId: (await snapshot()).observationId,
        requestId: "resume-queue",
      });
      await vi.waitFor(() => expect(endpoint.requests).toHaveLength(4), {
        timeout: 5000,
      });
      expect(endpoint.requests[2]).not.toContain("Plan is active");
      expect(endpoint.requests[3]).toContain("Plan is active");
      expect(endpoint.requests[3].includes("collect_review")).toBe(
        effortEnabled
      );
      await vi.waitFor(async () => {
        expect((await snapshot()).snapshot.current).toBeNull();
        expect(
          (
            await ipc.inputReceipt(
              event,
              attachmentId,
              prior.replacementInputId!
            )
          ).disposition
        ).toBe("completed");
      });
      expect(endpoint.requests[2]).toContain("Gamma next.");
      expect(endpoint.requests[2]).not.toContain("Beta revised.");
      expect(endpoint.requests[3]).toContain("Beta revised.");
      // Read both previews only after the second queued turn has settled.
      const completed = await vi.waitFor(() => {
        const notices = onLifecycle.mock.calls.flatMap(([event]) =>
          event.kind === "settled" && event.status === "succeeded"
            ? [event]
            : []
        );
        expect(notices).toHaveLength(2);
        return notices;
      });
      const previews = await Promise.all(
        completed.map((event) => event.readPreview!())
      );
      expect(previews).toEqual([
        { title: "Initial task.", text: "Fixture reply 3" },
        { title: "Initial task.", text: "Fixture reply 4" },
      ]);
      sender.emit("did-start-navigation", { isMainFrame: true });
      await expect(
        ipc.steerFollowUp(event, attachmentId, steering)
      ).rejects.toThrow("native_chat_attachment_unavailable");
    },
    15_000
  );
});
