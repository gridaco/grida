//! GRIDA-SEC-004 — one connection, independent drafts. Titles grant no access.
use super::*;
use crate::transcript::one_line;
use crate::transcript_links::{Link, Links};
use ratatui::{
    Frame,
    layout::{Constraint, Layout},
    widgets::{Block, Borders, Paragraph, Wrap},
};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Navigation {
    offered: bool,
    side_chats: bool,
    parked: BTreeMap<(PathBuf, String), (Session, State)>,
    picker: Option<Picker>,
    confirm_close: bool,
    busy: bool,
    side_key: Option<String>,
    pub side: bool,
}

#[derive(Default, Clone)]
struct Picker {
    root: usize,
    archived: bool,
    cursors: Vec<String>,
    next: Option<String>,
    selected: usize,
    rows: Vec<Row>,
    links: bool,
}

#[derive(Clone)]
struct Row {
    id: String,
    detail: String,
    owner: Option<String>,
    directory: Option<PathBuf>,
    side: bool,
}

pub enum Change {
    Listed { root: usize, page: Value },
    Switch(Box<Session>),
    Closed(Box<Session>),
}

impl From<Link> for Row {
    fn from(link: Link) -> Self {
        let cwd = one_line(&link.cwd.display().to_string());
        Self {
            id: link.id,
            detail: if link.title.is_empty() {
                cwd
            } else {
                format!("{} · {cwd}", link.title)
            },
            directory: Some(link.cwd),
            owner: Some(link.owner),
            side: false,
        }
    }
}

impl Navigation {
    pub fn new(offered: bool, side_chats: bool) -> Self {
        Self {
            offered,
            side_chats,
            ..Self::default()
        }
    }

