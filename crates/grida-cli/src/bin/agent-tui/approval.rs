//! GRIDA-SEC-004 — the terminal can decide one exact delivery. Do not reuse
//! this UI for filesystem or command approvals with different display needs.
use crate::{
    protocol::{Mutation, Turn, request_id},
    transcript::one_line,
};
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use grida_agent::{host::Approvals, permissions::ApprovalEffect};
use ratatui::{
    Frame,
    layout::{Constraint, Layout},
    widgets::{Block, Borders, Paragraph, Wrap},
};
use serde_json::json;

#[derive(Debug)]
pub struct Approval {
    pub wait: String,
    pub turn: String,
    control: u64,
    lines: Vec<String>,
    pub scroll: u16,
}

impl Approval {
    pub fn from_list(list: Approvals) -> Option<Self> {
        for pending in list.approvals {
            if pending.reviewing
                || pending.review_failure.is_some()
                || pending.request.session != list.session_id
                || pending.request.turn != list.turn_id
            {
                continue;
            }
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
            } = pending.request.effect
            else {
                continue;
            };
            let mut lines = match (tool.as_str(), thread_id, owner_id, title, speed) {
                ("create_thread", None, None, title, speed) => {
                    let mut details =
                        vec!["Create a saved chat and send its first message?".into()];
                    if let Some(label) = title {
                        details.push(format!("Title  {}", quoted(&label)));
                    }
                    if let Some(speed) = speed {
                        details.push(format!("Speed  {}", json!(speed)));
                    }
                    details
                }
                ("send_message_to_thread", Some(id), owner, None, None) => {
                    let mut details = vec![
                        "Send this message and start or steer the other chat?".into(),
                        format!("Chat ID  {}", id.as_str()),
                    ];
                    if let Some(owner) = owner {
                        details.push(format!("Owner  {}", owner.as_str()));
                    }
                    details
                }
                _ => continue,
            };
            lines.push(format!("Working directory  {}", quoted(cwd.to_str()?)));
            if let Some(model) = model {
                lines.push(format!("Model  {}", model.as_str()));
            }
            if let Some(effort) = reasoning_effort {
                lines.push(format!("Reasoning  {}", json!(effort)));
            }
            lines.push(String::new());
            lines.push("Message".into());
            lines.push(quoted(&message));
            return Some(Self {
                wait: pending.wait_id.as_str().into(),
                turn: list.turn_id.as_str().into(),
                control: list.control_revision.0,
                lines,
                scroll: 0,
            });
        }
        None
    }

    pub fn matches(&self, turn: &Turn) -> bool {
        turn.turn_id == self.turn
            && turn.control_revision == self.control
            && turn.input_needed
            && !turn.cancelled
            && !turn.paused
    }

    pub fn key(&mut self, key: KeyEvent, session: &str, revision: u64) -> Option<Mutation> {
        match key.code {
            KeyCode::PageDown => self.scroll = self.scroll.saturating_add(6),
            KeyCode::Down => self.scroll = self.scroll.saturating_add(1),
            KeyCode::PageUp => self.scroll = self.scroll.saturating_sub(6),
            KeyCode::Up => self.scroll = self.scroll.saturating_sub(1),
            KeyCode::Home => self.scroll = 0,
            KeyCode::End => self.scroll = u16::MAX,
            KeyCode::Char(c @ ('y' | 'n'))
                if key.kind == KeyEventKind::Press && key.modifiers == KeyModifiers::CONTROL =>
            {
                let id = request_id();
                let decision = if c == 'y' { "approve_once" } else { "decline" };
                let params = json!({"sessionId":session,"turnId":self.turn,"waitId":self.wait,"requestId":id,
                    "expectedSessionRevision":revision,"expectedControlRevision":self.control,"decision":decision});
                return Some(Mutation {
                    id,
                    method: "answer-approval",
                    params,
                    queue_action: None,
                    draft: None,
                });
            }
            _ => {}
        }
        None
    }

    pub fn render(&self, frame: &mut Frame<'_>, session: &str) {
        let [body, foot] =
            Layout::vertical([Constraint::Min(1), Constraint::Length(2)]).areas(frame.area());
        let text = Paragraph::new(self.lines.join("\n"))
            .block(
                Block::default()
                    .title(format!(" Review chat delivery · {} ", one_line(session)))
                    .borders(Borders::ALL),
            )
            .wrap(Wrap { trim: false });
        let end = u16::try_from(
            text.line_count(body.width)
                .saturating_sub(body.height.into()),
        )
        .unwrap_or(u16::MAX);
        frame.render_widget(text.scroll((self.scroll.min(end), 0)), body);
        frame.render_widget(
            Paragraph::new("Ctrl+Y Allow once · Ctrl+N Decline\n↑/↓ Read · F9 Chats · Ctrl+C Quit"),
            foot,
        );
    }
}

fn quoted(s: &str) -> String {
    one_line(&json!(s).to_string())
}
