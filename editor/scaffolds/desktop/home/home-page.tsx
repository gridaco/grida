"use client";

/**
 * Desktop welcome window — a shared composer with galleries for output presets.
 *
 * Composer-first and outcome-first: describe what you want, or gather references
 * from the gallery, and the workspace opens with that request as the first turn
 * of a new chat. Grida uses {@link welcome_message}. Local agents stage only
 * their own prompt and explicitly selected settings with Desktop. The composer targets the
 * DEFAULT workspace — the managed root `~/Documents/Grida Projects`, always
 * registered — unless the workspace picker aims it at an existing project.
 * "Open folder…" and the recents list stay for opening work that already
 * exists. Submitting an otherwise empty composer simply enters the
 * selected/default workspace without starting a turn.
 *
 * The home NEVER mints a per-session folder: the agent roots at the workspace
 * and decides on turn one whether it becomes a board, a deck or a tree of
 * files (guided by its skills), writing only what it decides.
 *
 * In Images, a reference card opens related Library ideas; its Add action drops that
 * reference into the composer's tray. A slides template is selected directly
 * (references multi-select; a template is single-select, like choosing one
 * Keynote theme). Neither action starts work on its own. Image references
 * travel with the first message as context. A picked template is copied into the
 * workspace as its own deck, and the first message names that copy so the
 * agent adapts it. The model picker offers the native connections a new chat
 * can choose before its workspace opens; the opened workspace selects it.
 */