    pub fn shortcuts(&self) -> &'static str {
        match (self.offered, self.side_chats, self.side) {
            (false, _, _) => "",
            (true, false, _) => "F9 Chats",
            (true, true, false) => "F9 Chats · F10 Side chat",
            (true, true, true) => "F9 Chats · F10 Main · /close Discard",
        }
    }

    pub fn visible(&self) -> bool {
        self.picker.is_some() || self.confirm_close || self.busy
    }

    fn show_links(&mut self, links: Links) {
        self.picker = Some(Picker {
            rows: links.entries.into_iter().map(Row::from).collect(),
            links: true,
            ..Picker::default()
        });
    }

    fn list(&mut self, session: &Session, jobs: &Jobs) {
        let Some(picker) = self.picker.as_mut() else {
            return;
        };
        let cwd = session.roots[picker.root].clone();
        let root = picker.root;
        let archived = picker.archived;
        let cursor = picker.cursors.last().cloned();
        picker.rows.clear();
        picker.next = None;
        picker.selected = 0;
        if !archived && cursor.is_none() {
            for ((root, id), (side, _)) in &self.parked {
                if root == &cwd
                    && let Some(parent) = &side.parent
                {
                    picker.rows.push(Row {
                        id: id.clone(),
                        detail: format!("Temporary side of [{parent}]"),
                        owner: None,
                        directory: None,
                        side: true,
                    });
                }
            }
        }
        self.begin(jobs, session.clone(), async move |source| {
            let page = source.list_chats(&cwd, archived, cursor.as_deref()).await?;
            Ok(Change::Listed { root, page })
        });
    }

    fn begin<F>(&mut self, jobs: &Jobs, session: Session, run: F)
    where
        F: AsyncFnOnce(Session) -> Result<Change> + 'static,
    {
        self.busy = true;
        jobs.push(async move { Completed::Navigation(run(session).await) }.boxed_local());
    }

    fn switch(&mut self, session: &Session, jobs: &Jobs, cwd: PathBuf, row: Row) {
        if row.side {
            if let Some((side, _)) = self.parked.get(&(cwd, row.id)) {
                self.begin(jobs, side.clone(), async |target| {
                    Ok(Change::Switch(Box::new(target)))
                });
            }
            return;
        }
        let cwd = row.directory.unwrap_or(cwd);
        self.begin(jobs, session.clone(), async move |source| {
            source
                .open_saved(cwd, row.id, row.owner)
                .await
                .map(|opened| Change::Switch(Box::new(opened)))
        });
    }

    fn parent(&mut self, session: &Session, jobs: &Jobs, discard: bool) {
        let Some(parent) = session.parent.clone() else {
            return;
        };
        self.begin(jobs, session.clone(), async move |side| {
            let saved = side
                .open_saved(side.workspace().to_owned(), parent, None)
                .await?;
            if discard {
                side.discard_side().await?;
                Ok(Change::Closed(Box::new(saved)))
            } else {
                Ok(Change::Switch(Box::new(saved)))
            }
        });
    }

    fn start_side(&mut self, session: &Session, jobs: &Jobs) {
        let key = self.side_key.get_or_insert_with(request_id).clone();
        self.begin(jobs, session.clone(), async move |source| {
            source
                .start_side(key)
                .await
                .map(|opened| Change::Switch(Box::new(opened)))
        });
    }

    fn create(&mut self, session: &Session, jobs: &Jobs) {
        let cwd = self.picker.as_ref().map_or_else(
            || session.workspace().to_owned(),
            |p| session.roots[p.root].clone(),
        );
        self.begin(jobs, session.clone(), async move |source| {
            source
                .new_chat(cwd)
                .await
                .map(|opened| Change::Switch(Box::new(opened)))
        })
    }

    fn show(&mut self, session: &Session, jobs: &Jobs) {
        self.picker = Some(Picker {
            root: session
                .roots
                .iter()
                .position(|p| p == session.workspace())
                .unwrap_or(0),
            ..Picker::default()
        });
        self.list(session, jobs);
    }

    fn picker_key(&mut self, session: &Session, jobs: &Jobs, code: KeyCode) {
        let Some(picker) = self.picker.as_mut() else {
            return;
        };
        match code {
            KeyCode::Esc | KeyCode::F(9) => self.picker = None,
            KeyCode::F(1) if picker.links => self.picker = None,
            _ if picker.links && !matches!(code, KeyCode::Up | KeyCode::Down | KeyCode::Enter) => {}
            KeyCode::Up => picker.selected = picker.selected.saturating_sub(1),
            KeyCode::Down => {
                picker.selected = (picker.selected + 1).min(picker.rows.len().saturating_sub(1))
            }
            KeyCode::Char('s') if session.parent.is_none() => self.start_side(session, jobs),
            KeyCode::Char('m') => self.parent(session, jobs, false),
            KeyCode::Char('n') => self.create(session, jobs),
            KeyCode::Char('c') if session.parent.is_some() => self.confirm_close = true,
            KeyCode::Tab => {
                picker.root = (picker.root + 1) % session.roots.len();
                picker.cursors.clear();
                self.list(session, jobs);
            }
            KeyCode::Char('a') => {
                picker.archived = !picker.archived;
                picker.cursors.clear();
                self.list(session, jobs);
            }
            KeyCode::Right => {
                if let Some(cursor) = picker.next.take() {
                    picker.cursors.push(cursor);
                    self.list(session, jobs);
                }
            }
            KeyCode::Left => {
                if picker.cursors.pop().is_some() {
                    self.list(session, jobs);
                }
            }
            KeyCode::F(8) => self.list(session, jobs),
            KeyCode::Enter => {
                if let Some(row) = picker.rows.get(picker.selected).cloned() {
                    let cwd = session.roots[picker.root].clone();
                    self.switch(session, jobs, cwd, row);
                }
            }
            _ => {}
        }
    }

    pub fn render(&self, frame: &mut Frame<'_>, status: &str) {
        let [body, footer] =
            Layout::vertical([Constraint::Min(1), Constraint::Length(4)]).areas(frame.area());
        if self.confirm_close {
            let message = "Discard this temporary side chat, its draft and any running work?\nThis does not send a message to Main.\n\nY Close side chat · Esc Keep it";
            frame.render_widget(
                Paragraph::new(message)
                    .block(
                        Block::default()
                            .title("Close side chat")
                            .borders(Borders::ALL),
                    )
                    .wrap(Wrap { trim: false }),
                body,
            );
            return;
        }
        let Some(picker) = &self.picker else {
            frame.render_widget(Paragraph::new("Opening chat…"), body);
            return;
        };
        let title = if picker.links {
            "Linked chats"
        } else if picker.archived {
            "Archived chats"
        } else {
            "Chats"
        };
        let start = picker
            .selected
            .saturating_sub(usize::from(body.height.saturating_sub(3)) / 2);
        let mut rows: Vec<_> = picker
            .rows
            .iter()
            .enumerate()
            .skip(start)
            .map(|(i, row)| {
                format!(
                    "{} {}  [{}]",
                    if i == picker.selected { "›" } else { " " },
                    one_line(&row.detail),
                    one_line(&row.id)
                )
            })
            .collect();
        if rows.is_empty() {
            rows.push(
                if self.busy {
                    "Checking chats…"
                } else {
                    "No chats on this page"
                }
                .into(),
            );
        }
        let page = picker.cursors.len() + 1;
        frame.render_widget(
            Paragraph::new(rows.join("\n")).block(
                Block::default()
                    .title(format!(" {title} · {page} "))
                    .borders(Borders::ALL),
            ),
            body,
        );
        let focus = picker
            .rows
            .get(picker.selected)
            .map(|r| one_line(&r.id))
            .unwrap_or_default();
        let special = if self.side {
            " · M Main · C Close side"
        } else if self.side_chats {
            " · S Side chat"
        } else {
            ""
        };
        let note = if self.busy {
            "Checking chats…"
        } else {
            status
        };
        if picker.links {
            frame.render_widget(
                Paragraph::new(format!(
                    "{}\n{}\n↑↓ Select · Enter Open · Esc Back",
                    one_line(note),
                    focus
                )),
                footer,
            );
            return;
        }
        frame.render_widget(Paragraph::new(format!("{}\n{}\n↑↓ Select · Enter Open · ←→ Page · Esc Back\nTab Directory · A Archive filter · N New{special}",one_line(note),focus)),footer);
    }
}

