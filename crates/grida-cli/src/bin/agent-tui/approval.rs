//! GRIDA-SEC-004 — decisions use the attached turn's exact, inspectable pending action.

use crate::protocol::{Mutation, Snapshot, request_id};
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use grida_agent::{
    command::CommandAccess,
    host::{ApprovalReviewFailure, Approvals},
    permissions::{ApprovalEffect, ApprovalRequest, CommandRetryNetwork, SavedChatLifecycleAction},
};
use ratatui::{
    Frame,
    buffer::CellWidth,
    layout::{Constraint, Layout, Rect},
    style::{Modifier, Style},
    text::Span,
    widgets::{Paragraph, Wrap},
};
use serde_json::json;
use std::{fmt::Write as _, path::Path};
use unicode_general_category::{GeneralCategory, get_general_category};

#[derive(Debug)]
pub struct Approval {
    session: String,
    wait: String,
    turn: String,
    control: u64,
    reason: String,
    status: Option<&'static str>,
    allow: bool,
    deletion: bool,
    details: Vec<String>,
    scroll: usize,
}

impl Approval {
    pub fn from_list(list: Approvals) -> Option<Self> {
        list.approvals.into_iter().find_map(|pending| {
            if pending.reviewing
                || pending.request.session != list.session_id
                || pending.request.turn != list.turn_id
            {
                return None;
            }
            let (reason, details, allow) = match pending.request.effect {
                ApprovalEffect::ChatDelivery { .. } => {
                    let (reason, details) = delivery_details(&pending.request)?;
                    (reason, details, true)
                }
                ApprovalEffect::SavedChatLifecycle { .. } => {
                    let (reason, details) = lifecycle_details(&pending.request)?;
                    (reason, details, true)
                }
                ApprovalEffect::Command { .. } | ApprovalEffect::EscalatedCommand { .. } => {
                    if let Some((reason, details)) = command_details(&pending.request) {
                        (reason, details, true)
                    } else {
                        let (reason, details) = incomplete_command(&pending.request)?;
                        (reason, details, false)
                    }
                }
                _ => return None,
            };
            let status = match pending.review_failure {
                Some(ApprovalReviewFailure::NeedsHuman) => {
                    Some("Automatic review needs your decision.")
                }
                Some(ApprovalReviewFailure::TimedOut) => Some("Automatic review timed out."),
                Some(ApprovalReviewFailure::Interrupted) => {
                    Some("Automatic review was interrupted.")
                }
                Some(ApprovalReviewFailure::Unavailable) => {
                    Some("Automatic review was unavailable.")
                }
                Some(ApprovalReviewFailure::InvalidReply) => {
                    Some("Automatic review returned no valid decision.")
                }
                None if pending.review_handoff => Some("Automatic review needs your decision."),
                None => None,
            };
            Some(Self {
                session: list.session_id.as_str().into(),
                wait: pending.wait_id.as_str().into(),
                turn: list.turn_id.as_str().into(),
                control: list.control_revision.0,
                reason,
                status,
                allow,
                deletion: matches!(
                    pending.request.effect,
                    ApprovalEffect::SavedChatLifecycle {
                        action: SavedChatLifecycleAction::Delete { .. },
                        ..
                    }
                ),
                details,
                scroll: 0,
            })
        })
    }

    pub fn matches(&self, session: &str, snapshot: &Snapshot) -> bool {
        self.session == session
            && snapshot.session_id == session
            && snapshot.current.as_ref().is_some_and(|turn| {
                turn.turn_id == self.turn
                    && turn.control_revision == self.control
                    && turn.input_needed
                    && !turn.cancelled
                    && !turn.paused
                    && matches!(turn.disposition.as_str(), "running" | "suspended")
            })
    }

    pub fn keep_scroll_from(&mut self, previous: &Self) {
        if self.session == previous.session
            && self.turn == previous.turn
            && self.wait == previous.wait
            && self.control == previous.control
        {
            self.scroll = previous.scroll;
        }
    }

    pub fn answered_by(&self, action: &Mutation) -> bool {
        action.method == "answer-approval"
            && action.params["sessionId"] == self.session
            && action.params["turnId"] == self.turn
            && action.params["waitId"] == self.wait
            && action.params["expectedControlRevision"] == self.control
    }

