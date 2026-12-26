import type {
  AcpAgent,
  AcpBridge,
  AcpMessage,
  AcpTool,
  AcpView,
} from "@/lib/agent-chat/acp-contract";
import { AcpFollowUps } from "@/lib/agent-chat/acp-follow-ups";
import type { ToolReport } from "@/lib/agent-chat/tool-report";
import { TranscriptActivity as Activity } from "@/lib/agent-chat/transcript-activity";

type Event = Exclude<Activity.Item, { kind: "tool" }> | AcpTool;
type Scene = {
  id: string;
  name: string;
  agent: AcpAgent;
  prompt: string;
  events: Event[];
  reply?: string;
  state?: AcpView["status"] | "stopped";
  input?: "approval" | "question" | "dictation" | "queue";
  selection?: string;
  note: string;
};
function tool(
  id: string,
  title: string,
  report: ToolReport,
  status: AcpTool["status"] = "completed"
): AcpTool {
  return { id, title, status, report };
}
function child(
  id: string,
  name: string,
  assignment: string,
  text: string,
  status: "completed" | "running" | "failed"
): Event {
  const key = "00000000-0000-4000-8000-" + id.padStart(12, "0");
  return {
    id: key,
    kind: "child",
    child: {
      id: key,
      name,
      assignment,
      status,
      text,
      tools: [
        {
          id: key.slice(0, -2) + "99",
          title: "Read file",
          textOffset: 0,
          status,
        },
      ],
    },
  };
}
const question: NonNullable<AcpView["questions"]>[number] = {
  id: "pick",
  questions: [
    {
      header: "Scene",
      question: "Which scene should I edit?",
      options: [
        { label: "Dawn", description: "The opening shot" },
        { label: "Dusk", description: "The final shot" },
      ],
    },
  ],
};
const approval: AcpView["permissions"][number] = {
  id: "review",
  title: "Replace the opening frame in the timeline?",
  options: [
    { id: "no", label: "Decline", kind: "reject_once" },
    { id: "yes", label: "Allow once", kind: "allow_once" },
  ],
};
export const scenes: Scene[] = [
  {
    id: "web",
    name: "Web search",
    agent: "claude",
    prompt: "Find the Grida project and docs.",
    events: [
      tool("search", "Web search", {
        kind: "web",
        action: "search",
        query: "Grida open source design editor",
        hits: [
          { title: "Grida", url: "https://grida.co/" },
          { title: "Source code", url: "https://github.com/gridaco/grida" },
          { title: "Documentation", url: "https://grida.co/docs" },
        ],
      }),
      tool("open", "Open page", {
        kind: "web",
        action: "open",
        url: "https://grida.co/docs",
      }),
      tool("find", "Find in page", {
        kind: "web",
        action: "find",
        url: "https://grida.co/docs",
        query: "Canvas",
      }),
    ],
    reply:
      "Here are the [project](https://github.com/gridaco/grida) and [documentation](https://grida.co/docs).",
    note: "Expand a search to see the query and any sources supplied by the agent.",
  },
  {
    id: "agents",
    name: "Subagents",
    agent: "codex",
    prompt: "Check the storyboard and audio in parallel.",
    events: [
      child(
        "1",
        "Storyboard",
        "Check the opening scene.",
        "The first shot is four seconds long.",
        "completed"
      ),
      child(
        "2",
        "Sound",
        "Check the audio cues.",
        "Reading the cue sheet.",
        "running"
      ),
    ],
    state: "running",
    note: "Each child keeps its own assignment, tools and reply. Open one to inspect it.",
  },
  {
    id: "picture",
    name: "Image generation",
    agent: "codex",
    prompt: "Make a bold print for the opening scene.",
    events: [
      {
        id: "art",
        kind: "image",
        status: "ready",
        source: "generated",
        digest: "0".repeat(64),
        mime: "image/jpeg",
        path: "frames/opening.jpg",
      },
    ],
    reply: "Here’s the opening frame.",
    note: "Open the thumbnail to inspect the preview. The sample image loads locally.",
  },
  {
    id: "plan",
    name: "Plan and progress",
    agent: "codex",
    prompt: "Prepare the opening sequence.",
    state: "running",
    events: [
      {
        id: "tasks",
        kind: "plan",
        tasks: [
          { text: "Read the storyboard", status: "completed" },
          { text: "Match the first cut to the beat", status: "in_progress" },
          { text: "Export the preview", status: "pending" },
        ],
      },
      { id: "thought", kind: "thinking" },
    ],
    note: "A new checklist replaces its previous state. Private reasoning is omitted.",
  },
  {
    id: "terminal",
    name: "Terminal",
    agent: "claude",
    prompt: "Check the frame count.",
    events: [
      tool("cmd", "Run command", {
        kind: "command",
        command: "wc -l frames.txt",
        output: "     96 frames.txt",
        exitCode: 0,
      }),
      tool(
        "render",
        "Run command",
        {
          kind: "command",
          command: "python render.py",
          output: "Missing frame 72",
          exitCode: 1,
        },
        "failed"
      ),
    ],
    reply: "The list has 96 entries. Frame 72 is missing.",
    note: "Compare a successful command with a failed render. Open a row to see available output.",
  },
  {
    id: "diff",
    name: "File changes",
    agent: "claude",
    prompt: "Hold the title for two seconds longer.",
    events: [
      tool("edit", "Edit file", {
        kind: "edit",
        files: [
          {
            path: "scenes/title.py",
            before: "duration = 2\nfade = 0.4\n",
            after: "duration = 4\nfade = 0.4\n",
          },
        ],
      }),
    ],
    reply: "The title now stays on screen for four seconds.",
    note: "The diff shows only changes supplied directly by the tool.",
  },
  {
    id: "editor",
    name: "Editor tools",
    agent: "codex",
    selection: "Opening · Frame 24",
    prompt: "Open the current scene and inspect its caption.",
    events: [
      tool("skills", "Read skill", { kind: "skill", name: "video" }),
      tool("workbench", "mcp.grida.workbench_list_tabs", {
        kind: "mcp",
        name: "workbench_list_tabs",
        server: "grida",
      }),
      tool("inspect", "mcp.grida.svg_inspect_selection", {
        kind: "mcp",
        name: "svg_inspect_selection",
        server: "grida",
        progress: "Inspected the title layer",
      }),
    ],
    reply: "The selected title reads **First light**.",
    note: "Editor context stays with the request. Grida extension calls keep their tool identity.",
  },
  {
    id: "files",
    name: "Workspace files",
    agent: "claude",
    prompt: "Find the intro notes.",
    events: [
      tool("list", "List files", {
        kind: "file",
        action: "list",
        path: "scenes",
      }),
      tool("search", "Grep", {
        kind: "file",
        action: "search",
        query: "intro",
        path: "scenes",
      }),
      tool("read", "Read file", {
        kind: "file",
        action: "read",
        path: "scenes/intro.md",
      }),
    ],
    reply: "I found the opening notes in [intro.md](./scenes/intro.md).",
    note: "Inspect listing, search and file reading as one block in a completed turn.",
  },
  {
    id: "lifecycle",
    name: "Context and usage",
    agent: "claude",
    prompt: "Continue with the next scene.",
    events: [
      { id: "compact", kind: "compaction", status: "completed" },
      {
        id: "info",
        kind: "notice",
        title: "Context refreshed",
        detail: "Earlier messages were summarized.",
        warning: false,
      },
      { id: "q", kind: "interaction", label: "Question", outcome: "Answered" },
      { id: "a", kind: "interaction", label: "Approval", outcome: "Allowed" },
    ],
    reply: "The second scene is ready.",
    note: "Turn token counts are separate from context capacity and account limits.",
  },
  {
    id: "queue",
    name: "Queue and Steer",
    agent: "codex",
    prompt: "Polish the opening scene.",
    events: [{ kind: "thinking", id: "thinking" }],
    reply: "I’ll adjust the timing of the title.",
    state: "running",
    input: "queue",
    note: "Send another message to queue it. Use Steer to move one into the current turn, or Stop to pause the queue.",
  },
  {
    id: "dictation",
    name: "Voice dictation",
    agent: "claude",
    prompt: "Help me revise the gallery handout.",
    events: [],
    reply: "What would you like to change?",
    input: "dictation",
    note: "Click the microphone, then stop to add the sample transcript to your draft. Edit it or send it in this preview.",
  },
  {
    id: "question",
    name: "Question",
    agent: "claude",
    prompt: "Trim one of the scenes by three seconds.",
    events: [],
    input: "question",
    state: "running",
    note: "Choose a scene and submit. Reset restores the pending question.",
  },
  {
    id: "approval",
    name: "Permission",
    agent: "codex",
    prompt: "Replace the first shot.",
    events: [
      tool(
        "review",
        "Safety review",
        {
          kind: "review",
          status: "pending",
          risk: "medium",
          reason: "Changes the opening frame",
        },
        "in_progress"
      ),
    ],
    input: "approval",
    state: "running",
    note: "Allow or decline once. The fixture records the choice without touching a file.",
  },
  {
    id: "interrupted",
    name: "Lost connection",
    agent: "codex",
    prompt: "Render the final cut.",
    state: "uncertain",
    events: [
      tool("wait", "Wait", { kind: "wait", durationMs: 9000 }),
      child(
        "3",
        "Render",
        "Render the final sequence.",
        "The preview is queued.",
        "running"
      ),
      { id: "pic", kind: "image", source: "generated", status: "unavailable" },
      {
        id: "notice",
        kind: "notice",
        warning: true,
        title: "Connection lost",
        detail: "The agent did not confirm the render.",
      },
    ],
    note: "Unfinished work stays unconfirmed. No tool is retried automatically.",
  },
  {
    id: "stop",
    name: "Stopped turn",
    agent: "claude",
    prompt: "Check the render queue.",
    state: "stopped",
    events: [
      tool(
        "task",
        "Task",
        { kind: "other", name: "queue_status" },
        "in_progress"
      ),
      { id: "c", kind: "compaction", status: "cancelled" },
    ],
    note: "Inspect partial output after Stop. An unknown tool keeps its name.",
  },
  {
    id: "preview",
    name: "Missing preview",
    agent: "codex",
    prompt: "Create a cover image.",
    events: [
      {
        kind: "image",
        source: "generated",
        status: "unavailable",
        path: "covers/intro.png",
        id: "missing",
      },
    ],
    reply: "I saved the cover in the project.",
    note: "A returned path alone does not give the UI permission to read a file.",
  },
  {
    id: "collaboration",
    name: "Agent coordination",
    agent: "codex",
    prompt: "Ask two agents to check timing and wait for their replies.",
    state: "running",
    events: [
      tool("start", "Start", { kind: "agents", action: "start", count: 2 }),
      tool("send", "Message", { kind: "agents", action: "send", count: 2 }),
      tool(
        "wait",
        "Wait",
        { kind: "agents", action: "wait", count: 2 },
        "in_progress"
      ),
    ],
    note: "Coordination calls are distinct from the work reported by each child.",
  },
  {
    id: "discovery",
    name: "Tool discovery",
    agent: "claude",
    prompt: "Find the right tool to read the storyboard.",
    events: [
      tool("find-tools", "Tool search", { kind: "tools", query: "storyboard" }),
      tool("read-tool", "MCP", {
        kind: "mcp",
        server: "studio",
        name: "read_storyboard",
        progress: "Loaded four shots",
      }),
    ],
    reply: "I found four shots.",
    note: "A tool lookup and a call to an external extension stay distinct.",
  },
  {
    id: "proposal",
    name: "Proposed plan",
    agent: "codex",
    prompt: "Suggest the next cut.",
    events: [
      {
        id: "proposal",
        kind: "plan",
        proposal:
          "Hold the wide shot for two seconds.\nCut on the first beat, then fade out.",
        tasks: [],
      },
    ],
    note: "A proposed plan can be the entire answer.",
  },
];
export async function sampleImage() {
  const response = await fetch("/images/abstract-placeholder.jpg");
  if (!response.ok) throw Error("No sample");
  return new Uint8Array(await response.arrayBuffer());
}

