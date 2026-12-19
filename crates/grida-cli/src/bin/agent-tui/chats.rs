//! GRIDA-SEC-004 — one connection, independent drafts. Titles grant no access.
use super::*;
use crate::saved_chats::{Action, DeleteReview, Entry, Outcome, Target};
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
    lifecycle: bool,
    deletion: bool,
    parked: BTreeMap<(PathBuf, String), (Session, State)>,
    picker: Option<Picker>,
    confirm_close: bool,
    organizer: Option<Organizer>,
    organizer_scroll: u16,
    retired: bool,
    listed_at: Option<std::time::Instant>,
    current_at: Option<std::time::Instant>,
    refreshing_picker: bool,
    refreshing_current: bool,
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
    prefer_current: bool,
}

enum Organizer {
    Actions(Target, Entry),
    RestorePending(Target, Entry),
    Rename(Target, Entry, String),
    Archive(Target, Entry),
    Delete(Target, DeleteReview),
    Outcome {
        lines: Vec<String>,
        scroll: usize,
        view: Option<Target>,
        undo: Option<(Target, Entry, Action)>,
    },
    Retry(Attempt),
}

pub struct Attempt {
    target: Target,
    entry: Entry,
    action: Action,
    request: String,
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
    Listed {
        root: usize,
        cursor: Option<String>,
        page: Value,
        passive: bool,
    },
    Unchanged,
    Current(Result<Entry>),
    Switch(Box<Session>),
    Closed(Box<Session>),
    Manage(Target, Entry),
    RestorePending(Target, Entry),
    ReviewDelete(Target, Result<DeleteReview>),
    Organized(Attempt, Result<Outcome>),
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
        self.picker.is_some()
            || self.organizer.is_some()
            || self.confirm_close
            || self.busy
            || self.retired
    }

    pub fn retired(&self) -> bool {
        self.retired
    }

    pub fn paste(&mut self, value: &str) {
        if let Some(Organizer::Rename(_, _, title)) = &mut self.organizer {
            for ch in value.chars().filter(|ch| !ch.is_control()) {
                if title.len() + ch.len_utf8() > 256 {
                    break;
                }
                title.push(ch);
            }
        }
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
        self.listed_at = Some(std::time::Instant::now());
        self.begin(jobs, session.clone(), async move |source| {
            let page = source.list_chats(&cwd, archived, cursor.as_deref()).await?;
            Ok(Change::Listed {
                root,
                cursor,
                page,
                passive: false,
            })
        });
    }

    pub fn observe_catalog(&mut self, session: &Session, jobs: &Jobs) {
        if session.chat_lifecycle
            && session.parent.is_none()
            && !self.visible()
            && !self.refreshing_current
            && self
                .current_at
                .is_none_or(|at| at.elapsed() >= Duration::from_secs(3))
        {
            self.current_at = Some(std::time::Instant::now());
            self.refreshing_current = true;
            let source = session.clone();
            jobs.push(async move { Completed::Navigation(Ok(Change::Current(source.current_entry().await))) }.boxed_local());
        }
        if !session.chat_lifecycle
            || self.busy
            || self.organizer.is_some()
            || self.refreshing_picker
            || self
                .listed_at
                .is_none_or(|at| at.elapsed() < Duration::from_secs(3))
        {
            return;
        }
        let Some(picker) = self.picker.as_ref().filter(|picker| !picker.links) else {
            return;
        };
        let root = picker.root;
        let cwd = session.roots[root].clone();
        let archived = picker.archived;
        let cursor = picker.cursors.last().cloned();
        let source = session.clone();
        self.listed_at = Some(std::time::Instant::now());
        self.refreshing_picker = true;
        // A passive refresh cannot take over picker input or replace a newer page.
        jobs.push(
            async move {
                let page = source.list_chats(&cwd, archived, cursor.as_deref()).await;
                Completed::Navigation(match page {
                    Ok(page) => Ok(Change::Listed {
                        root,
                        cursor,
                        page,
                        passive: true,
                    }),
                    Err(_) => Ok(Change::Unchanged),
                })
            }
            .boxed_local(),
        );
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
        self.lifecycle = session.chat_lifecycle;
        self.deletion = session.delete_chat;
        self.picker = Some(Picker {
            root: session
                .roots
                .iter()
                .position(|p| p == session.workspace())
                .unwrap_or(0),
            archived: session.archived,
            prefer_current: true,
            ..Picker::default()
        });
        self.list(session, jobs);
    }

    fn manage(&mut self, session: &Session, jobs: &Jobs, target: Target) {
        self.begin(jobs, session.clone(), async move |source| {
            let entry = source.inspect_saved(&target).await?;
            Ok(Change::Manage(target, entry))
        });
    }

    fn offer_pending_restore(&mut self, session: &Session, jobs: &Jobs) {
        self.begin(jobs, session.clone(), async move |source| {
            let cwd = source.workspace().to_owned();
            let row = source.saved_metadata(&cwd, &source.id, None).await?;
            let target = Target {
                cwd,
                owner: row["ownerId"]
                    .as_str()
                    .ok_or_else(|| failure("The chat owner could not be verified"))?
                    .into(),
                id: source.id.clone(),
            };
            let entry = source.inspect_saved(&target).await?;
            Ok(Change::RestorePending(target, entry))
        });
    }

    fn change(
        &mut self,
        session: &Session,
        jobs: &Jobs,
        target: Target,
        entry: Entry,
        action: Action,
    ) {
        self.attempt(
            session,
            jobs,
            Attempt {
                target,
                entry,
                action,
                request: request_id(),
            },
        );
    }

    fn attempt(&mut self, session: &Session, jobs: &Jobs, attempt: Attempt) {
        self.begin(jobs, session.clone(), async move |source| {
            let result = source
                .change_saved(
                    &attempt.target,
                    &attempt.entry,
                    &attempt.action,
                    &attempt.request,
                )
                .await;
            Ok(Change::Organized(attempt, result))
        });
    }

    fn organizer_key(&mut self, session: &Session, jobs: &Jobs, key: KeyEvent) {
        let Some(organizer) = self.organizer.take() else {
            return;
        };
        if key.modifiers.is_empty() && matches!(key.code, KeyCode::Esc) {
            self.organizer_scroll = 0;
            self.list(session, jobs);
            return;
        }
        if matches!(&organizer, Organizer::Archive(..) | Organizer::Delete(..))
            && key.modifiers.is_empty()
        {
            match key.code {
                KeyCode::Up => self.organizer_scroll = self.organizer_scroll.saturating_sub(1),
                KeyCode::Down => self.organizer_scroll = self.organizer_scroll.saturating_add(1),
                _ => {}
            }
        }
        self.organizer = match organizer {
            Organizer::Actions(target, entry) if key.modifiers.is_empty() => match key.code {
                KeyCode::Char('r') => Some(Organizer::Rename(target, entry, String::new())),
                KeyCode::Char('a') if !entry.archived => Some(Organizer::Archive(target, entry)),
                KeyCode::Char('u') if entry.archived => {
                    self.change(session, jobs, target, entry, Action::Restore);
                    None
                }
                KeyCode::Char('f') => {
                    self.change(session, jobs, target, entry, Action::Fork);
                    None
                }
                KeyCode::Char('d') if session.delete_chat => {
                    self.begin(jobs, session.clone(), async move |source| {
                        let review = source.review_deletion(&target, &entry).await;
                        Ok(Change::ReviewDelete(target, review))
                    });
                    None
                }
                _ => Some(Organizer::Actions(target, entry)),
            },
            Organizer::RestorePending(target, entry)
                if key.modifiers.is_empty() && key.code == KeyCode::Char('u') =>
            {
                self.change(session, jobs, target, entry, Action::Restore);
                None
            }
            Organizer::Rename(target, entry, mut draft) => {
                if key.modifiers.is_empty()
                    && key.code == KeyCode::Enter
                    && !draft.trim().is_empty()
                {
                    self.change(session, jobs, target, entry, Action::Rename(draft));
                    return;
                }
                match key.code {
                    KeyCode::Char(ch)
                        if !key
                            .modifiers
                            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                            && !ch.is_control()
                            && draft.len() + ch.len_utf8() <= 256 =>
                    {
                        draft.push(ch)
                    }
                    KeyCode::Backspace if key.modifiers.is_empty() => {
                        draft.pop();
                    }
                    _ => {}
                }
                Some(Organizer::Rename(target, entry, draft))
            }
            Organizer::Archive(target, entry)
                if key.modifiers.is_empty() && key.code == KeyCode::Char('y') =>
            {
                self.change(session, jobs, target, entry, Action::Archive);
                None
            }
            Organizer::Delete(target, review)
                if key.modifiers == KeyModifiers::CONTROL && key.code == KeyCode::Char('y') =>
            {
                self.change(
                    session,
                    jobs,
                    target,
                    review.entry.clone(),
                    Action::Delete(review),
                );
                None
            }
            Organizer::Outcome {
                lines,
                mut scroll,
                view,
                undo,
            } if key.modifiers.is_empty() => {
                match key.code {
                    KeyCode::Char('v') if view.is_some() => {
                        let target = view.unwrap();
                        self.switch(
                            session,
                            jobs,
                            target.cwd,
                            Row {
                                id: target.id,
                                owner: Some(target.owner),
                                detail: String::new(),
                                directory: None,
                                side: false,
                            },
                        );
                        return;
                    }
                    KeyCode::Char('u') if undo.is_some() => {
                        let (target, entry, action) = undo.unwrap();
                        self.change(session, jobs, target, entry, action);
                        return;
                    }
                    KeyCode::Up => scroll = scroll.saturating_sub(1),
                    KeyCode::Down => scroll = (scroll + 1).min(lines.len().saturating_sub(1)),
                    _ => {}
                }
                Some(Organizer::Outcome {
                    lines,
                    scroll,
                    view,
                    undo,
                })
            }
            Organizer::Retry(attempt) if key.modifiers.is_empty() && key.code == KeyCode::F(7) => {
                self.attempt(session, jobs, attempt);
                None
            }
            other => Some(other),
        };
    }

    fn picker_key(&mut self, session: &Session, jobs: &Jobs, code: KeyCode) {
        let Some(picker) = self.picker.as_mut() else {
            return;
        };
        match code {
            KeyCode::Esc | KeyCode::F(9) if !self.retired => self.picker = None,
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
            KeyCode::Char('o') if session.chat_lifecycle => {
                if let Some(row) = picker.rows.get(picker.selected)
                    && let Some(owner) = &row.owner
                {
                    let target = Target {
                        id: row.id.clone(),
                        owner: owner.clone(),
                        cwd: session.roots[picker.root].clone(),
                    };
                    self.manage(session, jobs, target);
                }
            }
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
        if let Some(organizer) = &self.organizer {
            self.render_organizer(frame, organizer, status);
            return;
        }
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
        let actions = if self.organize_available(picker) {
            " · O Actions"
        } else {
            ""
        };
        let back = if self.retired { "" } else { " · Esc Back" };
        frame.render_widget(Paragraph::new(format!("{}\n{}\n↑↓ Select · Enter Open · ←→ Page{back}\nTab Directory · A Archive filter · N New{actions}{special}",one_line(note),focus)),footer);
    }

    fn organize_available(&self, picker: &Picker) -> bool {
        self.lifecycle
            && picker
                .rows
                .get(picker.selected)
                .is_some_and(|row| row.owner.is_some())
    }

    fn render_organizer(&self, frame: &mut Frame<'_>, organizer: &Organizer, status: &str) {
        let [body, footer] =
            Layout::vertical([Constraint::Min(1), Constraint::Length(3)]).areas(frame.area());
        let (title, content, keys, scroll) = match organizer {
            Organizer::Actions(target, entry) => {
                let placement = if entry.archived {
                    "U Restore"
                } else {
                    "A Archive"
                };
                let delete = if self.deletion {
                    "\nD Permanently delete…"
                } else {
                    ""
                };
                (
                    "Chat actions",
                    format!(
                        "{}\n\nR Rename…\n{placement}\nF Fork completed history{delete}",
                        identity(target, entry)
                    ),
                    "Esc Back".into(),
                    0,
                )
            }
            Organizer::RestorePending(target, entry) => (
                "Restore archived chat?",
                format!(
                    "{}\n\nRestore this chat before retrying its unconfirmed request.",
                    identity(target, entry)
                ),
                "U Restore · Esc Cancel".into(),
                0,
            ),
            Organizer::Rename(target, entry, draft) => (
                "Rename chat",
                format!(
                    "{}\n\nNew title\n> {}",
                    identity(target, entry),
                    one_line(draft)
                ),
                "Enter Save · Esc Cancel".into(),
                0,
            ),
            Organizer::Archive(target, entry) => (
                "Archive chat?",
                format!(
                    "{}\n\nArchive stops this chat and work owned by its spawned chats. You can restore their saved history later.",
                    identity(target, entry)
                ),
                "Y Archive · Esc Cancel · ↑↓ Scroll".into(),
                self.organizer_scroll,
            ),
            Organizer::Delete(target, review) => (
                "Permanently delete chat?",
                format!(
                    "{}\n\nOwned spawned chats: {}\nThe chat and its owned data will be permanently removed. Project files and independent forks stay.",
                    identity(target, &review.entry),
                    review.owned_children
                ),
                "Ctrl+Y Permanently delete · Esc Cancel\n↑↓ Scroll".into(),
                self.organizer_scroll,
            ),
            Organizer::Outcome {
                lines,
                scroll,
                view,
                undo,
            } => {
                let view = if view.is_some() { " · V View" } else { "" };
                let undo = if undo.is_some() { " · U Undo" } else { "" };
                (
                    "Chat action",
                    lines[*scroll..].join("\n"),
                    format!("Esc Back{view}{undo} · ↑↓ Scroll"),
                    0,
                )
            }
            Organizer::Retry(attempt) => (
                "Chat action unconfirmed",
                format!(
                    "{}\n\n{}",
                    identity(&attempt.target, &attempt.entry),
                    one_line(status)
                ),
                "F7 Check the same request · Esc Back".into(),
                0,
            ),
        };
        frame.render_widget(
            Paragraph::new(content)
                .block(Block::default().title(title).borders(Borders::ALL))
                .wrap(Wrap { trim: false })
                .scroll((scroll, 0)),
            body,
        );
        frame.render_widget(Paragraph::new(keys).wrap(Wrap { trim: false }), footer);
    }
}

