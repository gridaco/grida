import { describe, expect, it, vi } from "vitest";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";
import type {
  AcpSelectionBridge,
  AcpWorkbenchRequest,
} from "../src/acp-selection-contract";
import { bindAcpWorkbench } from "./acp-workbench";
import { localWorkbenchId } from "../../editor/scaffolds/desktop/workbench/chat-workbench-handoff";

function setup() {
  const surfaces = {
    beforeWorkbenchChange: vi
      .fn<NonNullable<NativeChatEditorSurfaces["beforeWorkbenchChange"]>>()
      .mockResolvedValue(true),
    cancelWorkbenchChange:
      vi.fn<NonNullable<NativeChatEditorSurfaces["cancelWorkbenchChange"]>>(),
    activateWorkbench:
      vi.fn<NonNullable<NativeChatEditorSurfaces["activateWorkbench"]>>(),
    forgetWorkbench:
      vi.fn<NonNullable<NativeChatEditorSurfaces["forgetWorkbench"]>>(),
    open: vi.fn<NonNullable<NativeChatEditorSurfaces["open"]>>(),
  };
  let request!: (input: AcpWorkbenchRequest) => Promise<boolean>;
  const stop = vi.fn<() => void>();
  const bridge: AcpSelectionBridge = {
    listen: vi.fn<AcpSelectionBridge["listen"]>(),
    publish: vi.fn<AcpSelectionBridge["publish"]>(),
    workbench: (handle) => {
      request = handle;
      return stop;
    },
  };
  const dispose = bindAcpWorkbench(
    surfaces as unknown as NativeChatEditorSurfaces,
    bridge
  );
  return { request, ...surfaces, dispose, stop };
}

describe("Local chat workbench", () => {
  it("shares the normal tab transition, veto and deletion hooks with Grida", async () => {
    const w = setup();
    expect(await w.request({ type: "activate", id: "a" })).toBe(true);
    w.beforeWorkbenchChange.mockResolvedValueOnce(false);
    expect(await w.request({ type: "prepare", id: "b" })).toBe(false);
    await w.request({ type: "cancel" });
    expect(w.cancelWorkbenchChange).toHaveBeenCalledOnce();
    expect(w.activateWorkbench).toHaveBeenCalledExactlyOnceWith(
      { kind: "chat", id: localWorkbenchId("a") },
      expect.any(Function)
    );
    expect(await w.request({ type: "forget", id: "a" })).toBe(false);
    expect(await w.request({ type: "prepare", id: "b" })).toBe(true);
    expect(await w.request({ type: "activate", id: "b" })).toBe(true);
    expect(await w.request({ type: "forget", id: "a" })).toBe(true);
    expect(w.forgetWorkbench).toHaveBeenCalledExactlyOnceWith(
      localWorkbenchId("a")
    );
    w.dispose();
    expect(w.stop).toHaveBeenCalledOnce();
    expect(await w.request({ type: "activate", id: "c" })).toBe(false);
  });

  it("withdraws delayed file opens on chat change or unmount", async () => {
    const w = setup();
    const open = {
      type: "open",
      id: "a",
      path: "/slides/title.svg",
      expiresAtMs: Date.now() + 3000,
    } as const;
    await w.request({ type: "activate", id: "a" });
    expect(await w.request({ ...open, id: "b" })).toBe(false);
    expect(await w.request({ ...open, expiresAtMs: 0 })).toBe(false);
    expect(w.open).not.toHaveBeenCalled();
    const first = w.request(open);
    const valid = w.open.mock.calls[0][1];
    expect(valid()).toBe(true);
    await w.request({ type: "prepare", id: "b" });
    expect(valid()).toBe(false);
    expect(await first).toBe(false);
    await w.request({ type: "activate", id: "b" });
    const second = w.request({ ...open, id: "b" });
    w.dispose();
    expect(w.open.mock.calls[1][1]()).toBe(false);
    expect(await second).toBe(false);
  });
});