    pub fn key(&mut self, key: KeyEvent, area: Rect, revision: u64) -> Option<Mutation> {
        let (body, _, _) = layout(area, self.allow, self.deletion)?;
        let rows = usize::from(body.height);
        match key {
            KeyEvent {
                code: KeyCode::Char(c @ ('y' | 'n')),
                kind: KeyEventKind::Press,
                modifiers: KeyModifiers::CONTROL,
                ..
            } if c == 'n' || self.allow => {
                let id = request_id();
                let decision = if c == 'y' { "approve_once" } else { "decline" };
                let params = json!({
                    "sessionId": self.session, "turnId": self.turn, "waitId": self.wait, "requestId": id,
                    "expectedSessionRevision": revision, "expectedControlRevision": self.control, "decision": decision
                });
                return Some(Mutation {
                    id,
                    method: "answer-approval",
                    params,
                    queue_action: None,
                    draft: None,
                });
            }
            KeyEvent {
                kind: KeyEventKind::Press | KeyEventKind::Repeat,
                modifiers: KeyModifiers::NONE,
                ..
            } => {
                let end = self.lines(body.width).len().saturating_sub(rows);
                let current = self.scroll.min(end);
                self.scroll = match key.code {
                    KeyCode::PageDown => (current + rows).min(end),
                    KeyCode::Down => (current + 1).min(end),
                    KeyCode::PageUp => current.saturating_sub(rows),
                    KeyCode::Up => current.saturating_sub(1),
                    KeyCode::Home => 0,
                    KeyCode::End => end,
                    _ => current,
                };
            }
            _ => {}
        }
        None
    }

    pub fn render(&self, frame: &mut Frame<'_>) {
        let area = frame.area();
        let Some((body, footer, keys)) = layout(area, self.allow, self.deletion) else {
            frame.render_widget(
                Paragraph::new("Resize to review").wrap(Wrap { trim: true }),
                area,
            );
            return;
        };
        let lines = self.lines(body.width);
        let rows = usize::from(body.height);
        let first = self.scroll.min(lines.len().saturating_sub(rows));
        let last = (first + rows).min(lines.len());
        for (i, (text, style)) in lines[first..last].iter().enumerate() {
            let row = Rect::new(body.x, body.y + i as u16, body.width, 1);
            frame.render_widget(Paragraph::new(*text).style(*style), row);
        }
        frame.render_widget(Paragraph::new(keys), footer);
    }

    fn lines(&self, width: u16) -> Vec<(&str, Style)> {
        let mut result = Vec::new();
        wrap(
            &self.reason,
            width,
            Style::new().add_modifier(Modifier::BOLD),
            &mut result,
        );
        if let Some(status) = self.status {
            wrap(status, width, Style::default(), &mut result);
        }
        result.push(("", Style::default()));
        for line in &self.details {
            wrap(line, width, Style::default(), &mut result);
        }
        result
    }
}

fn layout(area: Rect, allow: bool, deletion: bool) -> Option<(Rect, Rect, &'static str)> {
    let (height, keys) = match (area.width, allow, deletion) {
        (0..=16, _, _) => return None,
        (_, false, _) => (2, "Ctrl+N Decline\n↑/↓ PgUp/PgDn"),
        (17..=25, true, true) => (
            4,
            "Ctrl+Y Permanently\ndelete\nCtrl+N Decline\n↑/↓ PgUp/PgDn",
        ),
        (26..=47, true, true) => (
            3,
            "Ctrl+Y Permanently delete\nCtrl+N Decline\n↑/↓ PgUp/PgDn",
        ),
        (_, true, true) => (
            2,
            "Ctrl+Y Permanently delete · Ctrl+N Decline\n↑/↓ PgUp/PgDn · Home/End",
        ),
        (17..=33, true, false) => (3, "Ctrl+Y Allow once\nCtrl+N Decline\n↑/↓ PgUp/PgDn"),
        (_, true, false) => (
            2,
            "Ctrl+Y Allow once · Ctrl+N Decline\n↑/↓ PgUp/PgDn · Home/End",
        ),
    };
    if area.height <= height {
        return None;
    }
    let [body, footer] =
        Layout::vertical([Constraint::Min(1), Constraint::Length(height)]).areas(area);
    Some((body, footer, keys))
}