fn identity(target: &Target, entry: &Entry) -> String {
    use crate::approval::quoted;
    format!(
        "{}\n{}\n{}",
        quoted(entry.title.as_deref().unwrap_or("Untitled chat")),
        quoted(&target.id),
        quoted(&target.cwd.display().to_string())
    )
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
        if nav.organizer.is_some() {
            nav.organizer_key(session, jobs, key);
            return true;
        }
        if nav.picker.is_some() {
            if key.modifiers.is_empty() {
                nav.picker_key(session, jobs, key.code);
            }
            return true;
        }
        if self.pending.is_some()
            && self.archived
            && !self.acting
            && session.chat_lifecycle
            && session.parent.is_none()
            && key.code == KeyCode::F(9)
            && key.modifiers.is_empty()
        {
            self.status.clear();
            nav.offer_pending_restore(session, jobs);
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
        if blocked || self.state.approval.is_some() {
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
        if let Ok(Change::Current(entry)) = result {
            self.chats.refreshing_current = false;
            if !self.chats.visible() {
                match entry {
                    Ok(entry) => {
                        if entry.archived && !self.archived && self.pending.is_some() {
                            self.status = "Restore this chat with F9 before retrying.".into();
                        }
                        session.archived = entry.archived;
                        session.title = entry.title;
                        self.archived = session.archived;
                        self.chat_title.clone_from(&session.title);
                    }
                    Err(error) if explain(&error) == "session_missing" => {
                        self.chats.retired = true;
                        self.chats.show(session, jobs);
                    }
                    Err(_) => {}
                }
            }
            return;
        }
        let passive = matches!(
            &result,
            Ok(Change::Listed { passive: true, .. } | Change::Unchanged)
        );
        if passive {
            self.chats.refreshing_picker = false;
            if self.chats.busy || self.chats.organizer.is_some() {
                return;
            }
        }
        if !passive {
            self.chats.busy = false;
        }
        let discard = matches!(&result, Ok(Change::Closed(_)));
        match result {
            Err(err) => self.status = format!("Couldn’t open chat · {}", explain(&err)),
            Ok(Change::Listed {
                root,
                cursor,
                page,
                passive,
            }) => {
                let Some(p) = self.chats.picker.as_mut() else {
                    return;
                };
                let Some(owner) = page["ownerId"].as_str() else {
                    return;
                };
                if p.links
                    || root != p.root
                    || p.cursors.last() != cursor.as_ref()
                    || page["archived"] != p.archived
                {
                    return;
                }
                if !passive {
                    self.status = one_line(&session.roots[p.root].display().to_string());
                }
                p.next = page["nextCursor"].as_str().map(str::to_owned);
                let prior = if std::mem::take(&mut p.prefer_current) {
                    Some(session.id.clone())
                } else {
                    p.rows.get(p.selected).map(|row| row.id.clone())
                };
                p.rows.clear();
                if !p.archived && cursor.is_none() {
                    for ((root, id), (side, _)) in &self.chats.parked {
                        if root == &session.roots[p.root]
                            && let Some(parent) = &side.parent
                        {
                            p.rows.push(Row {
                                id: id.clone(),
                                detail: format!("Temporary side of [{parent}]"),
                                owner: None,
                                directory: None,
                                side: true,
                            });
                        }
                    }
                }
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
                p.selected = prior
                    .and_then(|id| p.rows.iter().position(|row| row.id == id))
                    .unwrap_or_else(|| p.selected.min(p.rows.len().saturating_sub(1)));
            }
            Ok(Change::Unchanged) => {}
            Ok(Change::Current(_)) => unreachable!("current metadata is handled first"),
            Ok(Change::Manage(target, entry)) => {
                self.chats.organizer = Some(Organizer::Actions(target, entry));
            }
            Ok(Change::RestorePending(target, entry)) => {
                if entry.archived {
                    self.chats.organizer = Some(Organizer::RestorePending(target, entry));
                } else {
                    session.archived = false;
                    self.archived = false;
                    session.title = entry.title;
                    self.chat_title.clone_from(&session.title);
                    self.status = "This chat is already restored · F7 Retry".into();
                }
            }
            Ok(Change::ReviewDelete(target, result)) => match result {
                Ok(review) => self.chats.organizer = Some(Organizer::Delete(target, review)),
                Err(error) => {
                    self.status = format!("Couldn’t review deletion · {}", lifecycle_error(&error))
                }
            },
            Ok(Change::Organized(attempt, result)) => {
                self.catalog_changed(session, attempt, result);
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
                if !discard && !nav.retired {
                    nav.parked.insert(
                        (session.workspace().to_owned(), session.id.clone()),
                        (session.clone(), std::mem::take(&mut self.state)),
                    );
                }
                nav.retired = false;
                nav.refreshing_picker = false;
                nav.refreshing_current = false;
                nav.current_at = None;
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
                    archived: session.archived,
                    chat_title: session.title.clone(),
                    ..Default::default()
                };
            }
        }
    }

    fn catalog_changed(
        &mut self,
        session: &mut Session,
        attempt: Attempt,
        result: Result<Outcome>,
    ) {
        let nav = &mut self.chats;
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(error) => {
                self.status = format!(
                    "Couldn’t confirm {} · {}",
                    attempt.action.verb(),
                    lifecycle_error(&error)
                );
                if error.data.is_none() || explain(&error) == "session_deletion_unverified" {
                    nav.organizer = Some(Organizer::Retry(attempt));
                }
                return;
            }
        };
        let Attempt {
            target,
            entry,
            action,
            ..
        } = attempt;
        let selected = session.id == target.id && session.workspace() == target.cwd;
        let (mut lines, view, undo) = match outcome {
            Outcome::Organized(placement) => {
                if selected {
                    session.archived = placement.entry.archived;
                    self.archived = session.archived;
                    session.title.clone_from(&placement.entry.title);
                    self.chat_title.clone_from(&session.title);
                }
                if let Some((parked, _)) =
                    nav.parked.get_mut(&(target.cwd.clone(), target.id.clone()))
                {
                    parked.archived = placement.entry.archived;
                }
                let title = one_line(placement.entry.title.as_deref().unwrap_or("Untitled chat"));
                let (verb, inverse) = match &action {
                    Action::Archive => ("Archived", Some(Action::Restore)),
                    Action::Restore => ("Restored", None),
                    _ => ("Renamed", None),
                };
                let mut lines = vec![format!("{verb} {title}"), target.id.clone()];
                let count = placement
                    .changed
                    .iter()
                    .filter(|id| id.as_str() != target.id)
                    .count();
                if count != 0 {
                    lines.push(format!("Updated {count} owned spawned chat(s)."));
                }
                if !placement.failed.is_empty() {
                    lines.push("Some spawned chats could not be changed.".into());
                    lines.extend(placement.failed.iter().map(|item| {
                        format!(
                            "{} · {}",
                            one_line(item.session_id.as_str()),
                            one_line(&item.code)
                        )
                    }));
                }
                let undo = inverse
                    .filter(|_| {
                        placement.changed.iter().any(|id| id.as_str() == target.id)
                            && placement.failed.is_empty()
                    })
                    .map(|inverse| (target.clone(), placement.entry, inverse));
                let view = if selected && self.pending.is_some() {
                    lines.push("Return to the chat and press F7 to retry.".into());
                    None
                } else {
                    Some(target.clone())
                };
                (lines, view, undo)
            }
            Outcome::Forked(fork) => (
                vec!["Forked completed chat history".into(), fork.clone()],
                Some(Target {
                    id: fork,
                    ..target.clone()
                }),
                None,
            ),
            Outcome::Deleted => {
                nav.parked.retain(|(cwd, id), (parked, _)| {
                    cwd != &target.cwd
                        || (id != &target.id && parked.parent.as_ref() != Some(&target.id))
                });
                nav.retired = selected
                    || (session.workspace() == target.cwd
                        && session.parent.as_ref() == Some(&target.id));
                (
                    vec![
                        format!(
                            "Permanently deleted {}",
                            one_line(entry.title.as_deref().unwrap_or("Untitled chat"))
                        ),
                        target.id.clone(),
                    ],
                    None,
                    None,
                )
            }
        };
        lines.push(one_line(&target.cwd.display().to_string()));
        nav.organizer = Some(Organizer::Outcome {
            lines,
            scroll: 0,
            view,
            undo,
        });
    }
}

fn lifecycle_error(error: &Error) -> String {
    match explain(error).as_str() {
        "session_deletion_requires_idle" => {
            "Wait for the chat and its owned work to finish before deleting.".into()
        }
        "session_catalog_revision_changed"
        | "stale_session_revision"
        | "session_deletion_dependencies_changed" => {
            "The saved chat changed. Refresh the list and review it again.".into()
        }
        "session_deletion_observation_in_progress" => {
            "The chat is being read. Try again after the review settles.".into()
        }
        "chat_scope_unavailable" => "This workspace owner or chat is no longer available.".into(),
        other => one_line(other),
    }
}