import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { XIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@app/ui/components/button";
import { cn } from "@app/ui/lib/utils";
import {
  getDesktopBridge,
  useDesktopBridge,
  workspaces as workspacesNs,
  type Workspace,
} from "@/lib/desktop/bridge";
import { welcome_message } from "@/lib/desktop/welcome-message";
import { imagesMessageContext } from "@/lib/desktop/images-message-context";
import { workflowMessageContext } from "@/lib/desktop/workflow-message-context";
import { TitleBar } from "@/scaffolds/desktop/chrome/title-bar";
import { AgentComposer } from "@/scaffolds/desktop/shared/agent-composer";
import { AgentPermissionConfirmation } from "@/scaffolds/desktop/shared/agent-permission-confirmation";
import { HomeComposer } from "./home-composer";
import {
  HomeLocalComposer,
  explainLocalFiles,
  useHomeAgents,
} from "./home-local-composer";
import { ComposerAgent } from "../shared/composer-agent";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { NativeAttachmentCard } from "@/scaffolds/desktop/workbench/native-attachment-card";
import { useSkillMentions } from "@/scaffolds/desktop/shared/use-skill-mentions";
import { useWorkspaceFileMentions } from "@/scaffolds/desktop/shared/use-workspace-file-mentions";
import { WorkspaceCanvasCreation } from "@/scaffolds/desktop/workbench/workspace-canvas-creation";
import {
  ComposerDropArea,
  type ComposerCatalog,
  type ComposerController,
  type ComposerTransfer,
} from "@/kits/composer";
import {
  LibraryExplorerView,
  type LibraryExplorerViewHandle,
} from "@/kits/library-explorer";
import { WorkspaceOpening } from "@/scaffolds/desktop/workbench/workspace-workbench-url";
import { resolveLibraryExplorerPage } from "@/scaffolds/desktop/shared/design-search";
import { SlidesTemplateGallery } from "./slides-template-gallery";
import { WorkflowGallery, WorkflowReferenceTray } from "./workflow-gallery";
import {
  workflowShowcaseUrl,
  type WorkflowShowcase,
} from "./workflow-showcases";
// `import type` is erased at build — it does NOT pull the loader (and its
// fflate/dotcanvas deps) into the home chunk; the gallery's dynamic `import()`
// stays the sole code-split boundary. The home only holds the picked template
// object and copies its `files` (the unzipped bundle) into the workspace.
import type { SlidesTemplate } from "@/lib/slides-templates";
import { RecentProjectsCommand } from "./recent-projects-command";
import { WorkspacePicker } from "./workspace-picker";
import {
  ApplicationPreset,
  type ApplicationPresetId,
} from "./application-preset";
import { PresetRail } from "./preset-rail";
import type { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";
import { WindowContentState } from "@/lib/desktop/window-content-state";
import { WindowContentMarker } from "@/scaffolds/desktop/shared/window-content-marker";
import { NativeChatController } from "@/lib/agent-chat/native-chat-controller";

const NOOP = () => {};
const HOME_WORKSPACE_KEY = "grida.homeWorkspace";
const WELCOME_LIBRARY_SOURCE = { kind: "browse" } as const;
type WelcomeDropHandler = (event: ComposerTransfer.Event) => void;

/**
 * The native host adds `?startup=restore-last-workspace` only to the cold-start
 * welcome window. Explicit Home navigation, File → New Window, auth callback,
 * and macOS re-activation all use plain `/desktop/welcome` and stay here.
 */
export default function DesktopHomePage({
  videoPage,
}: {
  videoPage?: ReactNode;
}) {
  return (
    <Suspense fallback={<StartupRestoreScreen />}>
      <DesktopWelcomeRoute videoPage={videoPage} />
    </Suspense>
  );
}

function DesktopWelcomeRoute({ videoPage }: { videoPage?: ReactNode }) {
  const router = useRouter();
  const params = useSearchParams();
  const shouldRestore = params.get("startup") === "restore-last-workspace";
  const onboardingWorkspaceId = params.get("onboardingWorkspace");
  const videoAvailable = Boolean(videoPage);
  const preset = ApplicationPreset.fromParam(
    params.get("preset"),
    videoAvailable
  );
  const showingVideos = preset === "video";
  const [visitedWelcome, setVisitedWelcome] = useState(!showingVideos);
  const welcomeDrop = useRef<WelcomeDropHandler>(null);
  useEffect(() => {
    if (!shouldRestore && !showingVideos) setVisitedWelcome(true);
  }, [shouldRestore, showingVideos]);

  useEffect(() => {
    if (!shouldRestore) return;
    let cancelled = false;
    void WindowContentState.resolve(window.localStorage, {
      list: workspacesNs.list,
      openFolder: workspacesNs.openFolder,
      readdir: workspacesNs.readdir,
    })
      .catch((err) => {
        if (!cancelled) {
          console.warn("[welcome] couldn't restore window content:", err);
        }
        return null;
      })
      .then((target) => {
        if (cancelled) return;
        if (target && target.surface !== "home") {
          router.replace(WindowContentState.href(target));
          return;
        }
        // The startup directive is spent. Back and reload should stay on Home.
        const url = new URL(window.location.href);
        url.searchParams.delete("startup");
        window.history.replaceState(null, "", url);
      });
    return () => {
      cancelled = true;
    };
  }, [router, shouldRestore]);

  function selectPreset(next: ApplicationPresetId) {
    const url = new URL(window.location.href);
    if (preset === next) return;
    if (next === ApplicationPreset.DEFAULT) url.searchParams.delete("preset");
    else url.searchParams.set("preset", next);
    window.history.pushState(null, "", url);
  }

  if (shouldRestore) return <StartupRestoreScreen />;

  return (
    <ComposerDropArea
      onTransfer={
        showingVideos ? undefined : (event) => welcomeDrop.current?.(event)
      }
      className="flex h-svh w-full flex-col bg-background"
    >
      <WindowContentMarker surface="home" />
      <TitleBar className="border-b-0" />
      <div className="flex min-h-0 flex-1">
        <PresetRail
          value={preset}
          onChange={selectPreset}
          videoAvailable={videoAvailable}
        />
        {/* Keep the live draft and workspace selection when visiting Videos. */}
        {(!showingVideos || visitedWelcome) && (
          <WelcomeSurface
            initialWorkspaceId={onboardingWorkspaceId}
            preset={preset}
            onPresetChange={selectPreset}
            dropHandler={welcomeDrop}
            hidden={showingVideos}
          />
        )}
        {showingVideos && videoPage}
      </div>
    </ComposerDropArea>
  );
}

function StartupRestoreScreen() {
  return (
    <div className="flex h-svh w-full flex-col bg-background">
      <TitleBar className="border-b-0" />
      <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        Restoring window…
      </div>
    </div>
  );
}

function WelcomeHeading({
  question,
  children,
}: {
  question: string;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();

  return (
    <h1 className="absolute inset-x-0 bottom-full mb-8 flex items-baseline justify-center gap-x-1.5 text-center text-lg font-normal tracking-tight whitespace-nowrap select-none sm:text-xl">
      <span className="sr-only">{question} </span>
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={question}
          aria-hidden="true"
          className="shrink-0"
          exit={{ opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.12 }}
        >
          {question.split(" ").map((word, index) => (
            <Fragment key={index}>
              {index > 0 && " "}
              <motion.span
                className="inline-block"
                initial={reduceMotion ? false : { opacity: 0, x: -4 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{
                  delay: reduceMotion ? 0 : 0.085 + index * 0.026,
                  duration: reduceMotion ? 0 : 0.16,
                  ease: "easeOut",
                }}
              >
                {word}
              </motion.span>
            </Fragment>
          ))}
        </motion.span>
      </AnimatePresence>
      <motion.span
        layout={reduceMotion ? false : "position"}
        transition={{ layout: { duration: 0.32, ease: "easeInOut" } }}
        className="inline-flex min-w-0 max-w-full items-baseline"
      >
        <span className="shrink-0 pr-1">in</span>
        {children}?
      </motion.span>
    </h1>
  );
}

function WelcomeSurface({
  initialWorkspaceId,
  preset,
  onPresetChange,
  dropHandler,
  hidden,
}: {
  initialWorkspaceId: string | null;
  preset: ApplicationPresetId;
  onPresetChange: (preset: ApplicationPresetId) => void;
  dropHandler: RefObject<WelcomeDropHandler | null>;
  hidden: boolean;
}) {
  const router = useRouter();
  const bridge = useDesktopBridge();
  const supportsAttachmentBatches = !!bridge?.nativeChat?.submitAttachments;
  const [composer] = useState(() => new HomeComposer());
  const home = useHomeAgents();
  // The gallery presets use Grida's template, attachment and reference
  // contracts. Only the general composer hands off a plain project prompt.
  const agent = preset === ApplicationPreset.DEFAULT ? home.agent : "grida";
  const local = agent !== "grida" && !!home.bridge;
  const localEditor = useRef<AgentComposerDraft | null>(null);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const staged = useSyncExternalStore(
    composer.subscribe,
    composer.read,
    composer.read
  );
  useEffect(() => {
    void composer.restore();
    return composer.resetPermissionMode;
  }, [composer]);
  useEffect(() => {
    if (staged.permissionError) toast.error(staged.permissionError);
  }, [staged.permissionError]);
  const filePicker = useRef<HTMLInputElement>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const editorRef = useRef<
    | (Pick<
        ComposerController,
        "readDocument" | "restoreDocument" | "focus"
      > & {
        draftKey: string;
      })
    | null
  >(null);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", composer.flushNextDraft);
    return () => {
      window.removeEventListener("pagehide", composer.flushNextDraft);
      composer.flushNextDraft();
    };
  }, [composer]);
  const galleryRef = useRef<HTMLDivElement>(null);
  const galleryMotionRef = useRef<HTMLDivElement>(null);
  // The home's single page-scroll container — everything (composer, gallery)
  // scrolls together inside it; the gallery virtualizes against it.
  const scrollRef = useRef<HTMLDivElement>(null);
  const libraryRef = useRef<LibraryExplorerViewHandle>(null);
  const [openingFolder, setBusy] = useState(false);
  const {
    acceptsAutomaticApprovalReview,
    defaultsToAutomaticReview,
    welcomeProfiles,
    welcomeTurnCapabilities,
    prepareWelcomeFullAccess,
    prepareWelcomeAutomaticReview,
    answerWelcomeFullAccess,
    startWelcomeFullAccess,
    welcomeFullAccessAcrossPresets,
  } = bridge?.nativeChat ?? {};
  useEffect(
    () =>
      composer.connectAutomaticReview(
        acceptsAutomaticApprovalReview,
        defaultsToAutomaticReview
      ),
    [composer, acceptsAutomaticApprovalReview, defaultsToAutomaticReview]
  );
  const accessHost =
    prepareWelcomeFullAccess &&
    answerWelcomeFullAccess &&
    startWelcomeFullAccess
      ? {
          prepare: prepareWelcomeFullAccess,
          prepareAutomatic: staged.automaticReviewAvailable
            ? prepareWelcomeAutomaticReview
            : undefined,
          answer: answerWelcomeFullAccess,
          start: startWelcomeFullAccess,
        }
      : undefined;
  const showWorkflows = preset === "workflows";
  const showImages = preset === "image";
  const showSlides = preset === "slides";
  const showGallery = showWorkflows || showImages || showSlides;
  const presetSpec = ApplicationPreset.byId(preset);
  const PresetIcon = presetSpec.icon;
  // Recent-projects quick switcher (⌃R, VS Code's "Open Recent"). Keeps the
  // home minimal — no persistent recents list.
  const [commandOpen, setCommandOpen] = useState(false);
  const [savedWorkspaceId] = useState(() => {
    try {
      return window.localStorage.getItem(HOME_WORKSPACE_KEY);
    } catch {
      return null;
    }
  });
  // Undefined awaits the registry; null targets the managed default workspace.
  const [target, setTarget] = useState<Workspace | null | undefined>(
    initialWorkspaceId || savedWorkspaceId ? undefined : null
  );
  const selectWorkspace = useCallback(
    (workspace: Workspace | null) => {
      if (composer.read().outgoing) return;
      setTarget(workspace);
      try {
        if (workspace)
          window.localStorage.setItem(HOME_WORKSPACE_KEY, workspace.id);
        else window.localStorage.removeItem(HOME_WORKSPACE_KEY);
      } catch {
        // The picker still works when storage is unavailable.
      }
      if (initialWorkspaceId) {
        const url = new URL(window.location.href);
        url.searchParams.delete("onboardingWorkspace");
        window.history.replaceState(window.history.state, "", url);
      }
    },
    [composer, initialWorkspaceId]
  );
  // Older Desktop builds revoke the approval on every preset URL change.
  const permissionPresetScope =
    welcomeFullAccessAcrossPresets === true ? undefined : preset;
  useEffect(
    () => composer.resetPermissionMode(),
    [agent, composer, permissionPresetScope, target?.id]
  );
  const composerDraft = useMemo(
    () => composer.draftFor(target?.id ?? "default"),
    [composer, target?.id]
  );
  const workspaceReady = target !== undefined;
  useEffect(() => {
    if (!workspaceReady) return;
    composer.recoverDraft(
      composerDraft.key,
      (workspaceId, requestId) =>
        welcome_message.pending(workspaceId)?.message.requestId === requestId
    );
  }, [composer, composerDraft.key, workspaceReady]);
  const draftReady = workspaceReady && staged.draftKey === composerDraft.key;
  const busy =
    !draftReady ||
    localSubmitting ||
    openingFolder ||
    staged.busy ||
    staged.permissionBusy ||
    !!staged.outgoing;
  const [defaultWorkspace, setDefaultWorkspace] = useState<Workspace | null>(
    null
  );
  const defaultWorkspaceRead = useRef<Promise<Workspace | null> | null>(null);
  const destination = target ?? defaultWorkspace;
  const searchMentions = useWorkspaceFileMentions(destination?.id);
  const skillMenu = useSkillMentions(
    bridge?.nativeChat?.skills,
    destination?.id
  );
  const catalog = useMemo<ComposerCatalog>(
    () => ({
      commands: [],
      mentions: [],
      searchMentions,
      skillMentions: skillMenu.mentions,
    }),
    [searchMentions, skillMenu.mentions]
  );
  // Keep the Images picks while browsing other presets.
  const [pickedRefs, setPickedRefs] = useState<
    chat_vocabulary.DesignReference[]
  >([]);
  const selectedRefIds = useMemo(
    () => new Set(pickedRefs.map((p) => p.id)),
    [pickedRefs]
  );
  const [workflowSelection, setWorkflowSelection] = useState<
    readonly WorkflowShowcase[]
  >([]);
  const workflowPicks = useMemo(
    () =>
      workflowSelection.map((showcase, index) => ({
        showcase,
        number: index + 1,
      })),
    [workflowSelection]
  );
  const selectedWorkflows = showWorkflows ? workflowPicks : undefined;
  // The slides template the user picked from the gallery — single-select (you
  // start from ONE template, like choosing a Keynote theme). Null = none. It's
  // an attachment-style reference, NOT an instant start: the composer send seeds
  // its bundle into the session scratch and hands it to the agent (see `start`).
  const [templatePick, setPickedTemplate] = useState<SlidesTemplate | null>(
    null
  );
  const pickedTemplate = showSlides ? templatePick : null;
  useEffect(() => {
    if (!showSlides) setPickedTemplate(null);
  }, [showSlides]);
  // Composer docking: the composer starts as the in-flow hero, then floats as a
  // fixed bottom bar once it scrolls out of view — so you can keep writing while
  // browsing the gallery. It's the SAME element (its position toggles), so the
  // Tiptap draft, focus, and caret survive the transition; `heroHeight` is a
  // spacer that holds its old spot so the gallery doesn't jump when it detaches.
  const composerRef = useRef<HTMLDivElement>(null);
  const composerSlotRef = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  const [heroHeight, setHeroHeight] = useState<number>();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);

  const previousPreset = useRef(preset);
  useLayoutEffect(() => {
    if (previousPreset.current === preset) return;
    previousPreset.current = preset;
    scrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
    setDocked(false);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const animation = galleryMotionRef.current?.animate(
      [
        { opacity: 0.35, transform: "translateX(12px)" },
        { opacity: 1, transform: "translateX(0)" },
      ],
      { duration: 220, easing: "ease-out", fill: "backwards" }
    );
    return () => animation?.cancel();
  }, [preset]);

  const refreshWorkspaces = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    try {
      const nextWorkspaces = await workspacesNs.list();
      setWorkspaces(nextWorkspaces);
      setTarget((current) => {
        if (current !== undefined) return current;
        return (
          nextWorkspaces.find(({ id }) => id === initialWorkspaceId) ??
          nextWorkspaces.find(({ id }) => id === savedWorkspaceId) ??
          null
        );
      });
    } catch (err) {
      // Non-fatal — the welcome page can still create or open a folder.
      console.warn("[welcome] workspaces.list failed:", err);
      setTarget((current) => current ?? null);
    }
  }, [initialWorkspaceId, savedWorkspaceId]);

  useEffect(() => {
    void refreshWorkspaces();
    // Re-fetch on focus so the File menu's "Open Folder…" surfaces here
    // even when the welcome window is already visible.
    const onFocus = () => void refreshWorkspaces();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshWorkspaces]);

  // ⌃R toggles the recent-projects palette (Ctrl, NOT Cmd — Cmd+R reloads the
  // window in Electron). preventDefault so no reload accelerator fires.
  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        if (e.repeat) return; // holding the key must not flicker the palette
        setCommandOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden]);

  // Track the composer's natural (in-flow) height so the spacer can reserve it
  // when the composer detaches to float — otherwise the flow collapses and the
  // gallery jumps up by the composer's height at the dock moment. Freeze the
  // in-flow spacer while docked, and keep measuring the floating composer so
  // the Workflows gallery can scroll clear of it as the draft grows.
  const dockedRef = useRef(docked);
  dockedRef.current = docked;
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const scroller = scrollRef.current;
    const measure = () => {
      const height = el.offsetHeight;
      if (!dockedRef.current) setHeroHeight(height);
      scroller?.style.setProperty("--welcome-composer-height", `${height}px`);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // Dock the composer once its hero slot scrolls past the top of the page, and
  // restore it in place when scrolled back up. We watch the SLOT (which stays in
  // flow as a spacer even while the composer floats) rather than the composer
  // itself — the floated bar re-enters the viewport at the bottom, so watching it
  // would immediately undock and thrash. Gone above the top edge → float.
  useEffect(() => {
    const root = scrollRef.current;
    const slot = composerSlotRef.current;
    if (!root || !slot) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        const rootTop = entry.rootBounds?.top ?? 0;
        setDocked(
          !entry.isIntersecting && entry.boundingClientRect.top <= rootTop
        );
      },
      { root, threshold: 0 }
    );
    io.observe(slot);
    return () => io.disconnect();
  }, []);

  // Native connection choices for the first chat. Only choices that do not
  // depend on a workspace are offered here; the opened workspace selects the
  // chosen one as a new connection. `null` keeps the workspace default.
  const modelSelection = useMemo(
    () => new NativeChatController.ModelSelection(),
    []
  );
  const {
    profiles,
    profilesLoaded,
    profileId,
    error: profileReadError,
    subscriptionProgress,
    subscriptionRecovery,
    subscriptionReconnected,
  } = useSyncExternalStore(
    modelSelection.subscribe,
    modelSelection.read,
    modelSelection.read
  );
  const awaitingProfiles = !!welcomeProfiles && !profilesLoaded;
  const checkTurnCapabilities = !awaitingProfiles && !subscriptionRecovery;
  const chatgptBridge = bridge?.chatgpt;
  useEffect(
    () =>
      modelSelection.observeChatGptConnection(chatgptBridge, welcomeProfiles),
    [modelSelection, chatgptBridge, welcomeProfiles]
  );
  useLayoutEffect(
    () =>
      composer.connectTurnCapabilities(
        destination?.id,
        profileId,
        checkTurnCapabilities ? welcomeTurnCapabilities : undefined
      ),
    [
      composer,
      destination?.id,
      profileId,
      checkTurnCapabilities,
      welcomeTurnCapabilities,
    ]
  );
  useEffect(() => {
    composer.initializeEffort(profiles?.newChatDefault?.effort);
  }, [composer, profiles?.newChatDefault?.effort]);
  const readProfiles = useCallback(() => {
    if (welcomeProfiles) void modelSelection.refresh(welcomeProfiles);
  }, [modelSelection, welcomeProfiles]);
  const refreshOptions = useCallback(() => {
    void composer.refreshTurnCapabilities();
    if (defaultWorkspaceRead.current) return;
    const request = workspacesNs.getDefault();
    defaultWorkspaceRead.current = request;
    void request
      .then((workspace) => {
        if (defaultWorkspaceRead.current === request)
          setDefaultWorkspace(workspace);
      }, NOOP)
      .finally(() => {
        if (defaultWorkspaceRead.current === request)
          defaultWorkspaceRead.current = null;
      });
  }, [composer]);
  useEffect(() => {
    const refresh = () => {
      readProfiles();
      refreshOptions();
      composer.refreshAutomaticReview();
    };
    refresh();
    // Settings can add a provider key or endpoint in another window.
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      modelSelection.release();
      defaultWorkspaceRead.current = null;
    };
  }, [bridge, composer, readProfiles, refreshOptions, modelSelection]);

  // Open a workspace and, when there is one, leave the first message for its
  // chat. An empty message enters the workspace without starting a turn.
  const submission = useCallback(
    (
      text: string,
      skills?: HomeComposer.Input["skills"]
    ): HomeComposer.Input => {
      const template = pickedTemplate;
      const workflowReferences = selectedWorkflows?.map(
        ({ number, showcase }) => ({
          number,
          title: showcase.title,
          showcaseUrl: workflowShowcaseUrl(showcase.slug),
          sourceUrl: `https://github.com/gridaco/fx/tree/main/examples/${showcase.sourceFolder}`,
          templateId: showcase.templateId,
          posterUrl: showcase.preview.image,
        })
      );
      const messageContext = showWorkflows
        ? workflowMessageContext(workflowReferences ?? [])
        : showImages
          ? imagesMessageContext(pickedRefs)
          : undefined;
      const hasRequest =
        text.trim() ||
        template ||
        messageContext?.displayParts.length ||
        skills?.length ||
        composer.read().attachments.length;
      if (hasRequest) {
        const chat = getDesktopBridge()?.nativeChat;
        if (!chat)
          throw new Error(
            "Chat isn't available in this version of Grida Desktop."
          );
        if (skills?.length && (!chat.skills || !chat.submitInRegime))
          throw new Error(
            "Skill selection is unavailable on this Desktop connection."
          );
        if (skills?.length && composer.read().goal)
          throw new Error(
            "Send skill selections in a new chat turn before starting a goal."
          );
        if ((template || messageContext) && !chat.submitMessage)
          throw new Error(
            "Update Grida Desktop to send this request. Your draft is still here."
          );
        if (composer.read().attachments.length > 1 && !chat.submitAttachments)
          throw new Error(
            "Update Grida Desktop to attach multiple files. Your draft is still here."
          );
      }
      return {
        text,
        prompt: ApplicationPreset.prompt(preset, text),
        profileId,
        target: destination,
        references: [],
        messageContext,
        ...(skills?.length && { skills }),
        ...(template && {
          template: {
            name: template.name,
            copy: async (workspaceId: string) => ({
              title: template.title,
              slides: template.pages.length,
              path: await WorkspaceCanvasCreation.copy(workspaceId, template),
            }),
          },
        }),
      };
    },
    [
      pickedTemplate,
      pickedRefs,
      selectedWorkflows,
      showWorkflows,
      showImages,
      destination,
      profileId,
      composer,
      preset,
    ]
  );
  const submissionHost: HomeComposer.Host = {
    defaultWorkspace: () =>
      defaultWorkspaceRead.current ?? workspacesNs.getDefault(),
    preferGrida: home.bridge?.preferGrida,
    stash: welcome_message.stash,
    open: (workspace) => router.push(WorkspaceOpening.href(workspace)),
  };
  const reportSubmitError = (error: unknown) =>
    toast.error(
      error instanceof Error ? error.message : "Couldn't start a session."
    );

  const capture = (
    text: string,
    document: unknown,
    skills?: HomeComposer.Input["skills"]
  ) => {
    try {
      return composer.capture(
        submission(text, skills),
        document,
        submissionHost,
        {
          ...composerDraft,
          read: () =>
            editorRef.current?.draftKey === composerDraft.key
              ? editorRef.current.readDocument()
              : undefined,
        }
      );
    } catch (error) {
      reportSubmitError(error);
      return false;
    }
  };

  const restoreOutgoing = async () => {
    const draftKey = editorRef.current?.draftKey;
    if (
      !draftKey ||
      !(await composer.restoreCaptured((document) => {
        const editor = editorRef.current;
        if (editor?.draftKey !== draftKey) return false;
        return document == null
          ? editor.readDocument() == null
          : editor.restoreDocument(document);
      }))
    )
      toast.error(
        "Keep or clear your current text before restoring the earlier draft."
      );
  };

  const discardOutgoing = () => {
    composer.discardCaptured();
    setPickedTemplate(null);
    setPickedRefs([]);
    setWorkflowSelection([]);
  };

  // A Library card's Add action toggles it in the composer's tray (multi-select)
  // instead of starting a board on its own — the user gathers several, then
  // starts one board from all of them via the composer / the tray's Start button.
  const togglePick = useCallback((pin: chat_vocabulary.DesignReference) => {
    setPickedRefs((cur) =>
      cur.some((p) => p.id === pin.id)
        ? cur.filter((p) => p.id !== pin.id)
        : [...cur, pin]
    );
  }, []);

  const toggleWorkflowReference = useCallback((showcase: WorkflowShowcase) => {
    setWorkflowSelection((current) =>
      current.some((pick) => pick.slug === showcase.slug)
        ? current.filter((pick) => pick.slug !== showcase.slug)
        : [...current, showcase]
    );
  }, []);

  // Picking a slides template SELECTS it into the composer (single-select), like
  // attaching a reference — it does NOT start a session on its own. Clicking the
  // already-picked one clears it. The start (composer send / Enter) copies the
  // deck into the workspace and names the copy in the first message; see
  // `start`.
  const togglePickTemplate = useCallback((template: SlidesTemplate) => {
    setPickedTemplate((cur) => (cur?.name === template.name ? null : template));
  }, []);

  const onOpen = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge) {
      toast.error("Desktop bridge not available.");
      return;
    }
    try {
      setBusy(true);
      const ws = await workspacesNs.chooseFolder();
      if (!ws) return;
      selectWorkspace(ws);
      await refreshWorkspaces();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't open folder.");
    } finally {
      setBusy(false);
    }
  }, [refreshWorkspaces, selectWorkspace]);

  const transferAttachment = useCallback(
    (event: Pick<ComposerTransfer.Event, "resources">) => {
      if (!busy)
        composer.transfer(event, supportsAttachmentBatches ? undefined : 1);
    },
    [busy, composer, supportsAttachmentBatches]
  );
  useLayoutEffect(() => {
    dropHandler.current = local ? explainLocalFiles : transferAttachment;
    return () => {
      dropHandler.current = null;
    };
  }, [dropHandler, local, transferAttachment]);

  return (
    <div
      data-testid="desktop-welcome"
      inert={hidden}
      // The desktop shell locks <body> to h-svh/overflow-hidden, so the home
      // owns its layout: one scroll pane with the composer hero on top and the
      // reference gallery below. Once the hero scrolls out of view the composer
      // detaches into a floating bottom bar (see `docked`) so you can keep
      // writing while browsing.
      className={cn(
        "min-h-0 min-w-0 flex-1 flex-col",
        hidden ? "hidden" : "flex"
      )}
    >
      <AgentPermissionConfirmation
        review={hidden ? null : staged.permissionReview}
        onAnswer={composer.answerPermissionReview}
      />
      <div className="flex min-h-0 flex-1">
        {/* One page-scroll container — composer hero then gallery scroll
            together (no nested scroll); the gallery virtualizes against this. */}
        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
          style={
            showWorkflows && docked
              ? {
                  scrollPaddingBottom:
                    "calc(var(--welcome-composer-height, 7rem) + 1rem)",
                }
              : undefined
          }
        >
          <div
            className="mx-auto flex w-full max-w-5xl flex-col gap-16 px-6 pt-11 pb-10"
            // Reserve room before docking so the end of the scroll range
            // already clears the composer on the scroll that docks it.
            style={
              showWorkflows
                ? {
                    paddingBottom:
                      "calc(var(--welcome-composer-height, 7rem) + 2.5rem)",
                  }
                : undefined
            }
          >
            {/* Composer hero — a generous top offset drops the input to roughly
              mid-screen, but the space below stays tight so the gallery sits
              close beneath it (not an even top/bottom split) and peeks in to
              invite the scroll that docks the composer. */}
            <div className="flex flex-col pt-[30vh]">
              {/* Composer slot — narrow and centered; the gallery below spans the
              wider container. This slot stays in flow and is what the dock
              observer watches; once the composer floats it reserves `heroHeight`
              so detaching doesn't jump the gallery up. */}
              <div
                ref={composerSlotRef}
                className="relative mx-auto w-full max-w-2xl"
                style={docked ? { height: heroHeight } : undefined}
              >
                <WelcomeHeading question={presetSpec.composerQuestion}>
                  <span className="contents" inert={busy}>
                    <WorkspacePicker
                      inline
                      value={target ?? null}
                      onChange={selectWorkspace}
                      workspaces={workspaces}
                      onOpenFolder={onOpen}
                    />
                  </span>
                </WelcomeHeading>
                {/* The composer itself. In the hero it's a plain in-flow block; once
                docked it becomes a floating card fixed to the bottom, sliding up
                on entry. It's the SAME element in both states, so the Tiptap
                draft, focus, and caret carry across the transition. */}
                <div
                  ref={composerRef}
                  className={cn(
                    "flex flex-col gap-2",
                    // Docked: the composer floats as a bare bottom bar — no card
                    // wrapper (no extra border/background/padding). It's just the
                    // input itself, lifted with a shadow (applied to the input
                    // below), so it reads as floating over the gallery rather than
                    // boxed in a panel. The references tray rides in the same stack.
                    docked &&
                      "fixed inset-x-4 bottom-4 z-30 mx-auto max-w-2xl duration-200 animate-in fade-in slide-in-from-bottom-4"
                  )}
                >
                  {/* Picked-template chip — the slides-mode counterpart of the
                  references tray: a single attachment-style chip for the deck the
                  user chose to start from (single-select). Neutral styling (no
                  accent) — it reads as an attachment, and starting is the
                  composer's own send. Its X removes; the gallery card also
                  toggles it. */}
                  {!staged.outgoing && pickedTemplate && (
                    <div className="flex items-center gap-2 rounded-lg border bg-background p-1.5 shadow-sm">
                      <div className="size-10 shrink-0 overflow-hidden rounded border bg-muted">
                        {/* eslint-disable-next-line @next/next/no-img-element -- blob object URL; next/image can't optimize it */}
                        <img
                          src={
                            pickedTemplate.pages[
                              pickedTemplate.openingPageIndex
                            ]?.url
                          }
                          alt=""
                          className="size-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium">
                          {pickedTemplate.title}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Template · {pickedTemplate.pages.length} slides
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPickedTemplate(null)}
                        aria-label={`Remove ${pickedTemplate.title} template`}
                        className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    </div>
                  )}
                  {/* Picked-references tray — a bare, compact row of thumbnails:
                  no panel, no label, no Clear/Start. Membership IS the state, so
                  each pin just removes on its hover-X, and starting is the
                  composer's own send. When docked the row floats above the input
                  in the same stack — same design language, lifted by shadow, not
                  boxed in a container. */}
                  {!staged.outgoing && showImages && pickedRefs.length > 0 && (
                    <div className="flex gap-2 overflow-x-auto pb-0.5">
                      {pickedRefs.map((p) => (
                        <div
                          key={p.id}
                          className="group relative size-14 shrink-0 overflow-hidden rounded-lg border bg-background shadow-sm"
                        >
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => libraryRef.current?.navigate(p)}
                            aria-label={`Show ${p.title}`}
                            className="block size-full cursor-pointer disabled:cursor-default"
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={p.url}
                              alt=""
                              draggable={false}
                              className="size-full select-none object-cover"
                            />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => togglePick(p)}
                            aria-label={`Remove ${p.title}`}
                            className="absolute right-0.5 top-0.5 flex size-4 items-center justify-center rounded-full bg-background/80 text-foreground opacity-0 shadow transition group-hover:opacity-100 disabled:opacity-50"
                          >
                            <XIcon className="size-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {!staged.outgoing &&
                    selectedWorkflows &&
                    selectedWorkflows.length > 0 && (
                      <WorkflowReferenceTray
                        picks={selectedWorkflows}
                        disabled={busy}
                        onToggle={toggleWorkflowReference}
                      />
                    )}
                  <ComposerAgent
                    value={
                      home.bridge && preset === ApplicationPreset.DEFAULT
                        ? {
                            agent,
                            agents: [
                              { agent: "grida", available: true },
                              ...home.agents,
                            ],
                            disabled: busy,
                            choose: home.choose,
                            refresh: home.refresh,
                            focusComposer: () =>
                              (
                                localEditor.current ?? editorRef.current
                              )?.focus(),
                          }
                        : null
                    }
                  >
                    {agent !== "grida" && home.bridge ? (
                      <HomeLocalComposer
                        key={JSON.stringify([agent, destination?.id])}
                        bridge={home.bridge}
                        agent={agent}
                        agents={home.agents}
                        destination={destination}
                        drafts={composer.drafts}
                        editing={localEditor}
                        searchMentions={searchMentions}
                        busy={busy}
                        submitting={localSubmitting}
                        setSubmitting={setLocalSubmitting}
                        onOpen={submissionHost.open}
                        reportError={reportSubmitError}
                      />
                    ) : (
                      <AgentComposer
                        noticePlacement={
                          home.bridge && preset === ApplicationPreset.DEFAULT
                            ? "below"
                            : "above"
                        }
                        access={{
                          mode: staged.permissionMode,
                          available: !!accessHost,
                          automaticReview:
                            staged.automaticReviewAvailable &&
                            (!!defaultsToAutomaticReview ||
                              !!accessHost?.prepareAutomatic),
                          staged: true,
                          busy,
                          onOpen: composer.refreshAutomaticReview,
                          onChange: (mode) => {
                            composer.selectPermissionMode(
                              mode,
                              {
                                workspace: destination,
                                defaultWorkspace: workspacesNs.getDefault,
                              },
                              accessHost
                            );
                          },
                        }}
                        draft={draftReady ? composerDraft : undefined}
                        history={{
                          previous: () => [],
                          retainSent: true,
                          attachments: composer.historyAttachments,
                          disabled:
                            busy ||
                            !!staged.outgoing ||
                            !!pickedTemplate ||
                            !!selectedWorkflows?.length ||
                            !!(showImages && pickedRefs.length),
                        }}
                        draftRef={(editor) => {
                          editorRef.current =
                            editor?.readDocument && editor.restoreDocument
                              ? {
                                  draftKey: composerDraft.key,
                                  focus: editor.focus,
                                  readDocument: editor.readDocument,
                                  restoreDocument: editor.restoreDocument,
                                }
                              : null;
                        }}
                        submissionScope={composerDraft.key}
                        catalog={catalog}
                        onSkillMenuOpen={skillMenu.refresh}
                        className={docked ? "shadow-xl" : undefined}
                        onCapture={capture}
                        onSubmit={(text, _document, skills) =>
                          composer.submit(
                            submission(text, skills),
                            submissionHost
                          )
                        }
                        onSubmitError={reportSubmitError}
                        awaitSubmission
                        submitting={staged.busy}
                        canSubmit={!busy && !subscriptionRecovery}
                        readOnly={!draftReady}
                        isStreaming={false}
                        onStop={NOOP}
                        allowEmptySubmit
                        emptySubmitLabel={
                          selectedWorkflows?.length ||
                          (showImages && pickedRefs.length > 0)
                            ? "Send"
                            : pickedTemplate || staged.attachments.length
                              ? "Start"
                              : "Open workspace"
                        }
                        autofocus
                        onAttachmentTransfer={transferAttachment}
                        attachments={staged.attachments.map(
                          ({ id, card, input }) => (
                            <NativeAttachmentCard
                              key={id}
                              name={
                                input
                                  ? card.name
                                  : `${card.name} (attach again)`
                              }
                              size={card.size}
                              png={card.mimeType === "image/png"}
                              mimeType={card.mimeType}
                              preview={
                                input?.kind === "image" ? input.file : null
                              }
                              onRemove={() => composer.removeAttachment(id)}
                            />
                          )
                        )}
                        actions={{
                          files: {
                            disabled: busy || staged.goal,
                            onSelect: () => filePicker.current?.click(),
                          },
                          image: {
                            disabled: busy || staged.goal,
                            onSelect: () => imagePicker.current?.click(),
                          },
                          library: showImages
                            ? {
                                disabled: busy || staged.goal,
                                onSelect: () => {
                                  galleryRef.current?.scrollIntoView({
                                    behavior: "smooth",
                                    block: "start",
                                  });
                                  galleryRef.current?.focus({
                                    preventScroll: true,
                                  });
                                },
                              }
                            : undefined,
                          plan: {
                            offered: !!bridge?.nativeChat?.submitInRegime,
                            active: staged.plan,
                            disabled: busy,
                            onChange: composer.selectPlan,
                          },
                          goal: {
                            offered: !!bridge?.nativeChat?.startGoal,
                            active: staged.goal,
                            disabled: busy || !!staged.attachments.length,
                            removeDisabled: busy,
                            onChange: composer.selectGoal,
                          },
                        }}
                        commands={[
                          ...(bridge?.nativeChat?.submitInRegime
                            ? [
                                {
                                  id: "plan" as const,
                                  run: () => composer.selectPlan(true),
                                },
                              ]
                            : []),
                          ...(bridge?.nativeChat?.startGoal
                            ? [
                                {
                                  id: "goal" as const,
                                  run: () => composer.selectGoal(true),
                                },
                              ]
                            : []),
                        ]}
                        intents={
                          preset !== ApplicationPreset.DEFAULT
                            ? [
                                {
                                  id: preset,
                                  label: presetSpec.label,
                                  tooltip: presetSpec.composerTooltip,
                                  icon: <PresetIcon />,
                                  disabled: busy,
                                  onRemove: () =>
                                    onPresetChange(ApplicationPreset.DEFAULT),
                                },
                              ]
                            : []
                        }
                        model={{
                          subscription: {
                            notice: subscriptionRecovery,
                            progress: subscriptionProgress,
                            reconnected: subscriptionReconnected,
                          },
                          loading: awaitingProfiles,
                          initialError: awaitingProfiles
                            ? profileReadError
                            : null,
                          profiles: {
                            active: profileId,
                            subscriptionIssue: profiles?.subscriptionIssue,
                            openAiIssue: profiles?.openAiIssue,
                            gatewayApiKeyIssue: profiles?.gatewayApiKeyIssue,
                            choices: profiles?.choices ?? [],
                            saved: profiles?.saved ?? [],
                          },
                          busy,
                          onSelect: (selection) =>
                            modelSelection.choose(selection),
                          onRefresh: readProfiles,
                          refreshError: profileReadError,
                          effort: staged.effort,
                          speed:
                            !staged.goal && welcomeTurnCapabilities
                              ? {
                                  value: staged.speed ?? "standard",
                                  capabilities: staged.turnCapabilities,
                                  onChange: composer.selectSpeed,
                                  refresh: refreshOptions,
                                }
                              : undefined,
                          onEffort: composer.selectEffort,
                          goal: staged.goal,
                        }}
                      />
                    )}
                  </ComposerAgent>
                  <input
                    ref={filePicker}
                    type="file"
                    multiple={supportsAttachmentBatches}
                    className="hidden"
                    aria-label="Attach file"
                    onChange={(event) => {
                      const files = Array.from(event.currentTarget.files ?? []);
                      transferAttachment({
                        resources: files.map((file) => ({
                          kind: "file",
                          file,
                        })),
                      });
                      event.currentTarget.value = "";
                    }}
                  />
                  <input
                    ref={imagePicker}
                    type="file"
                    multiple={supportsAttachmentBatches}
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    aria-label="Attach image"
                    onChange={(event) => {
                      const files = Array.from(event.currentTarget.files ?? []);
                      transferAttachment({
                        resources: files.map((file) => ({
                          kind: "file",
                          file,
                        })),
                      });
                      event.currentTarget.value = "";
                    }}
                  />
                  <div role="status" className="sr-only">
                    {staged.outgoing?.status === "opening"
                      ? "Opening workspace"
                      : ""}
                  </div>
                  {staged.outgoing?.status === "failed" && (
                    <div className="flex flex-wrap items-center gap-2 px-1">
                      <p
                        role="status"
                        className="grow text-xs text-destructive"
                      >
                        {staged.outgoing.error}
                      </p>
                      {staged.outgoing.retryable && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => composer.retryCaptured(submissionHost)}
                        >
                          Retry
                        </Button>
                      )}
                      {!staged.outgoing.handedOff && (
                        <>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={restoreOutgoing}
                          >
                            Restore draft
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={discardOutgoing}
                          >
                            Discard
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                  {!local && staged.notice && (
                    <p
                      role="status"
                      className="px-1 text-xs text-muted-foreground"
                    >
                      {staged.notice}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {showGallery && (
              <div ref={galleryMotionRef}>
                {showWorkflows ? (
                  <WorkflowGallery
                    picks={workflowPicks}
                    disabled={busy}
                    onToggle={toggleWorkflowReference}
                  />
                ) : (
                  <div ref={galleryRef} tabIndex={-1}>
                    <h2 className="mb-3 text-sm font-medium text-muted-foreground">
                      Start from an idea
                    </h2>
                    {showSlides ? (
                      <SlidesTemplateGallery
                        onPickTemplate={togglePickTemplate}
                        selectedName={pickedTemplate?.name ?? null}
                        disabled={busy}
                      />
                    ) : (
                      <LibraryExplorerView
                        ref={libraryRef}
                        initialSource={WELCOME_LIBRARY_SOURCE}
                        loadPage={resolveLibraryExplorerPage}
                        onToggle={togglePick}
                        selectedIds={selectedRefIds}
                        disabled={busy}
                        scrollContainerRef={scrollRef}
                      />
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <RecentProjectsCommand
        open={commandOpen && !hidden}
        onOpenChange={setCommandOpen}
        onOpenFolder={onOpen}
      />
    </div>
  );
}
