// GRIDA-SEC-004 / GRIDA-SEC-008 / GRIDA-SEC-014 — keep connections and storage
// in the same private profile as the development window. Local adapters never
// receive this service, its providers, or a Grida account.
import { app, net, shell } from "electron";
import path from "node:path";
import { mkdir, lstat } from "node:fs/promises";
import { readGlobalConfig } from "../src/main/native-agent-files";
import { DesktopPersonalization } from "../src/main/desktop-personalization";
import { ModelCatalogueStore } from "@grida/ai-host/model-catalogue";
import { DesktopAccountSession } from "../src/main/account-session";
import { desktopCommands } from "../src/main/desktop-commands";
import {
  NativeDesktopAgent,
  type DesktopChatLifecycle,
} from "../src/main/native-desktop-agent";
import { NativeDesktopProfile } from "../src/main/native-desktop-profile";
import { createDesktopArchives } from "../src/main/native-desktop-archives";
import { createDesktopChatCatalog } from "../src/main/native-desktop-chat-catalog";
import {
  openNativeChatSelections,
  nativeWorkspaceChatIpc,
} from "../src/main/native-workspace-chat";
import {
  configureServicesSidecar,
  getServicesSidecarInfo,
  startOptionalProviderServices,
} from "../src/main/services-sidecar-supervisor";

export async function startGridaChat(
  directory: string,
  film: Parameters<typeof desktopCommands>[1],
  admitted: () => boolean,
  onLifecycle: DesktopChatLifecycle
) {
  const home = path.join(directory, "Home");
  const data = path.join(directory, "Agent");
  const media = path.join(directory, "Media");
  for (const root of [home, data, media]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o022
    )
      throw new Error("Expected a private chat directory");
  }
  const profile = {
    isPackaged: false,
    nativeChat: "ordinary" as const,
    userHome: app.getPath("home"),
    userData: app.getPath("userData"),
    providerHome: home,
    configHome: home,
    agentData: data,
    mediaRoot: media,
    projectsRoot: path.join(app.getPath("home"), "Grida ACP Projects"),
    temp: app.getPath("temp"),
    resourcesPath: path.join(__dirname, "extensions"),
    catalogueDirectory: path.join(directory, "model-catalogue"),
    editorBaseUrl: "http://localhost:3000",
  };
  const catalogue = new ModelCatalogueStore({
    directory: profile.catalogueDirectory,
    fetch: net.fetch,
    offline: true,
  });
  app.once("will-quit", () => catalogue.dispose());
  configureServicesSidecar({ ...profile, catalogue: () => catalogue.view() });
  const account = new DesktopAccountSession({
    base_url: profile.editorBaseUrl,
    // The standalone launcher has no authenticated web entry window.
    fetch: async () => new Response(null, { status: 401 }),
  });
  const protection = NativeDesktopProfile.ordinaryChatProtection(app);
  const native = await NativeDesktopAgent.prepareOrdinary(
    account,
    profile.resourcesPath,
    {
      workspace: [...protection.workspace, directory],
      launch: [...protection.launch, directory],
    },
    {
      onLifecycle,
      bundledCommands: desktopCommands(profile.resourcesPath, film),
      openExternal: (url) => shell.openExternal(url),
      modelCatalogue: catalogue,
      chatTitles: true,
    }
  );
  try {
    await catalogue.start();
    const selections = await openNativeChatSelections(native, profile.userData);
    const history = createDesktopChatCatalog(native, profile.resourcesPath);
    const archives = createDesktopArchives(native, profile.resourcesPath);
    if (!history || !archives) throw new Error("native_chat_history_missing");
    native.bindChatRoutes(history.live, selections, admitted);
    // Main owns the workspace catalog. Only provider services use the sidecar.
    await startOptionalProviderServices();
    // Wait for initial readiness only. An established conversation owns
    // its own recovery if the provider service restarts later.
    let opening = !getServicesSidecarInfo();
    const availability = {
      starting() {
        if (opening && getServicesSidecarInfo()) opening = false;
        return opening;
      },
    };
    // Upgrade only the original Queue/Steer preference. Never import hooks,
    // credentials or unrelated configuration into the agent home.
    if ((await readGlobalConfig(home)) === null) {
      const previous = new DesktopPersonalization(
        path.join(directory, "config.toml")
      );
      const setting = await previous
        .getPersonalization()
        .catch(() => undefined);
      if (setting?.followUpBehavior === "steer")
        await native.personalization.setPersonalization({
          followUpBehavior: "steer",
        });
    }
    return {
      native,
      availability,
      ipc: {
        profile,
        archives,
        ...nativeWorkspaceChatIpc(native, profile.resourcesPath),
        chat_catalog: history,
        native_chat_selections: selections,
        personalization: native.personalization,
        global_hooks: native.globalHooks,
      },
    };
  } catch (error) {
    await native.close();
    throw error;
  }
}
