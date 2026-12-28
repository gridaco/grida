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
  const {
    permissions: [permission],
    chatId,
  } = await view.read();
  await view.dispatch({
    type: "answer",
    chatId,
    id: permission.id,
    option: "no",
  });
  expect((await view.read()).messages.at(-1)?.text).toBe("Declined.");
  expect((await second.read()).permissions).toEqual([permission]);
  expect((await second.read()).status).toBe("running");
});

it("steers a waiting message and resumes only the other row after Stop", async () => {
  const example = scenario(scenes.find((scene) => scene.id === "queue")!);
  const { queue, chatId, turnId } = await example.read();
  const [first, next] = queue!.items;
  await example.dispatch({
    type: "queue",
    chatId,
    revision: queue!.revision,
    change: { type: "steer", id: first.id, turnId: turnId! },
  });
  expect(
    TranscriptActivity.project((await example.read()).messages[1]).at(-1)
  ).toMatchObject({ message: { role: "user", text: first.text } });
  await example.dispatch({ type: "stop", chatId });
  const held = (await example.read()).queue!;
  expect(held.items).toEqual([next]);
  expect(held.held).toBe(true);
  await example.dispatch({
    type: "queue",
    chatId,
    revision: held.revision,
    change: { type: "resume" },
  });
  expect((await example.read()).messages[2].text).toBe(next.text);
  expect((await example.read()).queue).toBeUndefined();
});
