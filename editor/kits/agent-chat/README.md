# `@/kits/agent-chat`

Render-only chat transcript renderer for Grida's agent surfaces. Given a single
`UIMessage`-shaped turn (settled or mid-stream) it renders one turn — user
bubble or assistant response — including text (Markdown via Streamdown) and
tool calls. The native Desktop chat maps its messages and tool activity onto
these parts through `native_message_parts` and `native_tool_parts`.
The Desktop transcript can supply a `responseFooter` for turn results such as
a local web preview or a card for a saved chat the turn created.

```tsx
import { ChatMessageView } from "@/kits/agent-chat";

messages.map((m, i) => (
  <ChatMessageView
    key={m.id}
    message={m}
    isStreaming={isStreaming && i === messages.length - 1}
  />
));
```

## What it renders

- **Editor selection** → the live composer supplies the selected layer’s label,
  such as its shape type or a short text preview. A sent message with captured
  selection context shows a passive marker.
- **User text** → renders the composer’s formatting, such as bold, lists,
  links, quotes, and code. Unsupported Markdown such as headings and tables
  appears as source text. Answers to question prompts use the same treatment.
  Set `revealText` to show a match inside a clipped message. Clearing it
  restores the reader’s previous **Show more** or **Show less** choice.
- **Assistant text** → `MessageResponse` (Streamdown Markdown). Web links share the
  composer's blue style and destination icons. Grida, GitHub, Figma, Linear,
  Slack, and Notion have their own marks. Google Docs, Sheets, and Drive share
  the Drive mark. Other web links use a globe.
  When the containing surface supplies a page preview service, hovering a web
  or local link opens a card that can show its favicon, image, title,
  description, and product label. The domain and **Open** action are available
  immediately. Inline links use the favicon from the shared page snapshot
  when available. A surface can omit the service to render ordinary links.
  Desktop supplies the workspace media resolver before choosing the chat
  agent. Markdown image embeds display inline. Project images are live
  references, and unavailable embeds keep their alt text. In-workspace file
  URLs require a known project root.
  Markdown image links preserve their labels and load pixels only on
  activation. `reply_media.ImageLinkAction` names the routes covered by the
  exhaustive fixtures in `reply-media.test.tsx` and interaction checks in
  `chat-layout.browser.tsx` and `native-chat-focus.browser.tsx`.
  - `host` sends a project path to `workspace_links.Opener`. The workbench
    chooses the tab. A failed open stays with that host.
  - `project-preview` opens the project image fullscreen when there is no
    file opener, including in Videos.
  - `retained-preview` opens a saved image fullscreen. An exact path
    fingerprint must match an earlier result in this chat. The reader
    receives only its content digest.
  - `unavailable` keeps the label without an action when the host supplies
    neither a valid file action nor a readable image.

  Project audio and video links keep their file action and add a player below
  the paragraph. Explicit media embeds render in place. Desktop provides
  waveform peaks for eligible project tracks and a native context menu
  across each project player. Video controls fade on idle. The same players
  handle project file mentions and verified attachment paths. Remote links,
  shell output and ordinary user text don't cause media loads. Retained tool
  videos use the video kit with their existing preview handle and URL lifetime.
  Desktop also supplies the web sources from its image policy. Images from
  those sources can display inline. Other web images show their alt text and
  an **Open image** link without loading the image in the transcript.
  Wide tables scroll horizontally. The floating **Copy** button copies the table
  as Markdown.

- **Response cards** → the client supplies a footer for a finished answer.
  `ResponseCards` derives the display data from the retained answer. The
  containing surface supplies the opener for cards, Markdown web links, and
  reference links.
  It may also supply the same page preview service. A visible card can show a title,
  description, icon, and product label, and releases a pending lookup when
  it leaves view.
- **User attachments** → a separate row outside the text bubble. Raster images
  show only a natural-aspect, bounded thumbnail that opens fullscreen; their
  filename stays in accessible and download metadata. Project clips and tracks
  can play inline. A video with no verified project path keeps its saved poster.
  Other files and folders keep named cards. A folder carries no access grant or
  invented content size. Missing image previews keep a named fallback.
- **Workflow references** → numbered links to the selected public showcases,
  presented above the user bubble with their thumbnails when available.
- **Image references** → clickable thumbnails for selected public Library
  assets, presented above the user bubble.
- **Library references** → catalog cards shared by the draft, user message, and
  completed Library request. The card links to the catalog item and shows a
  verified thumbnail when supplied, or an icon for its type. A hosted preview
  handle uses the Desktop Library preview bridge when its card comes into view.
- **Progress** → show public updates and tool summaries. Private reasoning
  stays hidden. The compact `Thinking` indicator is temporary and leaves no
  activity row in live or reopened chats.
- **Tool** parts → a compact `Task` row each; a run of consecutive tool calls
  collapses into one summary `Task` (label from `toolDisplay.summarize`). Known
  Grida tools expand to dedicated bodies (files, grep results, todos, commands,
  skills, images, questions); unknown tools fall back to a readable key/value
  summary.
  Running tool labels shimmer, including a collapsed group's summary while any
  call is running. Completed, failed and approval-waiting calls stay static.
  Group icons and summary clauses share a ranking by action frequency, with
  the most recently occurring action winning ties. File totals still count
  distinct files; expanding a group keeps its calls in their original order.
  A shell command with host-supplied actions can show its read, search, or
  listing target. Each command has one row with the shell command in its
  details, even when the host reports several actions.
