import { expect, it } from "vitest";
import { TranscriptActivity } from "@/lib/agent-chat/transcript-activity";
import { ToolReport } from "@/lib/agent-chat/tool-report";
import { scenes, scenario } from "./fixtures";

it.each(scenes)("uses valid retained display data in $name", async (scene) => {
  const { messages } = await scenario(scene).read();
  const restored = JSON.parse(JSON.stringify(messages)) as typeof messages;
  for (const message of restored) {
    expect(TranscriptActivity.valid(message)).toBe(true);
    for (const tool of message.tools)
      expect(ToolReport.valid(tool.report)).toBe(true);
    expect(TranscriptActivity.project(message)).toEqual(
      TranscriptActivity.project(messages.find((m) => m.id === message.id)!)
    );
  }
});

it("isolates approval decisions between the overview and a reset example", async () => {
  const scene = scenes.find((s) => s.input === "approval")!;
  const view = scenario(scene);
  const second = scenario(scene);
  const permission = (await view.read()).permissions[0];
  await view.dispatch({ type: "answer", id: permission.id, option: "no" });
  expect((await view.read()).messages.at(-1)?.text).toBe("Declined.");
  expect((await second.read()).permissions).toEqual([permission]);
  expect((await second.read()).status).toBe("running");
});