fn lifecycle_details(request: &ApprovalRequest) -> Option<(String, Vec<String>)> {
    let ApprovalEffect::SavedChatLifecycle {
        tool,
        cwd,
        thread_id,
        title,
        action,
        ..
    } = &request.effect
    else {
        return None;
    };
    if !absolute(&request.root) || !absolute(cwd) {
        return None;
    }
    let mut details = vec![
        format!(
            "Chat  {}",
            quoted(title.as_deref().unwrap_or("Untitled chat"))
        ),
        format!("Chat ID  {}", quoted(thread_id.as_str())),
        format!("Working directory  {}", quoted(cwd.to_str()?)),
    ];
    let reason = match (tool.as_str(), action) {
        ("set_thread_title", SavedChatLifecycleAction::Rename { title }) => {
            details.push(format!("New title  {}", quoted(title)));
            "Rename this saved chat?"
        }
        ("archive_thread", SavedChatLifecycleAction::Archive { if_idle: true }) => {
            "Archive this chat if it and its owned work are idle?"
        }
        ("archive_thread", SavedChatLifecycleAction::Archive { if_idle: false }) => {
            "Archive this chat and stop its owned work?"
        }
        ("unarchive_thread", SavedChatLifecycleAction::Restore) => {
            "Restore this chat and its archived spawned chats?"
        }
        ("fork_thread", SavedChatLifecycleAction::Fork) => "Fork this chat's completed history?",
        ("delete_thread", SavedChatLifecycleAction::Delete { owned_children, .. })
            if *thread_id != request.session =>
        {
            details.push(format!("Owned spawned chats  {owned_children}"));
            details.push("This permanently removes the chat and its owned data. Project files and independent forks stay.".into());
            "Permanently delete this saved chat?"
        }
        _ => return None,
    };
    Some((reason.into(), details))
}

/// Hard-wrap without dropping the spaces at a wrap boundary. The exact values
/// use quoted text so line breaks and terminal controls are visible as escapes.
fn wrap<'a>(text: &'a str, width: u16, style: Style, lines: &mut Vec<(&'a str, Style)>) {
    let span = Span::raw(text);
    let mut first = 0;
    let mut end = 0;
    let mut columns = 0;
    for grapheme in span.styled_graphemes(style) {
        let cells = grapheme.symbol.cell_width();
        if cells > width - columns {
            lines.push((&text[first..end], style));
            first = end;
            columns = 0;
        }
        columns += cells;
        end += grapheme.symbol.len();
    }
    lines.push((&text[first..], style));
}

fn delivery_details(request: &ApprovalRequest) -> Option<(String, Vec<String>)> {
    let ApprovalEffect::ChatDelivery {
        tool,
        cwd,
        thread_id,
        owner_id,
        title,
        message,
        model,
        reasoning_effort,
        speed,
    } = &request.effect
    else {
        return None;
    };
    if !absolute(&request.root) || !absolute(cwd) || message.trim().is_empty() {
        return None;
    }
    let (reason, mut details) = match (tool.as_str(), thread_id, owner_id, title, speed) {
        ("create_thread", None, None, title, speed) => {
            let mut details = Vec::new();
            if let Some(label) = title {
                details.push(format!("Title  {}", quoted(label)));
            }
            if let Some(speed) = speed {
                details.push(format!("Speed  {}", json!(speed)));
            }
            ("Create a saved chat and send this message?", details)
        }
        ("send_message_to_thread", Some(id), owner, None, None) => {
            let mut details = vec![format!("Chat ID  {}", quoted(id.as_str()))];
            if let Some(owner) = owner {
                details.push(format!("Owner  {}", quoted(owner.as_str())));
            }
            (
                "Send this message to the other chat? It can start or steer its work.",
                details,
            )
        }
        _ => return None,
    };
    details.push(format!("Working directory  {}", quoted(cwd.to_str()?)));
    if let Some(model) = model {
        details.push(format!("Model  {}", quoted(model.as_str())));
    }
    if let Some(effort) = reasoning_effort {
        details.push(format!("Reasoning  {}", json!(effort)));
    }
    details.push(String::new());
    details.push("Message".into());
    details.push(quoted(message));
    Some((reason.into(), details))
}

