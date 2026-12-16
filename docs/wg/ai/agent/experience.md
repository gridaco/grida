---
title: Agent Experience
description: The agent's user experience contract, including agent effort, planning, progress, control, recovery, and a final summary of every turn.
keywords: [agent, user-experience, ultra, planning, progress, recovery, summary]
format: md
sidebar_position: 1
tags: [internal, wg, ai]
---

# Agent Experience

**Behavior specification.** The [feature catalog](../../../agent/features.md)
owns feature identity, minimum promises, delivery status, and supported scope.
This document expands those promises into behavior and acceptance scenarios that
a user can recognize and a reviewer can verify.

A person should be able to give the agent a task, understand what it is doing,
redirect it, and leave with an inspectable result. These expectations apply to
design, programming, research, and writing.

The [master](./master.md) owns the choices that produce this experience. The
[components](./components.md) supply the execution and recovery mechanisms.

## Give it a task

The agent accepts a request together with the material the person chooses to
provide. That material may include text, files, images, links, a selected object,
or the open document. Before sending, the person can see what will accompany the
request and remove an unintended attachment or selection.

If the selected model or environment cannot use an item, the person can see
which material will accompany the request and which requires another route.

An explicitly attached supported image is a request to perceive it: its prepared
pixels accompany the first inference. Ordinary file and folder references are
inspected on demand. An incompatible image keeps the complete request unsent;
accepting only its text would change the person's request. The
[visual perception contract](./vision.md) separates pixels, provenance and preview.

After sending, the conversation shows the accepted request. A later edit becomes
an explicit revision or a new request so the person can understand which version
the agent acted on. A confirmed rejection stays visibly unsent and offers retry.
If the connection fails before acceptance is confirmed, the request shows that
confirmation is pending. Reconnecting or retrying resolves the same submission
without starting duplicate work.

### Keep what the person is writing

Unsent text is the person's work. The product never discards a draft on its
own. It survives changing the model or effort, reconnecting or reopening the
chat, a failed send, an error, switching to another chat and back, and
restarting the application. Each chat keeps its own draft as the person left
it: the text with inline references, Plan or Goal, and an attached file. Only
two things remove part of it: the person removing it, or a send the agent has
accepted. Confirmation clears the matching draft even while the conversation
is still loading. Edits made since sending survive that confirmation.
A send that fails or is still unconfirmed keeps the draft. An
attachment the selected model cannot use stays with the draft, and the
composer says so, until the person removes it or chooses a model that accepts
it.

The agent follows the requested outcome and constraints. It makes reasonable,
reversible decisions where the request leaves room for judgment. It asks a
focused question when the missing answer would materially change the result or
the authority needed to produce it.

## Work with project folders

A Project can group related directories, including several repositories, with
one primary directory. The primary supplies the default location for new work.
The person can see which directories are available and which one an action will
affect. Access can differ between directories.

Changing the primary directory affects later defaults. Work already underway
keeps its selected target. A task that only uses uploaded material can run
without adding a project directory.

## Work on uploaded files

For “add text to this PNG,” the agent can work on a temporary copy, inspect the
result, and return the edited image. It does so without adding intermediate
files to the person's project. Saving the result into a project folder is a
separate selected destination.

The conversation retains the uploaded item's identity. Its model-facing image
and the working file can be different representations of that same input.
The original, working copy, and resulting image remain distinguishable.

The product makes output availability and any expiry clear. Pausing or reconnecting
preserves required working files or restores them from retained input where that
recovery is offered. If content is no longer available, the agent explains what
must be restored before continuing.

## Use commands and select skills

The person can open the available command menu with `/` and select an action
such as `/fork` or `/compact`. The menu lists what the conversation can do,
not what it can do this instant: it stays the same while the agent works, a
request waits or input is in flight, so the person never has to guess why a
command vanished. A command that must wait for the agent says so when chosen.
A command that sets up the next request, such as planning or a goal, applies
to that request, which waits in the queue while work is running. The product
explains each command's effect. Commands that change settings or conversation
state use the same controls as the corresponding buttons.

A person can explicitly select an available skill by name through the composer's
skill picker. Each surface identifies its commands and reference kinds so that
skills and file references remain distinguishable.
The selected skill is visible with the request and is applied within its stated
scope. The composer resolves a skill reference to the actual available skill.
An unavailable or ambiguous reference asks for correction before submission.
The picker identifies which available skill will be applied.

## Work toward a persistent goal

A person can explicitly start a persistent goal with an objective and success
conditions. The agent carries it across work turns, records progress, and keeps
working within the granted permissions and resource limits. A turn's final
summary can report progress while the goal remains active.

