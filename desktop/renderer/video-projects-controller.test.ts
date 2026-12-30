import { expect, it, vi } from "vitest";
import type {
  VideoProjectsBridge,
  VideoRecentProject,
} from "../src/bridge/video-comment";
import { VideoProjectsController } from "./video-projects-controller";

const first: VideoRecentProject = {
  id: "first",
  name: "First Film",
  path: "/projects/first",
  hasCover: false,
};
const second: VideoRecentProject = {
  id: "second",
  name: "Second Film",
  path: "/projects/second",
  hasCover: true,
};
const example = { id: "film-tom-tom", name: "Tom Tom" };
const selection = { exampleId: example.id };

async function setup() {
  const bridge = {
    listProjects: vi
      .fn<VideoProjectsBridge["listProjects"]>()
      .mockResolvedValue([first, second]),
    listExamples: vi
      .fn<VideoProjectsBridge["listExamples"]>()
      .mockResolvedValue([example]),
    createFromExample: vi
      .fn<VideoProjectsBridge["createFromExample"]>()
      .mockResolvedValue({ kind: "cancelled" }),
    createProject: vi
      .fn<VideoProjectsBridge["createProject"]>()
      .mockResolvedValue({ kind: "cancelled" }),
    openProject: vi
      .fn<VideoProjectsBridge["openProject"]>()
      .mockResolvedValue({ kind: "cancelled" }),
    openRecentProject: vi.fn<VideoProjectsBridge["openRecentProject"]>(),
    removeRecentProject: vi.fn<VideoProjectsBridge["removeRecentProject"]>(),
  };
  const presentation = {
    navigate: vi.fn<(destination: string) => void>(),
    error: vi.fn<(message: string) => void>(),
  };
  const controller = new VideoProjectsController(bridge, presentation);
  const unmount = controller.mount();
  await Promise.resolve();
  return { bridge, controller, presentation, unmount };
}

it("loads the gallery on entry without downloading a project or refetching on focus", async () => {
  const { bridge, controller, presentation } = await setup();
  await controller.refresh();
  expect(controller.read().examples).toEqual([example]);
  expect(bridge.listExamples).toHaveBeenCalledTimes(1);
  expect(bridge.createFromExample).not.toHaveBeenCalled();
  expect(presentation.navigate).not.toHaveBeenCalled();
});

it("keeps local projects available if the gallery fails and deduplicates retries", async () => {
  const { bridge, controller, presentation, unmount } = await setup();
  unmount();
  bridge.listExamples.mockClear();
  bridge.listExamples.mockRejectedValueOnce(new Error("offline"));
  controller.mount();
  expect(controller.read().examples).toBe("loading");
  await Promise.resolve();
  expect(bridge.listExamples).toHaveBeenCalledTimes(1);
  expect(controller.read().examples).toBe("failed");
  await controller.choose("create", () => true);
  expect(bridge.createProject).toHaveBeenCalledTimes(1);
  const load = controller.loadExamples();
  await controller.loadExamples();
  await load;
  expect(bridge.listExamples).toHaveBeenCalledTimes(2);
  expect(controller.read().examples).toEqual([example]);
  expect(controller.read().recent).toEqual([first, second]);
  expect(presentation.error).not.toHaveBeenCalled();
});

it("discards a list returned after another visit to Videos", async () => {
  const { bridge, controller, unmount } = await setup();
  const pending = Promise.withResolvers<readonly (typeof example)[]>();
  bridge.listExamples.mockReturnValueOnce(pending.promise);
  const load = controller.loadExamples();
  unmount();
  controller.mount();
  await Promise.resolve();
  pending.resolve([]);
  await load;
  expect(controller.read().examples).toEqual([example]);
});

it("creates one example at a time and navigates to the destination from Main", async () => {
  const { bridge, controller, presentation } = await setup();
  const pending =
    Promise.withResolvers<
      Awaited<ReturnType<VideoProjectsBridge["createFromExample"]>>
    >();
  bridge.createFromExample.mockReturnValueOnce(pending.promise);
  const create = controller.choose(selection, () => true);
  expect(controller.read()).toMatchObject({
    busy: true,
    creatingExample: example.id,
  });
  await controller.choose(selection, () => true);
  await controller.choose("create", () => true);
  await controller.choose("picker", () => true);
  expect(bridge.createFromExample).toHaveBeenCalledExactlyOnceWith(example.id);
  expect(bridge.createProject).not.toHaveBeenCalled();
  expect(bridge.openProject).not.toHaveBeenCalled();
  expect(bridge.openRecentProject).not.toHaveBeenCalled();
  const destination = "/desktop/workspace?video=1&project=film";
  pending.resolve({ kind: "opened", destination });
  await create;
  expect(presentation.navigate).toHaveBeenCalledExactlyOnceWith(destination);
  expect(controller.read().busy).toBe(false);
  expect(controller.read().creatingExample).toBeUndefined();
  expect(controller.read().recent).toEqual([first, second]);
});

