mod approval;
mod chat_activity;
#[cfg(test)]
mod chat_tests;
mod chats;
mod file_picker;
mod message_view;
mod protocol;
mod saved_chats;
mod screen;
mod state;
#[cfg(test)]
mod tests;
mod transcript;
mod transcript_links;

use agent_client_protocol::v1::schema::SessionNotification;
use agent_client_protocol::{ByteStreams, Client, Error, Result, on_receive_notification};
use clap::{Arg, ArgAction, Command as Cli, value_parser};
use crossterm::event::{
    Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use file_picker::{FilePicker, inserted_path};
use futures_util::future::{FutureExt, LocalBoxFuture};
use futures_util::stream::{FuturesUnordered, StreamExt};
use grida_agent::workspace_search::WorkspaceSearch;
use protocol::{
    InputSettings, LIFECYCLE, Mutation, MutationOutcome, Session, TurnSummary, failure, request_id,
};
use ratatui::layout::Rect;
use screen::Screen;
use serde_json::Value;
use state::{Observed, State};
use std::ffi::OsString;
use std::io::{self, IsTerminal};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use transcript::Transcript;

struct Options {
    agent: PathBuf,
    cwd: PathBuf,
    additional: Vec<PathBuf>,
    state_dir: PathBuf,
    session: Option<String>,
    receipt: Option<String>,
    host_args: Vec<OsString>,
}

impl Options {
    fn parse() -> Self {
        let mut args = Cli::new("grida-agent-tui")
            .about("Drive Grida agent chats over private ACP stdio")
            .arg(
                Arg::new("agent")
                    .long("agent")
                    .required(true)
                    .value_parser(value_parser!(PathBuf))
                    .help("Executable to launch as a direct native ACP host"),
            )
            .arg(
                Arg::new("cwd")
                    .long("cwd")
                    .required(true)
                    .value_parser(value_parser!(PathBuf))
                    .help("Workspace used to create or reopen the session"),
            )
            .arg(
                Arg::new("admit-cwd").long("admit-cwd").action(ArgAction::Append)
                    .value_parser(value_parser!(PathBuf))
                    .help("Admit another directory in the same local store for chat coordination. Repeat for more directories"),
            )
            .arg(
                Arg::new("state-dir")
                    .long("state-dir")
                    .required(true)
                    .value_parser(value_parser!(PathBuf))
                    .help("The native host's harness state directory"),
            )
            .arg(
                Arg::new("session")
                    .long("session")
                    .help("Reopen a session in that workspace and state directory"),
            )
            .arg(
                Arg::new("receipt")
                    .long("receipt")
                    .requires("session")
                    .help("Observe a queue action's receipt on reopening"),
            )
            .arg(
                Arg::new("host-args")
                    .last(true)
                    .action(ArgAction::Append)
                    .value_parser(value_parser!(OsString))
                    .help("Additional native host arguments after --"),
            )
            .get_matches();
        Self {
            agent: args.remove_one("agent").expect("required"),
            cwd: args.remove_one("cwd").expect("required"),
            additional: args
                .remove_many("admit-cwd")
                .into_iter()
                .flatten()
                .collect(),
            state_dir: args.remove_one("state-dir").expect("required"),
            session: args.remove_one("session"),
            receipt: args.remove_one("receipt"),
            host_args: args
                .remove_many("host-args")
                .into_iter()
                .flatten()
                .collect(),
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    match run(Options::parse()).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("grida-agent-tui: {}", printable(&explain(&error)));
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run(options: Options) -> Result<()> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(failure("Run the harness in a terminal"));
    }
    let workspace = options.cwd.canonicalize().map_err(io_failure)?;
    let program = options.agent.canonicalize().map_err(io_failure)?;
    if !workspace.is_dir() {
        return Err(failure("The workspace must be a directory"));
    }
    let mut roots = vec![workspace.clone()];
    for directory in options.additional {
        let path = directory.canonicalize().map_err(io_failure)?;
        if !path.is_dir() {
            return Err(failure("Every admitted path must be a directory"));
        }
        if !roots.contains(&path) {
            roots.push(path);
        }
    }
    let mut child = Command::new(program)
        .args(["serve", "--stdio", "--state-dir"])
        .arg(options.state_dir)
        .args(options.host_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(io_failure)?;
    let transport = ByteStreams::new(
        child.stdin.take().expect("piped stdin").compat_write(),
        child.stdout.take().expect("piped stdout").compat(),
    );
    let mut stderr = child.stderr.take().expect("piped stderr");
    let diagnostics = tokio::spawn(async move {
        let (mut chunk, mut tail) = ([0; 1024], Vec::new());
        while let Ok(length @ 1..) = stderr.read(&mut chunk).await {
            tail.extend_from_slice(&chunk[..length]);
            if tail.len() > 4096 {
                tail.drain(..tail.len() - 4096);
            }
        }
        tail
    });
    let (sender, receiver) = mpsc::channel(512);
    let result = Client
        .v1()
        .on_receive_notification(
            async move |notification: SessionNotification, _| {
                let _ = sender.send(notification).await;
                Ok(())
            },
            on_receive_notification!(),
        )
        .connect_with(transport, async move |connection| {
            let session = Session::attach(connection, workspace, options.session, roots).await?;
            interact(session, receiver, options.receipt).await
        })
        .await;

    // Closing the connection closes stdin and lets the host suspend owned work.
    if tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .is_err()
    {
        child.kill().await.map_err(io_failure)?;
    }
    if let Ok(tail) = diagnostics.await
        && result.is_err()
        && !tail.is_empty()
    {
        eprintln!("{}", printable(String::from_utf8_lossy(&tail).trim()));
    }
    let exit = result?;
    println!("Session {}", exit.session);
    if let Some(pending) = exit.pending {
        println!("Unconfirmed {} request {}", pending.method, pending.id);
    }
    if exit.disconnected {
        return Err(failure(
            "The agent disconnected. Reopen using the printed session ID",
        ));
    }
    Ok(())
}

struct Exit {
    session: String,
    pending: Option<Mutation>,
    disconnected: bool,
}

enum Completed {
    Navigation(Result<chats::Change>),
    WorkspacePaths(WorkspaceSearch),
    Settings(Result<InputSettings>),
    Observe {
        after_compaction: bool,
        result: Result<Box<Observed>>,
    },
    TerminalSummary {
        turn_id: String,
        result: Result<Option<TurnSummary>>,
    },
    Replay(Result<Value>),
    Mutation(Result<MutationOutcome>),
}

#[derive(Default)]
struct App {
    chats: chats::Navigation,
    state: State,
    settings: InputSettings,
    terminal_summary_read: Option<TerminalSummaryRead>,
    transcript: Transcript,
    file_picker: FilePicker,
    scanning_workspace: bool,
    status: String,
    pending: Option<Mutation>,
    observing: bool,
    replaying: bool,
    acting: bool,
    awaiting_compaction_snapshot: bool,
    refresh: bool,
    replay: bool,
    archived: bool,
    chat_title: Option<String>,
}

struct TerminalSummaryRead {
    turn_id: String,
    failed: bool,
}

type Jobs = FuturesUnordered<LocalBoxFuture<'static, Completed>>;

impl App {
    fn schedule(&mut self, session: &Session, jobs: &Jobs) {
        if self.chats.retired() {
            return;
        }
        if matches!(self.settings, InputSettings::Loading) && !self.acting {
            self.acting = true;
            let session = session.clone();
            jobs.push(
                async move { Completed::Settings(session.input_settings().await) }.boxed_local(),
            );
        }
        self.file_picker.update(self.state.completion_draft());
        if self.file_picker.needs_paths() && !self.scanning_workspace {
            self.scanning_workspace = true;
            let root = session.workspace().to_owned();
            jobs.push(
                async move {
                    let paths = tokio::task::spawn_blocking(move || WorkspaceSearch::scan(&root))
                        .await
                        .ok()
                        .and_then(|result| result.ok())
                        .unwrap_or_default();
                    Completed::WorkspacePaths(paths)
                }
                .boxed_local(),
            );
        }
        if self.refresh && !self.observing {
            self.refresh = false;
            self.observing = true;
            let after_compaction = self.awaiting_compaction_snapshot;
            let session = session.clone();
            let known = self.state.edit.as_ref().map(|edit| edit.checkout.clone());
            jobs.push(
                async move {
                    let result = async {
                        let snapshot = session.snapshot().await?;
                        let prompt = if let Some(checkout) = &snapshot.queue_checkout
                            && Some(checkout) != known.as_ref()
                        {
                            session.checkout_prompt(checkout).await.ok()
                        } else {
                            None
                        };
                        let questions = if let Some(turn) =
                            snapshot.current.as_ref().filter(|turn| turn.input_needed)
                        {
                            session.questions(turn).await.ok()
                        } else {
                            None
                        };
                        Ok(Box::new(Observed {
                            approval: if let Some(turn) =
                                snapshot.current.as_ref().filter(|t| t.input_needed)
                            {
                                session.approval(turn).await?
                            } else {
                                None
                            },
                            snapshot,
                            prompt,
                            questions,
                        }))
                    }
                    .await;
                    Completed::Observe {
                        after_compaction,
                        result,
                    }
                }
                .boxed_local(),
            );
        }
        if let Some(turn) = self
            .state
            .snapshot
            .as_ref()
            .and_then(protocol::Snapshot::latest_failure)
            && self
                .terminal_summary_read
                .as_ref()
                .is_none_or(|read| read.turn_id != turn.turn_id)
        {
            self.terminal_summary_read = Some(TerminalSummaryRead {
                turn_id: turn.turn_id.clone(),
                failed: false,
            });
            let session = session.clone();
            let turn = turn.clone();
            jobs.push(
                async move {
                    let result =
                        read_terminal_summary(async || session.turn_summary(&turn).await).await;
                    Completed::TerminalSummary {
                        turn_id: turn.turn_id,
                        result,
                    }
                }
                .boxed_local(),
            );
        }
        if self.replay && !self.replaying {
            self.replay = false;
            self.replaying = true;
            let id = request_id();
            self.transcript.begin(id.clone());
            let session = session.clone();
            jobs.push(async move { Completed::Replay(session.replay(&id).await) }.boxed_local());
        }
    }

    fn completed(&mut self, done: Completed) {
        match done {
            Completed::Navigation(_) => unreachable!("navigation owns the session"),
            Completed::Settings(result) => {
                self.acting = false;
                self.settings = result.unwrap_or_else(|error| {
                    self.status = format!("{} · F8 Refresh", explain(&error));
                    InputSettings::Unavailable
                });
            }
            Completed::WorkspacePaths(paths) => {
                self.scanning_workspace = false;
                self.file_picker.set_paths(paths);
            }
            Completed::Observe {
                after_compaction,
                result,
            } => {
                self.observing = false;
                // A read already in flight at admission can still show the
                // previous idle state. Choose the next send from a fresh read.
                if self.awaiting_compaction_snapshot && !after_compaction {
                    return;
                }
                match result {
                    Ok(observed) => {
                        self.awaiting_compaction_snapshot = false;
                        self.replay |= self.state.observe(*observed);
                    }
                    Err(error) => {
                        self.state.approval = None;
                        self.status = explain(&error);
                    }
                }
            }
            Completed::TerminalSummary { turn_id, result } => {
                if let Some(read) = self
                    .terminal_summary_read
                    .as_mut()
                    .filter(|read| read.turn_id == turn_id)
                {
                    read.failed = result.is_err();
                    if let Ok(Some(summary)) = result {
                        self.state.note_terminal_summary(summary);
                    }
                }
            }
            Completed::Replay(result) => {
                self.replaying = false;
                match result {
                    Ok(meta) => self.replay |= self.transcript.finish(&meta),
                    Err(error) => {
                        self.status = explain(&error);
                        self.transcript.abort_replay();
                    }
                }
            }
            Completed::Mutation(result) => {
                self.acting = false;
                self.refresh = true;
                match result {
                    Ok(outcome) => {
                        self.replay = true;
                        if let Some(action) = self.pending.take() {
                            self.state.committed(&action);
                        }
                        self.awaiting_compaction_snapshot =
                            outcome == MutationOutcome::CompactionAdmitted;
                        self.status = match outcome {
                            MutationOutcome::Steered => "Steered the running turn".into(),
                            MutationOutcome::TargetUnavailable => {
                                "Queued · The original turn is no longer available".into()
                            }
                            MutationOutcome::AttachmentUnsupported => {
                                "Queued · The turn cannot accept this attachment".into()
                            }
                            MutationOutcome::CompactionNoChange => "No context to compact.".into(),
                            _ => String::new(),
                        };
                    }
                    Err(error) if self.pending.is_some() && Mutation::confirms_refusal(&error) => {
                        let action = self.pending.take().expect("checked pending");
                        if action.method == "answer-approval" {
                            self.state.approval = None;
                        }
                        self.state.refused(action);
                        self.status = match explain(&error).as_str() {
                            "chat_selection_revision_changed" => {
                                self.settings = InputSettings::Loading;
                                "Chat settings changed. Review your draft and send again.".into()
                            }
                            "chat_selection_route_changed" => {
                                "The saved model differs from the launch model.".into()
                            }
                            _ => explain(&error),
                        };
                    }
                    Err(error) => {
                        self.status = format!("{} · F7 Retry", explain(&error));
                    }
                }
            }
        }
    }

    fn note(&mut self, notification: SessionNotification) {
        if let Some(lifecycle) = notification
            .meta
            .as_ref()
            .and_then(|meta| meta.get(LIFECYCLE))
        {
            self.refresh = true;
            self.replay |= lifecycle["kind"] == "settled";
            if lifecycle["kind"] == "provider_retry"
                && lifecycle.get("providerRetry").is_some()
                && let Ok(update) = serde_json::from_value(lifecycle.clone())
            {
                self.state.note_provider_retry(update);
            }
        }
        self.replay |= self.transcript.note(&notification);
    }

    fn key(&mut self, session: &str, area: Rect, key: KeyEvent) -> Option<Mutation> {
        if let (Some(approval), Some(snapshot)) = (&mut self.state.approval, &self.state.snapshot)
            && !self.acting
            && self.pending.is_none()
            && approval.matches(session, snapshot)
        {
            return approval.key(key, area, snapshot.session_revision);
        }
        if self.archived
            && matches!(key.code, KeyCode::Enter | KeyCode::Tab | KeyCode::F(2..=7))
            && key.modifiers.is_empty()
        {
            self.status = if self.pending.is_some() {
                "Restore this chat with F9 before retrying."
            } else {
                "Restore this chat from F9 Chats before sending."
            }
            .into();
            return None;
        }
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat)
            || (key.kind == KeyEventKind::Repeat
                && matches!(key.code, KeyCode::Enter | KeyCode::Tab | KeyCode::F(7)))
            || self.complete_path(area, key)
        {
            return None;
        }
        let state = &mut self.state;
        match key.code {
            KeyCode::Tab if state.question.is_some() => {
                state.question_focused = !state.question_focused
            }
            KeyCode::Up => state.selected = state.selected.saturating_sub(1),
            KeyCode::Down => {
                let count = state.snapshot.as_ref().map_or(0, |view| view.queue.len());
                state.selected = (state.selected + 1).min(count.saturating_sub(1));
            }
            KeyCode::PageUp => state.scroll = state.scroll.saturating_add(10),
            KeyCode::PageDown => state.scroll = state.scroll.saturating_sub(10),
            KeyCode::Backspace => {
                state.input().pop();
            }
            KeyCode::Enter if key.modifiers.contains(KeyModifiers::SHIFT) => {
                state.input().push('\n')
            }
            KeyCode::Char(character)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                    && !character.is_control() =>
            {
                state.input().push(character)
            }
            KeyCode::F(8) => {
                self.replay = true;
                self.refresh = true;
                self.settings = InputSettings::Loading;
                if self
                    .terminal_summary_read
                    .as_ref()
                    .is_some_and(|read| read.failed)
                {
                    self.terminal_summary_read = None;
                }
            }
            _ if self.acting || self.awaiting_compaction_snapshot => {}
            KeyCode::F(7) if self.pending.is_some() => return self.pending.clone(),
            KeyCode::F(7) => state.switch_drafts(),
            _ if self.pending.is_some() => self.status = "F7 Retry the unconfirmed request".into(),
            KeyCode::Enter if key.modifiers.is_empty() => return state.enter(session),
            KeyCode::Tab if key.modifiers.is_empty() => return state.queue(session),
            KeyCode::F(2) => return state.checkout(session),
            KeyCode::F(3) => return state.steer(session),
            KeyCode::F(4) => return state.reinsert(session, None),
            KeyCode::F(5) => return state.resume(session),
            KeyCode::F(6) => return state.skip(session),
            _ => {}
        }
        None
    }

    fn complete_path(&mut self, area: Rect, key: KeyEvent) -> bool {
        if screen::picker_height(area, self) == 0 {
            return false;
        }
        let state = &mut self.state;
        self.file_picker.key(key, |start, path| {
            let draft = state.input();
            draft.truncate(start);
            draft.push_str(&inserted_path(path));
            draft.push(' ');
        })
    }

    fn send(&mut self, session: &Session, jobs: &Jobs, mut request: Mutation, retry: bool) {
        if !retry && let Err(error) = self.settings.apply(&mut request) {
            self.state.refused(request);
            self.status = explain(&error);
            return;
        }
        self.acting = true;
        self.status = "Confirming request…".into();
        self.pending = Some(request.clone());
        let session = session.clone();
        jobs.push(
            async move { Completed::Mutation(session.act(&request, retry).await) }.boxed_local(),
        );
    }
}

async fn read_terminal_summary(
    mut lookup: impl AsyncFnMut() -> Result<Option<TurnSummary>>,
) -> Result<Option<TurnSummary>> {
    match lookup().await {
        Err(_) => {
            tokio::time::sleep(Duration::from_millis(300)).await;
            lookup().await
        }
        result => result,
    }
}

async fn interact(
    mut session: Session,
    mut updates: mpsc::Receiver<SessionNotification>,
    receipt: Option<String>,
) -> Result<Exit> {
    let mut app = App {
        chats: chats::Navigation::new(session.coordination, session.side_chats),
        refresh: true,
        replay: true,
        archived: session.archived,
        chat_title: session.title.clone(),
        ..App::default()
    };
    if let Some(id) = receipt {
        app.status = match session.receipt(&id).await? {
            Some(result) => format!("Recovered {} for {}", result.action, result.input_id),
            None => "The host has no committed receipt for that request".into(),
        };
    }
    let mut screen = Screen::enter().map_err(io_failure)?;
    let mut keys = EventStream::new().filter(|event| {
        std::future::ready(!matches!(event, Ok(Event::Mouse(mouse)) if !matches!(mouse.kind, MouseEventKind::Down(MouseButton::Left) | MouseEventKind::ScrollUp | MouseEventKind::ScrollDown)))
    });
    let mut jobs = Jobs::new();
    let mut tick = tokio::time::interval(Duration::from_millis(300));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let disconnected = loop {
        app.schedule(&session, &jobs);
        let area = screen.draw(&session, &app).map_err(io_failure)?;
        tokio::select! {
            event = updates.recv() => {
                let Some(event) = event else { break true };
                if event.session_id.0.as_ref() == session.id { app.note(event); }
            }
            done = jobs.next(), if !jobs.is_empty() => {
                // ACP delivers replay frames ahead of their response, but
                // the SDK callback and this event loop use separate queues.
                // Apply all frames already observed before installing it.
                for _ in 0..updates.len() {
                    let Ok(event) = updates.try_recv() else { break };
                    if event.session_id.0.as_ref() == session.id { app.note(event); }
                }
                match done {
                    Some(Completed::Navigation(result))=>app.navigated(&mut session,&mut jobs,result),
                    Some(done)=>app.completed(done),
                    None=>{}
                }
            }
            key = keys.next() => {
                match key {
                    Some(Ok(Event::Key(key))) => {
                        if key.kind != KeyEventKind::Release && key.code == KeyCode::Char('c')
                            && key.modifiers.contains(KeyModifiers::CONTROL)
                        {
                            break false;
                        }
                        if !app.navigate(&session,&jobs,key) && let Some(request) = app.key(&session.id, area, key) {
                            app.send(&session, &jobs, request, key.code == KeyCode::F(7));
                        }
                    }
                    Some(Ok(Event::Mouse(mouse))) if mouse.modifiers.is_empty() => match mouse.kind {
                        MouseEventKind::Down(MouseButton::Left) => {
                            if let Some(link) = screen.link_at(mouse.column, mouse.row) {
                                app.open_link(&session, &jobs, link);
                            }
                        }
                        MouseEventKind::ScrollUp => app.state.scroll = app.state.scroll.saturating_add(3),
                        MouseEventKind::ScrollDown => app.state.scroll = app.state.scroll.saturating_sub(3),
                        _ => {}
                    },
                    Some(Ok(Event::Paste(text))) if app.chats.visible() => app.chats.paste(&text),
                    Some(Ok(Event::Paste(text))) if app.state.approval.is_none() => app.state.input().push_str(&printable(&text)),
                    Some(Err(error)) => return Err(io_failure(error)),
                    None => break false,
                    _ => {}
                }
            }
            _ = tick.tick() => {
                app.chats.observe_catalog(&session, &jobs);
                app.refresh |= app.awaiting_compaction_snapshot || app.state.snapshot.as_ref().is_none_or(|view|
                    view.current.is_some() || view.queue_checkout.is_some() || !view.queue.is_empty());
            }
            _ = session.closed() => break true,
        }
    };
    Ok(Exit {
        session: session.parent.unwrap_or(session.id),
        pending: app.pending,
        disconnected,
    })
}

fn explain(error: &Error) -> String {
    error
        .data
        .as_ref()
        .and_then(Value::as_str)
        .unwrap_or(&error.message)
        .to_owned()
}

fn io_failure(error: io::Error) -> Error {
    failure(error.to_string())
}

fn printable(text: &str) -> String {
    text.chars()
        .filter(|character| !character.is_control() || *character == '\n')
        .collect()
}
