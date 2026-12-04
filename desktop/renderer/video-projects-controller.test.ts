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

async function setup() {
  const bridge = {
    listProjects: vi
      .fn<VideoProjectsBridge["listProjects"]>()
      .mockResolvedValue([first, second]),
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

it("removes a confirmed missing recent and discards the older refresh", async () => {
  const { bridge, controller, presentation } = await setup();
  const beforeRemoval = Promise.withResolvers<readonly VideoRecentProject[]>();
  bridge.listProjects
    .mockReturnValueOnce(beforeRemoval.promise)
    .mockResolvedValue([second]);
  bridge.openRecentProject.mockResolvedValue({
    kind: "missing",
    name: first.name,
    recentRemoved: true,
  });

  const olderRefresh = controller.refresh();
  await controller.choose(first, () => true);
  expect(bridge.openRecentProject).toHaveBeenCalledExactlyOnceWith(first.id);
  expect(presentation.error).toHaveBeenCalledExactlyOnceWith(
    "Couldn’t find “First Film”. Removed from Recents."
  );
  expect(controller.read().recent).toEqual([second]);

  beforeRemoval.resolve([first, second]);
  await olderRefresh;
  expect(controller.read().recent).toEqual([second]);
});

it("keeps an inaccessible project and reports its unavailable state once", async () => {
  const { bridge, controller, presentation } = await setup();
  bridge.openRecentProject.mockResolvedValue({
    kind: "unavailable",
    name: first.name,
  });

  await controller.choose(first, () => true);

  expect(presentation.error).toHaveBeenCalledExactlyOnceWith(
    "Couldn’t open “First Film”. Try again."
  );
  expect(controller.read().recent).toEqual([first, second]);
});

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