Starting a goal is one explicit act: the person states the objective in their
own words and sends it. Sent while the agent works or other requests wait, the
goal start waits its turn in the queue like any request, visible as a goal, and
the goal begins when that turn comes. A conversation holds one goal at a time,
active or waiting to start. The product derives the success conditions and default
limits from that statement; the person does not fill out a configuration form
before work can begin. The message that started the goal stays recognizable as
a goal in the transcript, including after reopening the chat.

While a goal exists, its status and objective stay visible beside the composer.
The person can inspect, revise, pause, resume, or clear the goal from there;
revising edits the objective text. Pauses and revisions survive restart. The agent reports completion only when the current
objective is achieved and required work is accounted for. If progress needs an
answer, an unavailable capability, or additional allowance, that condition is
visible. Exhausting an allowance produces its own outcome.

The selected agent effort and Plan or Act regime still apply. A goal can direct
an extended investigation or plan as well as execution. Continuing into another
turn preserves earlier usage and outstanding external work. Ordinary requests
remain available without starting a persistent goal.

## Remember each conversation's selection

A conversation owns its selected model connection and effort independently of
any executed turn. The selection survives navigation and restart, including a
change made without sending. Opening one conversation restores its own pair;
it does not import the last composer's preference from another conversation.

A new conversation snapshots the last valid explicit user selection as a
complete pair. Changing only effort in an older conversation therefore makes
that conversation's current model and new effort the next conversation's
default. Restoring a conversation, refreshing a catalogue or using an automatic
fallback does not count as another explicit choice. A context with a fixed model
keeps that model for a new conversation and inherits the last selected effort.

An unavailable selection remains identifiable and asks for resolution before
new work is accepted. Uncertain historical identity does not authorize a guess
based on a model label. A fork captures the source's selected pair once and
subsequently owns its own selection.

Selection is product state. Accepted work separately captures the effective
model, connection, effort and authority it will use. Changing a future selection
cannot rewrite running, queued or suspended work. Restoring a selection starts
no execution and does not require replacing another conversation's worker.

## Agent effort

**Agent effort** controls the work the agent undertakes across the whole task.
The person chooses it on one scale: **Low**, **Medium**, **High**, **Extra high**
and **Ultra**. Medium is the default. Low through Extra high set how much the
model reasons before answering, where its provider supports that setting; a
model without the setting keeps its own reasoning, and the product says so.
**Ultra** combines the highest reasoning level with the extended work described
below. The table compares the extended work with the ordinary allowance, which
the lower levels share as **Standard**.

| Agent effort | What the person should expect                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Standard     | Direct execution with relevant investigation and checks, proportionate to the task.                                                 |
| Ultra        | Proactive delegation of useful independent work, with a larger allowance for investigation, alternatives, review, and verification. |

In Ultra, the agent looks for work that can benefit from parallel investigation,
implementation, or independent review and starts suitable subagents without
requiring the person to request each one. It gives them bounded tasks, continues
useful work itself, and integrates their findings. Standard can also use subagents
when appropriate. Neither mode requires a fixed agent count.

Ultra may take longer and use more paid capacity. The agent can finish early
when the result already meets the request.

The selected agent effort, effective limits, and any spending authorization are visible
before work begins. A person can inspect the current numeric limits and how usage
counts against them. Enforced limits are distinguished from estimates of spending
or duration. These values belong to the selected product configuration
and available service capacity. An increase that needs further authorization
waits for the person's decision.

Ultra must have an observable effect on relevant work. For a complex design task,
that might mean inspecting the result at several sizes and correcting discovered
problems. For a small factual answer, a concise response may still be appropriate.
Extra output length alone provides no evidence of deeper work.

If the requested agent effort is unavailable, the product explains the reason
and lets the person choose an available option. The active setting remains
visible during the task.

Model reasoning effort controls an individual model request. The master selects
that setting as part of its strategy for fulfilling the chosen agent effort.

## Change how the agent works

The person can set a default, restore automatic behavior, or inspect the
effective setting through a trusted client. Persistent defaults live in
protected configuration, managed by the person or their authorized tooling.

The host validates changes before activation and reports invalid content.
A default change applies to later accepted requests. Already accepted work
keeps its recorded settings. Missing information about model capacity remains
visible.

The person can choose another model in the composer while a turn runs.
The next message they send uses that model with the earlier turns as context.
The running turn and messages already accepted in the queue keep their model
and permission profile. Without a usable default model, the
conversation still opens and its composer asks the person to choose one.

The compact catalog identifies which settings and scopes the product
currently supports.

## Automate lifecycle checks