- **`question` tool** parts → only a passive record in the transcript ("asked you
  …" + the answered summary). The interactive prompt is **session-global**, not a
  transcript card — see below.

Transcript-level indicators (rendered by the surface around the turn list, not
per message): `PendingTurnIndicator` (labelled **Thinking**, immediately before
first output and after 1.5 seconds of later quiet), `CompactionProgress` (while
context compaction runs), and `CompactionNotice` (at the point context was
compacted). Pass a `progress` identity that changes only
when streamed text or tool activity changes. Progress hides the pending indicator
immediately and restarts its quiet delay; polling and history replay must not
reset it. Set `immediate` while the active turn has no output yet. The surface
hides it when paused, finished or waiting for the person,
and keys it by turn identity to reset its elapsed counter.

Only prose enters the user bubble's height measurement, collapse control,
copy action and edit flow. Attachment-only messages do not create an empty
bubble; their time and status note can still be shown.

Sent-message editing is controlled through `ChatMessageView.edit`. It replaces
the user bubble with a multiline editor and Cancel/Send actions in place; the
composer keeps its independent draft. The consumer supplies the text and
callbacks, submission state, optional read-only retry state and any explanation
of resubmission effects. The kit owns no history or transport. Escape cancels
an unlocked edit; Enter sends and Shift+Enter inserts a line break. Pending sends show a spinner and
lock the editor, and a read-only retry can retain its submitted text.

File context entries can supply a bounded inline `poster` and `caption`.
An exact raster `mimeType` distinguishes image thumbnails from video posters.
For retained PNG, JPEG, WebP and GIF originals, entries instead carry an opaque `previewId`; the host supplies
`loadAttachmentPreview(previewId): Promise<Blob>` to `ChatMessageView`. Its
thumbnail read starts when visible, shares one bounded original read with fullscreen,
and releases its object URL on cleanup. A rejected or retired capability keeps
the named fallback. The kit never resolves a filesystem path or discovers a
preview URL. Ordinary image FileUIParts use their explicit raster data, blob or
HTTP(S) source; file and custom schemes are not display capabilities.

Successful `view_image` parts can carry retained `output.images` with opaque
`previewId` values. Supply the separate `loadToolImage(previewId): Promise<Blob>`
to `ChatMessageView` or `ToolCallGroupView`. It reuses the same retained-raster
thumbnail/fullscreen viewer, bounded loading and URL cleanup as attachments;
its host authorizes the exact tool result through a distinct read capability.
The kit never rereads the displayed source path. Missing capability or bytes
show **Preview unavailable**, and failed calls show their failure text without
loading pixels. Legacy inline `{ok, mime, data}` results remain displayable.

Native generations carry a separate retained preview handle and use
`loadGeneratedMedia(previewId): Promise<Blob>`. Images reuse the raster viewer.
Video plays inline with playback controls. The native adapter renders structured
FX image edits in a dedicated image row. A retained result without a preview
handle shows **Preview unavailable**.

## Questions and replies

The surface pins pending questions above the owning chat's composer.
When space is limited, choices scroll within each prompt while the question,
write-in, and actions stay in view. The write-in starts on one line and grows as
the answer wraps. The prompt stack can scroll if several open questions exceed
the pane's available height.
A required question waits for an answer or an explicit skip. An optional
question allows independent work to continue. Close or Skip puts a single
optional question back in the transcript as an **Answer question** action.
Escape puts an optional batch back as **Answer questions**. The person can
reopen the draft until the question is answered or the turn ends.

`QuestionPrompt` owns its in-progress form selections (the same kind of
transient UI state as the collapsibles); the **committed** answer leaves through
`onSubmit` with the React-free `QuestionSurvey`, and the surface delivers it to
the agent. `submitDisabled` gates the submission while the surface refreshes
the review. In a batch, the arrows in the question counter stay available
while the review refreshes. Next preserves an answer or skips a blank question.
Skip and the header’s close button clear the current answer and move forward
when possible. On the last question, Submit, Skip, and double-clicking a
choice all request submission.
The card asks for confirmation if any questions are still unanswered.
Picking a single choice advances to the next question when there is one.
Keys 1–9 activate numbered choices. Enter confirms the selected answer.
Shift+Enter adds a line in a write-in. The kit never touches the transport.
A native reply displays the host-attributed question above the person's
answer in one bubble.
The finished turn's **Worked** disclosure contains the reply. The question
tool row starts collapsed. Expand it to see the read-only
`AnsweredQuestionSummary` when the tool recorded an answer.

## Contract (kit rules)

- **Render-only / consumer-stateless**: you pass `message` + `isStreaming`; the kit
  owns only transient UI state (collapsibles' open/close, a `QuestionPrompt`'s
  in-progress selections). No global stores, no IPC, no route imports; committed
  outcomes leave through callbacks (`onSubmit`).
- **Public API** (`index.ts`):
  - `ChatMessageView`, `ToolCallGroupView`, the shared `ActivityGroupView`
    disclosure and the transcript indicators
    (`PendingTurnIndicator`, `CompactionNotice`).
  - The session-global question prompt: `QuestionPrompt`,
    `AnsweredQuestionSummary`, and the `QuestionAnswerOutput` type.
  - `AgentPromptCard` for floating requests above the composer.
  - `workspace_links`, the Markdown link handling for workspace paths.
  - The `ChatMessage` / `ChatMessageActions` / `ToolCallEntry` types.
    `toolDisplay` (label/summary formatting) is internal.
- Shared message/tool types live in `@/lib/agent-chat/types`; the kit imports
  them type-only. Tool and context-part names come from
  `@/lib/agent-chat/chat-vocabulary`.

## Consumers

The native Desktop chat (`scaffolds/desktop/workbench/native-agent-pane.tsx` and
`native-turn-activity.tsx`).