fn command_details(request: &ApprovalRequest) -> Option<(String, Vec<String>)> {
    let (command, cwd, executable, environment, fs, access, reason, network, process, vcs_write) =
        match &request.effect {
            ApprovalEffect::Command {
                access,
                command,
                terminal,
                finite,
                managed_network,
                filesystem: Some(fs),
                cwd,
                executable,
                environment_names,
                network,
            } if !(*finite && (*terminal || *managed_network)) => {
                let (reason, network) = match network {
                    Some(destination) => {
                        if destination.validate().is_err()
                            || *managed_network != request.launch_scope.is_some()
                            || (!managed_network && !finite)
                        {
                            return None;
                        }
                        let scope = if *managed_network {
                            "this process can reconnect to this destination"
                        } else {
                            "one outbound connection"
                        };
                        (
                            "The agent is asking to let this command connect to a network destination.",
                            format!(
                                "{} port {} ({scope})",
                                quoted(&destination.host),
                                destination.port
                            ),
                        )
                    }
                    None if request.launch_scope.is_some() => return None,
                    None if *managed_network => (
                        "The agent is asking to run a command that can request network access.",
                        "Outbound destinations require separate approval.".into(),
                    ),
                    None => (
                        "The agent is asking to run this command in the sandbox.",
                        "Denied".into(),
                    ),
                };
                let process = if *finite {
                    "Finite command, without terminal input"
                } else if *terminal {
                    "Can accept terminal input and keep running after this turn"
                } else {
                    "Can keep running after this turn, without terminal input"
                };
                (
                    command,
                    cwd,
                    executable,
                    environment_names,
                    fs,
                    *access,
                    reason.into(),
                    network,
                    process,
                    false,
                )
            }
            ApprovalEffect::EscalatedCommand {
                command,
                justification,
                cwd,
                executable,
                environment_names,
                filesystem: Some(fs),
                access: Some(access),
                network: Some(network),
                listen_port,
            } if request.launch_scope.is_none() => {
                let (fallback, network_label) = match (network, listen_port) {
                    (CommandRetryNetwork::Denied, None) => (
                        if *access == CommandAccess::ReadWrite {
                            "The agent is asking to run a command with additional file access."
                        } else {
                            "The agent is asking to run this command in the sandbox."
                        },
                        "Denied".into(),
                    ),
                    (CommandRetryNetwork::Managed, None) => (
                        "The agent is asking to run a command that can request network access.",
                        "Outbound destinations require separate approval.".into(),
                    ),
                    (CommandRetryNetwork::Listen, Some(port)) => (
                        "The agent is asking to run a command that listens for connections.",
                        format!(
                            "Incoming TCP on port {port}. The command chooses the listen address. It can connect to loopback on that port."
                        ),
                    ),
                    _ => return None,
                };
                let reason = if justification.trim().is_empty() {
                    fallback.into()
                } else {
                    safe_text(justification.trim(), false)
                };
                if Some(fs.resolved_cwd.as_str()) != cwd.to_str()
                    || Some(fs.resolved_executable.as_str()) != executable.to_str()
                {
                    return None;
                }
                (
                    command,
                    cwd,
                    executable,
                    environment_names,
                    fs,
                    *access,
                    reason,
                    network_label,
                    "Can keep running after this turn, without terminal input",
                    *access == CommandAccess::ReadWrite && *network == CommandRetryNetwork::Denied,
                )
            }
            _ => return None,
        };
    if command.trim().is_empty()
        || command.contains('\0')
        || !absolute(&request.root)
        || !absolute(cwd)
        || !absolute(executable)
        || !absolute(Path::new(&fs.resolved_cwd))
        || !absolute(Path::new(&fs.resolved_executable))
        || (access == CommandAccess::Read && !fs.write_roots.is_empty())
        || fs
            .read_roots
            .iter()
            .chain(&fs.write_roots)
            .chain(&fs.runtime_roots)
            .any(|root| !absolute(Path::new(root)))
        || environment
            .iter()
            .any(|name| name.is_empty() || name.contains(['=', '\0']))
    {
        return None;
    }
    let access = match access {
        CommandAccess::Read => "Read",
        CommandAccess::ReadWrite => "Read and write",
    };
    let mut details = vec![
        "Command".into(),
        quoted(command),
        format!("Shell  {}", quoted(executable.to_str()?)),
    ];
    if Some(fs.resolved_executable.as_str()) != executable.to_str() {
        details.push(format!(
            "Resolved shell  {}",
            quoted(&fs.resolved_executable)
        ));
    }
    details.push(format!("Working directory  {}", quoted(cwd.to_str()?)));
    if Some(fs.resolved_cwd.as_str()) != cwd.to_str() {
        details.push(format!(
            "Resolved working directory  {}",
            quoted(&fs.resolved_cwd)
        ));
    }
    details.extend([
        format!("Project root  {}", quoted(request.root.to_str()?)),
        format!("Access  {access}"),
        format!("Network  {network}"),
        format!("Process  {process}"),
        if fs.disk_read {
            "Disk reads outside protected locations".into()
        } else {
            "Reads limited to granted folders and runtime paths".into()
        },
    ]);
    if vcs_write {
        details.push("Can change version-control metadata in the project".into());
    }
    if fs.private_temp_write {
        details.push("Can write private temporary files".into());
    }
    details.push("Protected locations are restricted".into());
    for (label, values) in [
        ("Read folders", &fs.read_roots),
        ("Writable folders", &fs.write_roots),
        ("Runtime paths", &fs.runtime_roots),
        ("Environment names", environment),
    ] {
        if values.is_empty() {
            details.push(format!("{label}  None"));
        } else {
            details.push(label.into());
            details.extend(values.iter().map(|value| format!("  {}", quoted(value))));
        }
    }
    Some((reason, details))
}

