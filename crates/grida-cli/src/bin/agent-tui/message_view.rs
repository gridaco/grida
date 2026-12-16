//! GRIDA-SEC-004 — terminal rows and their in-app click regions share the same measured layout.
//! Only chat references validated by the transcript can become interactive.
use crate::{
    transcript::one_line,
    transcript_links::{Link, Links},
};
use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use ratatui::{
    layout::Rect,
    style::{Color, Modifier, Style},
    text::{Line, Span},
};

pub struct Document<'a> {
    pub lines: Vec<Line<'static>>,
    pub hits: Vec<(usize, u16, u16, usize)>,
    width: usize,
    column: usize,
    indent: usize,
    links: &'a Links,
}

impl<'a> Document<'a> {
    pub fn new(width: u16, links: &'a Links) -> Self {
        Self {
            lines: Vec::new(),
            hits: Vec::new(),
            width: usize::from(width.max(1)),
            column: 0,
            indent: 0,
            links,
        }
    }

    pub fn visible(
        self,
        area: Rect,
        scroll: u16,
        clicks: &mut Vec<(Rect, Link)>,
    ) -> Vec<Line<'static>> {
        let count = usize::from(area.height);
        let top = self.lines.len().saturating_sub(count + usize::from(scroll));
        for (line, x, length, index) in self.hits {
            if (top..top + count).contains(&line) && x + length <= area.width {
                let rect = Rect::new(area.x + x, area.y + (line - top) as u16, length, 1);
                clicks.push((rect, self.links.entries[index].clone()));
            }
        }
        self.lines.into_iter().skip(top).take(count).collect()
    }

    fn newline(&mut self, indent: usize) {
        self.indent = indent.min(self.width.saturating_sub(2));
        self.column = self.indent;
        self.lines.push(Line::raw(" ".repeat(self.indent)));
    }

    pub fn push(&mut self, text: String) {
        self.linked(&text, None, 0);
    }

    pub fn extend(&mut self, rows: impl Iterator<Item = String>) {
        for row in rows {
            self.push(row);
        }
    }

    pub fn linked(&mut self, text: &str, link: Option<&Link>, hanging: usize) {
        self.newline(0);
        let target = link.and_then(|link| self.links.index(link));
        self.write(&one_line(text), Style::default(), target, hanging);
    }

    pub fn attribution(&mut self, label: &str, link: Option<&Link>) {
        self.newline(0);
        let target = link.and_then(|link| self.links.index(link));
        // Only the host's attributed row gets this marker. Message Markdown
        // cannot set reverse video, even on a valid link to an observed chat.
        self.write(
            "•",
            Style::default().add_modifier(Modifier::REVERSED),
            target,
            2,
        );
        self.write(
            &format!(" Sent by Grida from {}", one_line(label)),
            Style::default(),
            target,
            2,
        );
    }

    pub fn message(&mut self, prefix: &str, text: &str) {
        for (i, row) in format!("{prefix} {text}").lines().enumerate() {
            self.newline(if i == 0 || row.is_empty() { 0 } else { 2 });
            self.write(&one_line(row), Style::default(), None, 2);
        }
    }

    fn append(&mut self, text: &str, width: usize, style: Style, target: Option<usize>) {
        if let Some(index) = target
            && width != 0
        {
            let row = self.lines.len() - 1;
            if let Some((last, x, length, prior)) = self.hits.last_mut()
                && *last == row
                && *prior == index
                && *x + *length == self.column as u16
            {
                *length += width as u16;
            } else {
                self.hits
                    .push((row, self.column as u16, width as u16, index));
            }
        }
        let line = self.lines.last_mut().expect("row started");
        if let Some(span) = line.spans.last_mut().filter(|s| s.style == style) {
            span.content.to_mut().push_str(text);
        } else {
            line.push_span(Span::styled(text.to_owned(), style));
        }
        self.column += width;
    }

    fn write(&mut self, text: &str, mut style: Style, target: Option<usize>, hanging: usize) {
        if target.is_some() {
            style = style.fg(Color::Cyan).add_modifier(Modifier::UNDERLINED);
        }
        for word in text.split_inclusive(char::is_whitespace) {
            let word_width = Span::raw(word).width();
            if self.column + word_width <= self.width {
                self.append(word, word_width, style, target);
                continue;
            }
            if self.column > self.indent
                && self.column + Span::raw(word.trim_end()).width() > self.width
            {
                self.newline(hanging);
            }
            for grapheme in Span::raw(word).styled_graphemes(style) {
                let width = Span::raw(grapheme.symbol).width();
                if self.column + width > self.width {
                    if grapheme.is_whitespace() || width > self.width {
                        continue;
                    }
                    self.newline(hanging);
                }
                self.append(grapheme.symbol, width, style, target);
            }
        }
    }

    pub fn markdown(&mut self, text: &str, received: bool) {
        let base = 2;
        let mut hanging = base;
        let mut lists: Vec<Option<u64>> = Vec::new();
        let mut styles = vec![Style::default()];
        let mut link = None;
        let mut url = None;
        let mut break_before = 0;
        self.newline(if received { base } else { 0 });
        if !received {
            self.write("Agent: ", Style::default(), None, base);
        }
        for (event, range) in
            Parser::new_ext(text, Options::ENABLE_STRIKETHROUGH).into_offset_iter()
        {
            let style = *styles.last().expect("base style");
            let (content, style) = match event {
                Event::Start(Tag::BlockQuote) => {
                    styles.push(style.add_modifier(Modifier::DIM));
                    ("│ ".into(), style)
                }
                Event::End(TagEnd::BlockQuote) => {
                    styles.pop();
                    break_before = 2;
                    continue;
                }
                Event::Start(Tag::List(start)) => {
                    lists.push(start);
                    continue;
                }
                Event::End(TagEnd::List(_)) => {
                    lists.pop();
                    hanging = base + lists.len() * 2;
                    break_before = if lists.is_empty() { 2 } else { 1 };
                    continue;
                }
                Event::Start(Tag::Item) => {
                    let indent = base + lists.len().saturating_sub(1) * 2;
                    let marker = match lists.last_mut() {
                        Some(Some(n)) => {
                            let value = format!("{n}. ");
                            *n = n.saturating_add(1);
                            value
                        }
                        _ => "• ".to_owned(),
                    };
                    if break_before == 2 {
                        self.newline(0);
                    }
                    if break_before > 0 || self.column > self.indent {
                        self.newline(indent);
                    }
                    break_before = 0;
                    self.write(&marker, style, None, indent);
                    hanging = indent + Span::raw(marker.as_str()).width();
                    continue;
                }
                Event::End(TagEnd::Item) => {
                    break_before = 1;
                    continue;
                }
                Event::End(TagEnd::Paragraph | TagEnd::CodeBlock) => {
                    break_before = 2;
                    continue;
                }
                Event::Start(Tag::Heading { .. } | Tag::Strong) => {
                    styles.push(style.add_modifier(Modifier::BOLD));
                    continue;
                }
                Event::Start(Tag::Emphasis) => {
                    styles.push(style.add_modifier(Modifier::ITALIC));
                    continue;
                }
                Event::Start(Tag::Strikethrough) => {
                    styles.push(style.add_modifier(Modifier::CROSSED_OUT));
                    continue;
                }
                Event::End(TagEnd::Heading(_)) => {
                    styles.pop();
                    break_before = 2;
                    continue;
                }
                Event::End(TagEnd::Strong | TagEnd::Emphasis | TagEnd::Strikethrough) => {
                    styles.pop();
                    continue;
                }
                Event::Start(Tag::Link {
                    dest_url,
                    link_type,
                    ..
                }) => {
                    // Reject Markdown escapes and entity substitutions in a route.
                    if link_type == LinkType::Inline
                        && text[range].ends_with(&format!("]({dest_url})"))
                    {
                        link = self.links.resolve(&dest_url);
                    }
                    if link.is_none() && link_type != LinkType::Autolink {
                        url = Some(dest_url);
                    }
                    continue;
                }
                Event::End(TagEnd::Link) => {
                    link = None;
                    if let Some(dest) = url.take() {
                        self.write(
                            &format!(" ({})", one_line(&dest)),
                            style.add_modifier(Modifier::DIM),
                            None,
                            hanging,
                        );
                    }
                    continue;
                }
                Event::Text(content) | Event::Html(content) | Event::InlineHtml(content) => {
                    (content, style)
                }
                Event::Code(content) => (content, style.fg(Color::Yellow)),
                Event::SoftBreak | Event::HardBreak => {
                    break_before = 1;
                    continue;
                }
                Event::Rule => ("───".into(), style),
                _ => continue,
            };
            for (i, part) in content.split('\n').enumerate() {
                if break_before == 2 {
                    self.newline(0);
                }
                if break_before > 0 || i > 0 {
                    self.newline(hanging);
                }
                break_before = 0;
                self.write(&one_line(part), style, link, hanging);
            }
        }
    }
}