it("keeps cancelled and late example creations quiet", async () => {
  const { bridge, controller, presentation } = await setup();
  await controller.choose(selection, () => true);
  bridge.createFromExample.mockResolvedValueOnce({
    kind: "opened",
    destination: "/late",
  });
  let onVideos = true;
  const create = controller.choose(selection, () => onVideos);
  onVideos = false;
  await create;
  expect(presentation.navigate).not.toHaveBeenCalled();
  expect(presentation.error).not.toHaveBeenCalled();
  expect(controller.read().busy).toBe(false);
});

it.each([
  [
    "destination-exists",
    "That destination already exists. Choose a new folder name.",
  ],
  ["example-unavailable", "Couldn’t install the example. Try again."],
] as const)(
  "explains %s without exposing native details",
  async (reason, message) => {
    const { bridge, controller, presentation } = await setup();
    bridge.createFromExample.mockResolvedValueOnce({
      kind: reason === "destination-exists" ? "invalid" : "unavailable",
      reason,
    });
    await controller.choose(selection, () => true);
    expect(presentation.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(presentation.navigate).not.toHaveBeenCalled();
    expect(controller.read().busy).toBe(false);
  }
);

it("hides native exception details and allows another attempt", async () => {
  const { bridge, controller, presentation } = await setup();
  bridge.createFromExample.mockRejectedValueOnce(new Error("/private/project"));
  await controller.choose(selection, () => true);
  expect(presentation.error).toHaveBeenCalledExactlyOnceWith(
    "Couldn’t install the example. Try again."
  );
  await controller.choose(selection, () => true);
  expect(bridge.createFromExample).toHaveBeenCalledTimes(2);
  expect(controller.read().busy).toBe(false);
});

it("discards an older refresh after removing a recent", async () => {
  const { bridge, controller } = await setup();
  const beforeRemoval = Promise.withResolvers<readonly VideoRecentProject[]>();
  bridge.listProjects
    .mockReturnValueOnce(beforeRemoval.promise)
    .mockResolvedValue([second]);
  bridge.removeRecentProject.mockResolvedValue({ removed: true });

  const olderRefresh = controller.refresh();
  await controller.remove(first.id);
  expect(bridge.removeRecentProject).toHaveBeenCalledExactlyOnceWith(first.id);
  expect(controller.read().recent).toEqual([second]);

  beforeRemoval.resolve([first, second]);
  await olderRefresh;
  expect(controller.read().recent).toEqual([second]);
});

it.each([
  ["missing", "Couldn’t find “First Film”."],
  ["unavailable", "Couldn’t open “First Film”. Try again."],
] as const)(
  "keeps a %s project in Recents and reports the error",
  async (kind, message) => {
    const { bridge, controller, presentation } = await setup();
    bridge.openRecentProject.mockResolvedValue({ kind, name: first.name });

    await controller.choose(first, () => true);

    expect(presentation.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(controller.read().recent).toEqual([first, second]);
  }
);

it("explains a missing timeline without removing its project", async () => {
  const { bridge, controller, presentation } = await setup();
  bridge.openRecentProject.mockResolvedValue({
    kind: "invalid",
    reason: "missing-timeline",
    name: first.name,
  });

  await controller.choose(first, () => true);

  expect(presentation.error).toHaveBeenCalledExactlyOnceWith(
    "“First Film” is missing its timeline. Restore it or choose another project."
  );
  expect(controller.read().recent).toEqual([first, second]);
});

it("leaves cancellations quiet and suppresses results after leaving Videos", async () => {
  const { bridge, controller, presentation, unmount } = await setup();
  await controller.choose("picker", () => true);
  const pending =
    Promise.withResolvers<
      Awaited<ReturnType<VideoProjectsBridge["openRecentProject"]>>
    >();
  bridge.openRecentProject.mockReturnValueOnce(pending.promise);
  const open = controller.choose(first, () => true);
  unmount();
  pending.resolve({ kind: "opened", destination: "/desktop/workspace" });
  await open;

  expect(presentation.error).not.toHaveBeenCalled();
  expect(presentation.navigate).not.toHaveBeenCalled();
});

it("removes only the selected Recent while its new list is pending", async () => {
  const { bridge, controller, presentation } = await setup();
  const reread = Promise.withResolvers<readonly VideoRecentProject[]>();
  bridge.removeRecentProject.mockResolvedValue({ removed: true });
  bridge.listProjects.mockReturnValueOnce(reread.promise);

  await controller.remove(first.id);
  expect(bridge.removeRecentProject).toHaveBeenCalledExactlyOnceWith(first.id);
  expect(controller.read().recent).toEqual([second]);
  expect(presentation.error).not.toHaveBeenCalled();

  reread.resolve([second]);
});