The person can configure hooks to load context, check a proposed command,
record a result, or request verification before the agent finishes. They can
inspect which hooks are enabled, where each came from, what it can access,
and why one blocked or delayed work. Project-provided executable hooks require
review before they run.

A required check that fails or times out stops the action it guards and explains
the cause. A failed follow-up check preserves the actual result of any action
already performed. Completion checks stay within the task's limits and respect
Stop and Pause. Reopening a chat does not run hooks again. Available events and
handler types are explicit for each execution host. [Hook behavior](./hooks.md).

## Understand usage and cost

The person can inspect context use, recorded usage, and available cost information.
Estimates are labeled, with unavailable prices shown as unknown. Actual charges
and enforced allowances are distinguishable from estimates. An exhausted
allowance or credit balance explains which work stopped and what is needed to
continue.

## Plan before acting

**Plan** and **Act** describe what the agent may do. Agent effort describes how
thoroughly it approaches that work. A person can therefore request an Ultra plan
or a Standard execution.

In Plan, the agent can inspect permitted material, ask questions, and prepare a
reviewable proposal. It explains the intended result, important decisions, and
how success will be checked. Changes to the task's target files or documents
begin after the person authorizes Act. Any separate place where the plan itself
can be saved is identified as such.

In Act, the agent carries out the authorized task within the person's permissions.
It can still investigate and adjust its approach as it learns. If a discovered
condition would substantially change the agreed outcome, it asks before taking
that new direction.

The current regime is visible. The person can inspect the plan and authorize the
transition directly. Choosing Ultra preserves the current regime and permissions.

## See useful progress

An active task shows whether the agent is working, waiting for a response, waiting
for a service, stopping, or finished. Progress updates explain meaningful activity
and findings in ordinary language.

Useful updates include “I found the overlap at the narrow layout and am adjusting
the card spacing.” Timing claims come from an observed deadline or an identified
estimate.

The person can inspect relevant actions and outputs behind those updates. Long
tool output and repeated progress stay collapsed by default, with details
available on demand. A quiet period still has an accurate activity state.

When work is delegated, the main task remains responsible for integrating the
results. The person can see outstanding delegated work and any part that needs
attention. A completed task has accounted for the work required by its request.

When a temporary provider failure can be shown to precede execution, the agent
can wait and retry within a bounded policy. It makes the wait observable and
remains interruptible. If the provider might have acted, the agent preserves
the work already performed and its known usage, and reports the uncertain
outcome. Sign-in, quota, refusal, and invalid-configuration problems explain
their specific recovery path. Any fallback follows the selected provider policy
and is visible.

A malformed tool request can be corrected without losing the conversation.
Repeated failed corrections eventually produce a clear limitation or request
for help. They do not run indefinitely.

## Work across saved chats

A person can ask one chat to consult another, start a separate conversation,
deliver a correction, or wait for a decision. Each conversation retains its
own history, execution and permissions. The person can continue either one
independently. Neither conversation owns the other.

Suppose two project folders each contain a chat called Lighting. A person
working in Film master asks for the first palette decision from one project.
The agent identifies the folder and conversation, checks earlier messages
and shows which chat supplied the decision. A renamed chat keeps its
identity. A removed chat cannot redirect the request to a namesake. A
long discussion, an intervening summary or a page of hidden material must
not strand a reachable earlier decision. Reading leaves Lighting's draft,
unread state and running work untouched.

The person asks to start Colour pass with that decision alone. The sending
chat applies the access mode captured for that turn. Auto reviews the exact
action in the background. When the person needs to decide, they can inspect
the destination, settings and message. Declining leaves no new conversation.
Once authorized,
creation can succeed independently of the first delivery. A failure at
either point must leave the person able to tell what exists and what was
accepted. A lost acknowledgement calls for checking that operation's
receipt. The agent must never guess from similar text.

When the person sends a correction through Film master, an eligible busy
Colour pass receives it in the current turn. The original request and
execution settings remain in force. If admission requires another decision,
show where to resolve it. An independently queued human request retains its
place, even when its wording is identical. The recipient shows the sending
chat separately from the message. It remains possible to read the message
after the sender closes or becomes inaccessible.

The person may ask to wait for either chat. A new answer, failure, request
for attention or inactive chat can end the wait. The result distinguishes
work still running from a chat that could not be checked. Watching a
correction must never present an earlier answer as its result. For a group,
retain progress on the remaining conversations. Show a pending decision
once and direct the person to its owner. Stopping the observation leaves
both conversations alone.

## Ask in a side chat