impl App {
    /// A settings read can be discarded on switch. An unconfirmed write
    /// or the required refresh after compaction must stay with its owner.
    pub fn navigation_blocked(&self) -> bool {
        self.pending.is_some() || self.awaiting_compaction_snapshot
    }

    pub fn open_link(&mut self, session: &Session, jobs: &Jobs, link: Link) {
        if self.navigation_blocked() || self.chats.visible() || !session.coordination {
            return;
        }
        self.status.clear();
        self.chats
            .switch(session, jobs, session.workspace().to_owned(), link.into());
    }

    pub fn navigate(&mut self, session: &Session, jobs: &Jobs, key: KeyEvent) -> bool {
        let blocked = self.navigation_blocked();
        let nav = &mut self.chats;
        if nav.busy {
            return true;
        }
        if key.kind != KeyEventKind::Press
            && !(key.kind == KeyEventKind::Repeat
                && matches!(key.code, KeyCode::Up | KeyCode::Down))
        {
            return nav.visible();
        }
        if nav.confirm_close {
            nav.confirm_close = false;
            if key.code == KeyCode::Char('y') && key.modifiers.is_empty() {
                nav.parent(session, jobs, true);
            }
            return true;
        }
        if nav.picker.is_some() {
            if key.modifiers.is_empty() {
                nav.picker_key(session, jobs, key.code);
            }
            return true;
        }
        if key.code == KeyCode::F(1) && key.modifiers.is_empty() && session.coordination {
            if !blocked && self.state.approval.is_none() {
                let links = self.transcript.links(&session.roots, &session.id);
                if links.entries.is_empty() {
                    self.status = "No linked chats in this transcript".into();
                } else {
                    self.status.clear();
                    nav.show_links(links);
                }
            }
            return true;
        }
        let command = if key.code == KeyCode::Enter
            && key.modifiers.is_empty()
            && !self.state.question_focused
            && self.state.approval.is_none()
            && self.state.edit.is_none()
            && self.state.completion_draft().is_some()
        {
            self.state.ordinary.trim()
        } else {
            ""
        };
        let action = match key.code {
            KeyCode::F(9) => "/chats",
            KeyCode::F(10) if nav.side => "/main",
            KeyCode::F(10) => "/side",
            _ => command,
        };
        if !matches!(action, "/chats" | "/side" | "/main" | "/close" | "/new")
            && !action.starts_with("/open ")
        {
            return false;
        }
        if blocked {
            // Preserve the pending receipt or retry instruction.
            return true;
        }
        if !session.coordination {
            self.status = "This host does not offer chat coordination".into();
            return true;
        }
        self.status.clear();
        match action {
            "/chats" => nav.show(session, jobs),
            "/new" => nav.create(session, jobs),
            "/side" => nav.start_side(session, jobs),
            "/main" if nav.side => nav.parent(session, jobs, false),
            "/close" if nav.side => nav.confirm_close = true,
            "/close" | "/main" => self.status = "Already in a saved chat".into(),
            _ => {
                let id = action.trim_start_matches("/open ").trim();
                if agent_kit_core::SessionId::new(id).is_err() {
                    self.status = "Use the full chat ID".into();
                    return true;
                }
                nav.switch(
                    session,
                    jobs,
                    session.workspace().to_owned(),
                    Row {
                        id: id.into(),
                        detail: String::new(),
                        owner: None,
                        directory: None,
                        side: false,
                    },
                );
            }
        }
        if !command.is_empty() {
            self.state.ordinary.clear();
        }
        true
    }