// Retained commands can be missing the newer facts needed to inspect their scope.
// The user can still decline that exact wait.
fn incomplete_command(request: &ApprovalRequest) -> Option<(String, Vec<String>)> {
    let (command, cwd, executable, reason) = match &request.effect {
        ApprovalEffect::Command {
            command,
            cwd,
            executable,
            filesystem: None,
            ..
        } => (command, cwd, executable, ""),
        ApprovalEffect::EscalatedCommand {
            command,
            cwd,
            executable,
            justification,
            filesystem,
            access,
            network,
            ..
        } if filesystem.is_none() || access.is_none() || network.is_none() => {
            (command, cwd, executable, justification.as_str())
        }
        _ => return None,
    };
    if command.trim().is_empty()
        || command.contains('\0')
        || !absolute(&request.root)
        || !absolute(cwd)
        || !absolute(executable)
    {
        return None;
    }
    let reason = if reason.trim().is_empty() {
        "The agent is asking for permission to run a command.".into()
    } else {
        safe_text(reason.trim(), false)
    };
    Some((
        reason,
        vec![
            "The complete permission scope is unavailable.".into(),
            "Command".into(),
            quoted(command),
            format!("Shell  {}", quoted(executable.to_str()?)),
            format!("Working directory  {}", quoted(cwd.to_str()?)),
        ],
    ))
}

fn absolute(path: &Path) -> bool {
    path.is_absolute() && path.to_str().is_some_and(|text| !text.contains('\0'))
}

pub(super) fn quoted(text: &str) -> String {
    safe_text(&json!(text).to_string(), true)
}

fn safe_text(text: &str, exact: bool) -> String {
    let mut display = String::with_capacity(text.len());
    for c in text.chars() {
        let category = get_general_category(c);
        if matches!(
            category,
            GeneralCategory::Control
                | GeneralCategory::Format
                | GeneralCategory::LineSeparator
                | GeneralCategory::ParagraphSeparator
        ) || (exact
            && matches!(
                category,
                GeneralCategory::EnclosingMark
                    | GeneralCategory::NonspacingMark
                    | GeneralCategory::SpacingMark
            ))
        {
            escape(c, &mut display);
        } else {
            display.push(c);
        }
    }
    // Zero-width symbols may be discarded by the terminal. Unusually wide
    // clusters (such as a base with many spacing marks) cannot fit every pane.
    let span = Span::raw(display.as_str());
    let mut visible = String::with_capacity(display.len());
    for grapheme in span.styled_graphemes(Style::default()) {
        if !(1..=16).contains(&grapheme.symbol.cell_width()) {
            for c in grapheme.symbol.chars() {
                escape(c, &mut visible);
            }
        } else {
            visible.push_str(grapheme.symbol);
        }
    }
    visible
}

fn escape(c: char, output: &mut String) {
    for unit in c.encode_utf16(&mut [0; 2]) {
        let _ = write!(output, "\\u{unit:04x}");
    }
}