A side chat lets the person ask a focused question using context from the main
conversation while its work continues. It is an ordinary conversation forked
from the main conversation's committed history, with the same model, settings,
workspace tools and permission rules. Everything a conversation can do — streaming,
queueing, stopping, questions and approvals, transcript reading — works the
same way. Opening the side chat leaves the main conversation unchanged.
Later discussion stays separate unless the person selects text to send back.

A side chat differs from an ordinary fork only by policy:

| Concern           | Side-chat rule                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Role              | The agent is told it is answering in a side chat, not continuing the main task.                                                               |
| Inherited history | A boundary follows the copied history. Requests, plans, tool calls and approvals before it are background; only messages after it are active. |
| Transcript        | Begins at the boundary. The copied history, and any summary of it, is model context only; the person sees, pages and edits only side turns.   |
| Effects           | Questions and non-mutating exploration by default. A change happens only when the person asks for it after the boundary, and stays minimal.   |
| Authority         | The main conversation's permissions, unchanged. The policy steers behavior; it never widens or narrows what a tool may do.                    |
| Unavailable       | Delegation and subagents, goals, scheduled continuation, forking, nested side chats, manual compaction, and catalog changes such as renaming. |
| Title             | Generated from the first side message like any conversation's, presentation only: never listed, not renamable, and ended with the side chat.  |
| Multiplicity      | A conversation can hold several side chats, each independent, within a small bound per conversation and per client.                           |
| Retention         | Temporary. Never listed, and discarded with its data and processes when closed, when its parent is removed, or when its client leaves.        |

The policy and boundary are present before the first side turn and on every
turn after it; they are recomputed rather than stored in the conversation.
When the copied history is too large, automatic compaction may replace it with
a summary before the first side turn. The summary remains background and sits
before the boundary. The side chat's own turns are never summarized, so the
boundary cannot be folded into a summary, and manual compaction is refused; a
side chat is meant to be short.

The client learns the unavailable operations from the side chat's state, so it
can hide those controls instead of discovering them by refusal. A refusal names
the operation. A temporary conversation can still have lasting external
effects, which keep their actual outcome records.

A side chat starts empty on screen because its value is the focused question,
not a second copy of a conversation the person already sees. Showing the
copied history would invite edits and references to messages the side chat
cannot change, and would bury its own short exchange.

Asking with a question opens a new side chat, so unrelated side questions
never share a context. Asking without one returns to the side chat used last,
or opens one. Closing one side chat leaves the others; leaving or removing the
main conversation ends all of them. Opening beyond the bound is refused with
a reason the main conversation shows.

Opening or closing a side chat preserves the main task's independent controls.
Returning to the main chat changes the view. Bringing back an answer or using it
to steer the main task is an explicit action. A side chat can use its copy for
background and request a fresh observation when it needs current task status.
For an explicit return message the destination is always the immediate
parent, even if the parent itself began as a fork. The person’s instruction
after the boundary authorizes only the selected message. Closing the
side chat discards its private discussion. An accepted message and its
attribution stay with the parent.

## Work with subagents

A subagent is a reusable conversation with its own identity, readable name,
context, and work history. The main agent gives it a bounded assignment and
remains responsible for integrating the result. Finishing a work turn leaves
the subagent available for follow-up work within its retained lifetime.

The person can ask the main agent to manage a particular subagent, and can
inspect its status, current assignment, history, and results.

An activity view separates outstanding child work from settled history and
keeps completed children reachable when none is working. A readable name and
stable identity connect the child list, assignment start/finish events and the
child's conversation. Start and finish events appear among the parent turn's
commentary and actions in their recorded publication order. Opening the same
history later preserves that placement. An event between actions breaks their
visual grouping; it must not be moved after the entire turn merely because it
describes a child. A streaming text message stays one message at its first
visible position.

Events identify the parent work turn they belong to. Missing ordering evidence
or partial history must not be filled with an invented chronology. Such events
remain reachable in a separate section that identifies the unavailable
relative order. A displayed time alone does not establish their position among
other activity.

Opening a child observes its exposed messages and activity without starting
work or changing the parent conversation and its unsent input. The child's
model and effort describe its captured execution, independently of later
parent preferences. Live output, retained conversation and bounded result
previews remain distinct. Missing or incomplete output stays explicit, and
observation never reveals private provider reasoning. Returning to the parent
or closing the view is separate from stopping a child or a background process.