    pub fn navigated(&mut self, session: &mut Session, jobs: &mut Jobs, result: Result<Change>) {
        self.chats.busy = false;
        let discard = matches!(&result, Ok(Change::Closed(_)));
        match result {
            Err(err) => self.status = format!("Couldn’t open chat · {}", explain(&err)),
            Ok(Change::Listed { root, page }) => {
                let Some(p) = self.chats.picker.as_mut() else {
                    return;
                };
                let Some(owner) = page["ownerId"].as_str() else {
                    return;
                };
                if root != p.root || page["archived"] != p.archived {
                    return;
                }
                self.status = one_line(&session.roots[p.root].display().to_string());
                p.next = page["nextCursor"].as_str().map(str::to_owned);
                for entry in page["threads"].as_array().into_iter().flatten() {
                    if let Some(id) = entry["threadId"].as_str() {
                        let title = entry["title"]
                            .as_str()
                            .or_else(|| entry["preview"].as_str())
                            .unwrap_or("Untitled chat");
                        let status = entry["status"].as_str().unwrap_or("unknown");
                        p.rows.push(Row {
                            id: id.into(),
                            owner: Some(owner.into()),
                            directory: None,
                            detail: format!("{title} · {}", crate::transcript::chat_status(status)),
                            side: false,
                        });
                    }
                }
            }
            Ok(Change::Switch(next) | Change::Closed(next)) => {
                // Only reads can be outstanding across a switch. Drop those
                // futures before replacing state. Late frames still carry IDs.
                *jobs = Jobs::new();
                let mut nav = std::mem::take(&mut self.chats);
                nav.picker = None;
                nav.confirm_close = false;
                nav.side_key = None;
                nav.side = next.parent.is_some();
                if !discard {
                    nav.parked.insert(
                        (session.workspace().to_owned(), session.id.clone()),
                        (session.clone(), std::mem::take(&mut self.state)),
                    );
                }
                let mut state = nav
                    .parked
                    .remove(&(next.workspace().to_owned(), next.id.clone()))
                    .map(|(_, state)| state)
                    .unwrap_or_default();
                state.approval = None;
                state.snapshot = None;
                *session = *next;
                *self = App {
                    state,
                    chats: nav,
                    refresh: true,
                    replay: true,
                    ..Default::default()
                };
            }
        }
    }
}