export function scenario(scene: Scene): AcpBridge {
  const { agent, prompt, events, reply, input } = scene;
  const at = new Date(2026, 0, 16, 10, 24).valueOf();
  const answer: AcpMessage = {
    id: "response",
    role: "assistant",
    createdAtMs: at,
    text: "",
    tools: [],
  };
  for (const event of events) {
    if ("title" in event && "status" in event) {
      answer.tools.push(event);
      Activity.apply(answer, { kind: "tool", id: event.id });
    } else Activity.apply(answer, event);
  }
  answer.text = reply ?? "";
  if (scene.state !== "running" && scene.state !== "uncertain") {
    answer.completedAtMs = at + 18000;
    answer.stopped = scene.state === "stopped";
    if (!answer.stopped)
      answer.usage = { total: 3548, input: 3100, output: 448, cached: 2060 };
  }
  let view: AcpView = {
    workspace: "Studio",
    agent,
    chatId: scene.id,
    ...(input === "queue" && {
      turnId: "u",
      canSteer: true,
      queue: AcpFollowUps.append(
        AcpFollowUps.append(undefined, "Keep the original typeface."),
        "Export a preview."
      ),
    }),
    agents: [{ agent, available: true }],
    chats: [{ agent, title: scene.name, id: scene.id }],
    messages: [
      {
        role: "user",
        id: "u",
        text: prompt,
        tools: [],
        createdAtMs: at,
        selectionLabel: scene.selection,
      },
      answer,
    ],
    ...(scene.id === "lifecycle" && {
      suggestions: ["Review the last edit", "Show the next scene"],
    }),
    status: scene.state === "stopped" ? "idle" : (scene.state ?? "idle"),
    draft: "",
    questions: input === "question" ? [question] : [],
    permissions: input === "approval" ? [approval] : [],
    usage: { used: 13500, size: 128000 },
    quota: {
      pools: [
        {
          poolId: "sample",
          label: "Session",
          meters: [
            {
              meterId: "session",
              usedPercent: 25,
              window: "5h",
              resetsAt: Date.now() + 7200000,
            },
            {
              meterId: "credits",
              label: "Credits",
              remaining: 12,
              unit: "credits",
            },
          ],
        },
      ],
    },
    models: {
      selected: "default",
      options: [
        { id: "default", name: agent === "codex" ? "6.3 Astra" : "Sonnet 5.6" },
      ],
    },
  };
  const listeners = new Set<(v: AcpView) => void>();
  function publish(patch: Partial<AcpView>) {
    view = { ...view, ...patch };
    for (const listener of listeners) listener(view);
  }
  return {
    read: async () => view,
    pickFiles: async () => ["scenes/intro.md"],
    readImage: sampleImage,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async dispatch(action) {
      switch (action.type) {
        case "enqueue":
          publish({
            queue: AcpFollowUps.append(view.queue, action.text),
            draft: "",
          });
          break;
        case "queue": {
          if (!view.queue || view.queue.revision !== action.revision) break;
          const queue = AcpFollowUps.change(view.queue, action.change);
          const row = queue?.items.find((item) => item.id === queue.steeringId);
          if (row && queue) {
            const reply = structuredClone(view.messages.at(-1)!);
            Activity.apply(reply, {
              kind: "steering",
              ...row,
              createdAtMs: Date.now(),
            });
            publish({
              queue: AcpFollowUps.take(queue, row.id),
              messages: [...view.messages.slice(0, -1), reply],
            });
          } else if (
            queue &&
            !queue.held &&
            view.status === "idle" &&
            AcpFollowUps.next(queue)
          ) {
            const next = AcpFollowUps.next(queue)!;
            publish({
              queue: AcpFollowUps.take(queue, next.id),
              status: "running",
              turnId: next.id,
              canSteer: true,
              messages: [
                ...view.messages,
                { role: "user", ...next, tools: [] },
                {
                  role: "assistant",
                  id: crypto.randomUUID(),
                  text: "I’ll check that now.",
                  tools: [],
                },
              ],
            });
          } else publish({ queue });
          break;
        }
        case "draft":
          publish({ draft: action.text });
          break;
        case "answerQuestion":
        case "answer":
        case "stop": {
          const ended = {
            ...structuredClone(view.messages.at(-1)!),
            completedAtMs: at + 28000,
          };
          if (action.type === "stop") ended.stopped = true;
          else {
            const survey = action.type === "answerQuestion";
            const outcome = survey
              ? action.answers.flat().length
                ? "Answered"
                : "Dismissed"
              : action.option === "yes"
                ? "Allowed"
                : "Declined";
            ended.tools = ended.tools.map((t) => ({
              ...t,
              status: "completed",
            }));
            Activity.apply(ended, {
              kind: "interaction",
              id: "decision",
              label: survey ? "Question" : "Approval",
              outcome,
            });
            ended.text = survey
              ? action.answers.flat().join(", ") || "Skipped."
              : outcome + ".";
          }
          publish({
            messages: [...view.messages.slice(0, -1), ended],
            turnId: undefined,
            canSteer: false,
            queue: view.queue && { ...view.queue, held: true },
            permissions: [],
            questions: [],
            status: "idle",
          });
          break;
        }
        case "new":
          publish({
            messages: [],
            queue: undefined,
            turnId: undefined,
            canSteer: false,
            status: "idle",
            draft: "",
            permissions: [],
            questions: [],
          });
          break;
        case "send":
          publish({
            messages: [
              ...view.messages,
              {
                id: crypto.randomUUID(),
                role: "user",
                text: action.text,
                tools: [],
              },
              {
                id: crypto.randomUUID(),
                role: "assistant",
                text: "This preview uses sample data. No message was sent.",
                tools: [],
              },
            ],
            draft: "",
          });
          break;
      }
    },
  };
}