| Action              | Expected behavior                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------- |
| Create and name     | Start a child with a clear assignment. Names help identify it, while controls resolve to its stable identity. |
| Give follow-up work | Reuse its existing context. Start a new turn when idle, or explicitly steer or queue work when busy.          |
| Send information    | Deliver context without starting an idle child.                                                               |
| Pause and resume    | Suspend and continue the child's unfinished work under its current permissions and limits.                    |
| Stop                | Interrupt its current work and retain the partial result for later follow-up.                                 |
| Close               | Release its execution resources while preserving history for the stated retention period.                     |

Waiting for a child leaves that child working. Explicitly pausing the main task
pauses its owned children as well. Pausing one child leaves independent work
available to the main agent and other children. Resuming the main task preserves
any separate pause the person applied to a child.

Results identify the work turn and instructions they account for. Reusing or
renaming a child cannot turn an older result into evidence that a newer
assignment has finished.
Closing and reopening a child does not reset its granted limits or create new
permission. External agents expose the controls their backend can actually honor.

## Correct the current task or send the next one

The product distinguishes **updating the current task** from **sending a task to
run next**.

While a task is busy, the person's follow-up preference queues a separate task
or steers the observed running task with an eligible correction. The running
task keeps its execution settings. If it becomes unavailable before accepting the
correction, the request keeps its selected settings and enters the queue once.
The chat reports that outcome and its reason. An unconfirmed reply preserves
the same send for recovery. A definitive refusal leaves the draft recoverable.

An eligible waiting request can also be transferred to the current task,
including a request queued with Ultra. The transfer removes it from the queue
only when the addressed task accepts it under its own execution settings. A
refused transfer leaves the original request in the queue with its settings.

A queued request is visible when the chat reports it waiting, even while its
full text and attachments load. The runtime advances the queue automatically
after ordinary task settlement. Waiting for the next task to claim its place or
for execution capacity does not require a person to resume the queue. The person can
inspect, edit, reorder, or cancel waiting requests. Editing a request whose execution has
already begun requires a visible choice to update that task or send another one.
The person can see the model, effort, and operating settings captured when a
queued request was accepted. Editing the queued request can change those
settings explicitly. Current access restrictions and available allowance still
apply when it starts. A failed attempt to queue preserves the unsent draft.

An update to the current task receives an acknowledgment when it has been
accepted. The agent applies it at the next safe opportunity and reports any work
already completed that affects the correction. A late correction remains visible
even when it arrives as the task is finishing, with its resulting disposition.

A question or approval remains attached to the action that needs it. Sending
another task while one is pending adds a queued request. The person answers or
dismisses the open interaction through its own controls.

## Pause, resume, and stop deliberately

**Pause** suspends the current task at a recorded continuation point. While the
task is pausing, the product shows any work that must settle first. A confirmed
pause prevents new agent work and automatic queue advancement. It survives a
restart and preserves the task's outstanding questions, results, and remaining
allowance. Already accepted external jobs retain their visible status.

**Resume task** continues that unfinished task from its recorded state. It can
still need an answer or reconciliation of an external operation. Resuming does
not invent that answer or repeat completed work. A reply cut off by the pause
stays visible, but the agent does not see it: it learns that the person paused
and resumed, and continues the task from where it stopped. Completed tool work
is kept.
[Interrupted responses](./master.md#interrupted-responses-in-model-context)

A paused task is stopped unless the person resumes it. Sending a new request
while a task is paused ends that task as stopped and runs the new request
next, ahead of requests already waiting; those follow it. A request that is
refused before it can be sent, such as one over a size limit, leaves the
paused task as it was. Pause is therefore
the product's primary interruption: it costs nothing over Stop and keeps the
option to continue the same task.

**Stop** requests an end to the current task and pauses automatic execution of
waiting requests. The queue remains available for inspection, editing, and
resumption. This queue pause survives an execution restart. **Resume queue** is
the person's explicit choice to allow waiting requests to proceed.

While stopping, the product explains any operation that is still settling. An
external service may already have accepted work. Its known status remains visible
until the product can report a result or explain the uncertainty.

The stopped task receives a summary of completed work, partial changes, remaining
work, and any external operation that still needs attention. Continuing a stopped
task starts from this recorded outcome through a new request.

## Understand permissions and questions

Before a sensitive action needs authorization, the agent explains the proposed
action, its target, and the scope of the requested permission. The person can
allow or decline it and see whether a choice applies once or more broadly.

The product distinguishes what the agent can access from who reviews approval
requests. If automatic review is offered, the person can see when it is active,
which scope it covers, and which decisions still require them. Changing the
reviewer preserves the selected file, network, and execution limits. Wider
access requires its own explicit permission change.

Permission requests preserve enough detail to make the decision meaningful. A
change to the target or material action requires a decision covering that change.
After a refusal, the agent can use the remaining authority to pursue the request,
or explain the dependency that prevents completion.

While Auto reviews an action, the chat can show progress. Approval buttons
appear when the host asks the person to decide. A denial or timed-out review
shows why the action was blocked. Choosing **Request reconsideration** on an
eligible denial records the person’s instruction for a future attempt.
See [Automatic review](./permissions.md#automatic-review).

Questions explain what decision the answer will affect. Suggested answers are
short and the person can supply their own. An unanswered question stays visible
across reconnects. Where dismissal is possible, its effect on the task is clear.

A question can either pause dependent work until its answer arrives or leave
independent work running. In the latter case, the answer updates the ongoing
task at its next decision point. The product shows which work needs the answer.
Waiting for a person does not require an open model request or a continuously
running worker. An answer received after Stop or a history change retains its
original question and has an explicit follow-up disposition.

An unattended task follows the permissions and limits already granted. When it
needs a fresh human decision, it waits in an inspectable state.

## Use the material I gave it

The agent distinguishes the current document or live file from a supplied copy.
It can identify which material informed a result and when a relevant observation
was made. If the target changes during work, the agent refreshes the affected
observation before applying work that depends on it.

For visual work, the agent inspects the visible result when a viewing capability
is available. A claim about layout, overlap, or appearance names the checks that
actually took place. For file work, the result identifies the files and checks
that matter to the request.

An image can be available to view while its original working file is unavailable.
The agent checks which operations the supplied material supports. Requested
output properties, including transparency and reference images, remain explicit
when a provider or tool is unavailable.

A Library reference picker lets the person refine the search while retaining
earlier selections. Only submitting or skipping the selection resolves the
request, and late search responses preserve the person's latest search.

Long conversations retain the user's objective, corrections, decisions, and
unresolved work. When some earlier detail must be retrieved again, the agent does
so through available history and sources. If a source is unavailable, it explains
which part of the task is affected.

Compaction preserves the original conversation and pending work. If summarizing
fails, the previous context remains available. If the task still cannot fit,
the agent explains the limit and the material that needs narrowing. Newly sent
messages remain part of the conversation while this happens.

Project instructions and selected skills influence the task within their stated
scope. The person can inspect the instructions and skills being applied. Reusable
personal memory, where offered, has visible scope and controls for inspection,
correction, and removal.

If a required instruction source becomes unavailable, the agent identifies the
affected work. A restart preserves which instructions informed earlier actions.
A refresh that changes the instructions for subsequent work is inspectable.

## Schedule a wake-up

The agent can register a future wake-up for its task, such as “check the render
job again in five minutes.” The wake-up records when to return and what to check.
The person can inspect or cancel it. Waiting for that time needs no open model
request or continuously running worker.

When due, the wake-up makes the task eligible to continue in its session under
the current permissions and limits. An explicit Pause or Stop remains effective.
The agent can then report a meaningful result or request a decision. User-facing
notifications are a separate delivery choice.

## Return to ongoing work

Closing a conversation view or losing its connection preserves accepted work
under the execution environment's stated lifetime. Reopening the conversation
shows the latest task state, pending questions, queue, and available results.
Restoring observation never grants authority to repeat an action or release a
held queue. When automatic reconnection ends, the conversation keeps its last
available history and the unsent draft. The person can try reconnecting again
to that conversation.

The product tells the person where the work runs and what keeps it alive. A local
task depends on its local execution environment. A task offered as remote work
can continue under the remote service's displayed limits.

After an execution restart, the conversation identifies work recovered, work
interrupted, and operations whose outcome still needs checking. The next action
uses that information. Repeating an external action requires evidence that doing
so is safe or a fresh decision from the person.
If interrupted work blocks a new request, the person can explicitly end it,
keep the accounting for known and uncertain effects, and continue in the same
conversation. Ending it leaves held work subject to its existing controls.

If a generation service accepted a job before the connection failed, returning
to the task should first recover that job's result or status. The person should
be able to distinguish recovering existing work from purchasing another attempt.

## Read each finished turn

A turn is the work associated with one accepted request, including its tools,
questions, and relevant delegated work. A finished conversation reads as a
sequence of requests and answers. The work behind each answer stays one step
away instead of filling the conversation.

While a turn runs, its commentary and actions appear as they happen. When it
finishes, the work before the final answer collapses beneath a header such as
“Worked for 2m 30s”. The final answer stays visible below that header. Each
turn with recorded work keeps its own header, including turns reopened later
or read from an earlier page. A turn that only answered and finished normally
shows its answer without a header; a stopped, failed or uncertain turn always
says so. A stopped turn has no answer to set apart, so its partial work stays
in view instead of collapsing.

Expanding the header shows the retained commentary and work in their original
order. Consecutive actions read as one short activity line, such as “Read files,
ran commands, used the Docs integration”, and can be expanded to their individual
calls and outcomes. Expanding, collapsing, or reopening only reads what was
recorded. It never repeats an action or requests another model response.

Several distinct things can appear around a turn. They keep distinct names.

| Element             | What it is                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------- |
| Final answer        | The agent's concluding response to the request. It remains visible.                          |
| Turn activity       | Commentary and actions that preceded the final answer, grouped under the turn's header.      |
| Retained results    | Images and files the turn produced, shown with its answer. Accounting stays out of the chat. |
| Reasoning summaries | Provider-supplied summaries of model reasoning. Hidden reasoning is never reconstructed.     |
| Context compaction  | A replacement of older model context. It changes what the model reads, never the transcript. |

The final answer is identified by the provider's explicit classification when
it supplies one. Otherwise, it is the turn's concluding response that requested
no further action. A stopped turn keeps its partial text with its work. Text is
never labelled final merely because it arrived last.

The answer addresses the questions that apply to the turn.

- What was accomplished, and what is the result?
- What changed, and where can I inspect or open it?
- What checks were performed, and what did they establish?
- What remains incomplete, uncertain, or dependent on my decision?

The length follows the work. A simple answer is complete by itself. A task that
changes several artifacts needs direct links and a compact account of the
important changes. Each verification claim is limited to the checks actually
performed.

For example, a design task might end with “Updated the three pricing cards and
checked the layout at desktop and mobile widths. The revised page is ready to
review. Publishing still needs your approval,” accompanied by the result link.

Completion, interruption, and failure remain distinct visible outcomes. A
stopped or failed turn says so in its header and keeps the work it performed.
Partial work can still be opened and used. If the agent cannot generate its
normal final response, the product provides a factual account from the recorded
actions and outcomes. A question or approval that is still pending stays
outside the collapsed work and remains actionable. Recovering the same turn
presents one coherent result.

The elapsed time comes from recorded start and finish times. A turn recorded
without them omits the duration rather than estimating it.

## Keep useful results and history

The person can find, rename, archive, reopen, and delete saved chats. Renaming
preserves conversation identity. Archiving changes organization and keeps the
history available to reopen. Execution status and controls remain distinct from
these presentation changes.

A person can find a remembered phrase within the current conversation,
including earlier messages and commentary inside a finished turn. The
selected occurrence stays visible as the person moves between results.
Loading older messages or receiving new output preserves the selected
occurrence if it still exists. An incomplete search is distinguishable
from an exhaustive search with no matches. Searching does not send a
request, interrupt work, change a draft or mark an unseen reply as read.

Deletion identifies the history, owned working data, children, and scheduled
continuations it covers. The system accounts for active work before reclaiming
its state. Independently retained or shared artifacts follow their own ownership
and retention rules. Deleting authored project files or published results is a
separate selected action.

Created artifacts have identifiable names and can be opened, inspected, or
downloaded through the capabilities of the host. The final result distinguishes
a saved deliverable from temporary material and explains any relevant lifetime.

Useful intermediate artifacts can be inspected while work continues. The agent
identifies them as work in progress and continues refinement from the available
result. Opening a preview respects the person's navigation, and closing its
viewer leaves the underlying work under its existing controls.

If generation succeeds but saving or presentation fails, the conversation shows
which part succeeded and whether the result is still available. Recovery uses
the existing result or job when possible. A new paid generation is identified
as a new attempt.

The person can return to a conversation and understand what was requested,
attempted, completed, and left pending. A branch starts a separate conversation
from an identifiable point. Revisiting or branching conversation history
preserves an accurate account of external changes already made.

The person can edit and resubmit an earlier user message, including one before
the most recent turn. The revised conversation continues from that point and
keeps the later original history inspectable. The edit shows what subsequent
conversation will be replaced in the active view and settles affected running
work and open questions before continuing.

Changing conversation history preserves the record of files changed, messages
sent, and paid operations already accepted. Restoring those effects requires
separate actions with their own results.

Restoring a file or document is a separate action with its own target and result.
If a restore capability is offered, the person can review what it will affect.
Paid operations and already delivered external actions retain their real outcome
when conversation history changes.

## Use Grida from another agent

The person can connect an external agent to Grida's MCP interface and grant it
specific document or editor access. That agent can discover supported Grida
operations, inspect permitted state, and perform edits through the same product
contracts used by the built-in agent. Using the interface does not require a
Grida-hosted conversation or model connection.

The person sees which client performed an operation and the result reported by
the document tool, including any save status or edit failure it exposes. Each
document implementation defines these behaviors for both built-in and external
agents. An interrupted connection preserves uncertainty about an unconfirmed
result. External agents retain their own prompts, controls, and reasoning behavior.

Headless document and media operations advertise their actual support. Optional
presentation can report that no editor is attached while preserving the produced
artifact. The [tool-host contract](https://github.com/gridaco/grida/blob/main/crates/grida-agent/docs/tool-host-contract.md)
owns these capability and result guarantees.

## Know which features are available

The common experience comprises task acceptance, agent effort selection, visible
execution permissions, progress, queue and update controls, stop and resume,
recovery status, inspectable history, and final summaries.

The available environment determines which work can be performed. File editing,
canvas editing, visual inspection, web access, connectors, media generation,
delegation, remote execution, scheduled wake-ups, and reusable memory are advertised
with their scope and requirements. An unavailable capability is identified before
the agent promises work that depends on it.

Where tool servers are supported, the product shows the tools available from
each configured server and their current availability. Enabling a server and
authorizing a particular tool action remain separate decisions. Connection or
tool-discovery failure is visible before the agent relies on that capability.

Changing the model or environment shows any resulting capability differences.
When a requested capability disappears during a task, the agent explains the
affected work and offers an available path or waits for the dependency to return.

The person can configure and remove provider connections and inspect their
readiness. Removing a connection prevents further use under that configuration.
Already accepted external operations retain their known receipts and status.
The agent explains when recovering them needs renewed access or another explicit
decision.

Command execution runs programs such as Git, test runners, and scripts, with
bounded output and cancellation. A program still running after a short wait,
such as a development server, a watcher, or an interactive tool, stays with
the conversation as a process the person can see and stop. The agent reads its
output, types into it, and interrupts it in later turns. Ending or stopping a
turn does not stop it; stopping it, deleting the conversation, and quitting
the application do. The product identifies its supported environment and
network scope.
An environment can support structured file or model operations while raw command
execution is unavailable. Approving an action still requires an environment
capable of enforcing its requested permissions.

If the product offers a choice of agents, each choice identifies its available
controls and where its work runs. Effort settings, tools, approval behavior,
history, and recovery may differ between agents. The person can see those
differences before handing over a task.

## Judge the experience by outcomes

A product review should be able to observe all of these situations. These are
intended outcomes. The feature catalog records current availability and caveats.
Each scenario explains what the person can rely on independently of its test
method or implementation.

| Situation                                              | Expected experience                                                                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| A complex request is run with Ultra                    | The agent initiates useful independent subagent work when available, integrates it, and stays within the visible limits.                           |
| A person asks for an Ultra plan                        | The agent produces a reviewable plan while preserving Plan's execution limits.                                                                     |
| A person corrects work in progress                     | The correction is acknowledged and the resulting work accounts for it.                                                                             |
| A person stops with several requests queued            | The current work settles, its summary appears, and the queue waits for Resume.                                                                     |
| A connection drops during an approval                  | Reconnection restores the pending decision and the action it concerns.                                                                             |
| A person reopens a chat with work waiting in its queue | Opening the chat preserves the queue's run or pause state. Any continuation follows its existing authorization.                                    |
| A person sends a follow-up while an answer is needed   | The original question stays answerable. The follow-up waits, then runs once. Unsupported queued attachments stay in the draft with an explanation. |
| A person switches from chat A to chat B while A works  | A's later output remains in A. B keeps its own progress and controls.                                                                              |
| Two uploaded images have the same filename             | Each retains its identity. Editing the selected image uses that image's original bytes.                                                            |
| A person changes models after attaching an image       | Submission checks the newly selected model and available file tools. It uses a supported route or explains which input cannot be accepted.         |
| A person switches documents after requesting an edit   | The invocation keeps its addressed endpoint and supplied document arguments, or reports that endpoint unavailable.                                 |
| A required working file is unavailable after restart   | The agent restores the correct retained input or identifies what the person must supply before dependent work continues.                           |
| Generation succeeds but saving the result fails        | The result or its recovery record remains available. Retrying the save preserves the completed generation.                                         |
| An image used by an open canvas changes                | The canvas and previews refresh. Unsaved edits survive, with any delayed refresh explained.                                                        |
| An external operation outlives an execution restart    | The product explains the known outcome or remaining uncertainty before another attempt.                                                            |
| A visual task reaches completion                       | The result can be inspected and the summary accurately names the visual checks performed.                                                          |
| Final response generation fails                        | A factual account still exposes the available work and remaining problem.                                                                          |
