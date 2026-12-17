//! Text-only display of saved conversation operations. Inputs are proposals.
//! Only a verified response can describe an accepted input or a completed turn.
use crate::transcript::{ToolOutcome, one_line};
use crate::transcript_links::{Link, observed_directory};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone)]
pub struct Activity {
    pub lines: Vec<String>,
    pub links: BTreeMap<usize, Link>,
}

fn wait_label(target: &Value, directory: Option<&str>, index: Option<u64>) -> String {
    let name = named(target);
    // Compact replies can omit the folder, even with several equal IDs.
    let label = match index {
        Some(index) => format!("#{} {name}", index.saturating_add(1)),
        None => name,
    };
    match directory {
        Some(path) => format!("{label} · {}", one_line(path)),
        None => label,
    }
}

pub fn chat_status(status: &str) -> &str {
    match status {
        "needsApproval" => "Needs approval",
        "needsAnswer" => "Needs an answer",
        "completed" => "Finished",
        "failed" => "Failed",
        "uncertain" => "Result uncertain",
        "running" => "Still working",
        "paused" => "Paused",
        "stopping" => "Stopping",
        "stopped" => "Stopped",
        "interrupted" => "Interrupted",
        "inputUnavailable" => "Input unavailable",
        "queued" => "Queued",
        "inactive" | "idle" => "Idle",
        _ => "Unknown",
    }
}

fn named(value: &Value) -> String {
    let title = value["title"].as_str().map(one_line).unwrap_or_default();
    let id = value["threadId"].as_str().map(one_line);
    match id {
        Some(id) if title.is_empty() => format!("[{id}]"),
        Some(id) => format!("{title} [{id}]"),
        None => title,
    }
}

fn count(n: usize) -> String {
    format!("{n} {}", if n == 1 { "chat" } else { "chats" })
}

pub fn activity(
    name: &str,
    input: &Value,
    output: &Value,
    outcome: ToolOutcome,
) -> Option<Activity> {
    let check = input["timeoutMs"] == 0;
    let (active, done, failed) = match name {
        "list_threads" if input["archived"] == true => (
            "Listing archived chats",
            "Listed archived chats",
            "Couldn’t list archived chats",
        ),
        "list_threads" => ("Listing chats", "Listed chats", "Couldn’t list chats"),
        "read_thread" => ("Reading chat", "Read chat", "Couldn’t read chat"),
        "create_thread" => ("Creating chat", "Created chat", "Couldn’t create chat"),
        "send_message_to_thread" => (
            "Sending message to chat",
            "Sent message to chat",
            "Couldn’t send message to chat",
        ),
        "set_thread_title" => ("Renaming chat", "Renamed chat", "Couldn’t rename chat"),
        "archive_thread" => ("Archiving chat", "Archived chat", "Couldn’t archive chat"),
        "unarchive_thread" => ("Restoring chat", "Restored chat", "Couldn’t restore chat"),
        "fork_thread" => ("Forking chat", "Forked chat", "Couldn’t fork chat"),
        "delete_thread" => (
            "Requesting permanent deletion",
            "Permanently deleted chat",
            "Couldn’t delete chat",
        ),
        "wait_threads" if check => (
            "Checking chat status",
            "Checked chat status",
            "Couldn’t wait for chats",
        ),
        "wait_threads" => (
            "Waiting for chats",
            "Waited for chats",
            "Couldn’t wait for chats",
        ),
        _ => return None,
    };
    let result = &output["structured"];
    let verb = match outcome {
        ToolOutcome::Pending => active,
        ToolOutcome::Cancelled if name == "wait_threads" => "Stopped waiting",
        ToolOutcome::Cancelled => "Cancelled chat operation",
        ToolOutcome::Failed | ToolOutcome::Uncertain if result["created"] == true => "Created chat",
        ToolOutcome::Uncertain if matches!(name, "create_thread" | "send_message_to_thread") => {
            "Delivery unconfirmed"
        }
        ToolOutcome::Uncertain => "Chat outcome unknown",
        ToolOutcome::Failed => failed,
        ToolOutcome::Succeeded if result["status"] == "input" => "Wait interrupted by new input",
        ToolOutcome::Succeeded if result["status"] == "cancelled" => "Chat action cancelled",
        ToolOutcome::Succeeded => done,
    };
    let rows = |key: &str| result[key].as_array().map_or(&[][..], Vec::as_slice);
    let mut details = Vec::new();
    let mut links = BTreeMap::new();
    let mut title = format!("• {verb}");
    let mut add = |text: String| {
        if !text.is_empty() {
            title.push_str(" · ");
            title.push_str(&text);
        }
    };
    if name == "wait_threads" {
        if let Some(targets) = input["targets"].as_array() {
            add(count(targets.len()));
            if outcome == ToolOutcome::Pending {
                details.extend(
                    targets.iter().enumerate().map(|(i, target)| {
                        wait_label(target, target["cwd"].as_str(), Some(i as u64))
                    }),
                );
            }
        }
        if result["timedOut"] == true
            && rows("observations")
                .iter()
                .all(|x| x["status"] != "running")
        {
            add("No new activity".into());
        }
        for target in rows("observations") {
            let status = if target["stale"] == true {
                "Stale observation"
            } else if target["changed"] == false && target["status"] != "running" {
                "No new activity"
            } else {
                chat_status(target["status"].as_str().unwrap_or_default())
            };
            if outcome == ToolOutcome::Succeeded
                && target["stale"] != true
                && let Some(link) = Link::observed(target, result)
            {
                links.insert(details.len() + 1, link);
            }
            let label = wait_label(
                target,
                observed_directory(target, result),
                target["targetIndex"].as_u64(),
            );
            details.push(format!("{label} · {status}"));
        }
        for (key, status) in [("errors", "Unavailable"), ("unobserved", "Not observed")] {
            for row in rows(key) {
                let label = wait_label(row, row["cwd"].as_str(), row["targetIndex"].as_u64());
                details.push(format!("{label} · {status}"));
            }
        }
    } else if name == "list_threads" {
        if result["threads"].is_array() {
            add(count(rows("threads").len()));
            for row in rows("threads") {
                if outcome == ToolOutcome::Succeeded
                    && let Some(link) = Link::observed(row, result)
                {
                    links.insert(details.len() + 1, link);
                }
                details.push(format!(
                    "{} · {}",
                    named(row),
                    chat_status(row["status"].as_str().unwrap_or_default())
                ));
            }
            if result["nextCursor"].is_string() {
                details.push("More chats available".into());
            }
        }
    } else {
        if name != "delete_thread"
            && (outcome == ToolOutcome::Succeeded || result["created"] == true)
            && let Some(link) = Link::observed(result, result)
        {
            links.insert(0, link);
        }
        let mut target = named(result);
        if target.is_empty() {
            target = named(input);
        }
        if name == "create_thread"
            && let Some(text) = input["title"].as_str()
            && result["threadId"].is_string()
        {
            target = format!("{} {target}", one_line(text));
        }
        add(target);
        if result["status"] == "partial" {
            details.push(format!(
                "Some spawned chats could not be changed ({}).",
                result["failedCount"].as_u64().unwrap_or_default()
            ));
            for row in rows("failures") {
                details.push(format!(
                    "{} · {}",
                    named(row),
                    one_line(row["error"].as_str().unwrap_or("Unavailable"))
                ));
            }
        }
        if name == "read_thread" {
            if let Some(items) = result["items"].as_array() {
                details.push(format!("{} records", items.len()));
            }
            if result["itemCursor"].is_string() || result["turnCursor"].is_string() {
                details.push("More history available".into());
            }
        } else {
            match result["status"].as_str() {
                Some("accepted") => {
                    if result["disposition"] == "steered" {
                        details.push("Joined current turn".into());
                    }
                    if let Some(id) = result["inputId"].as_str() {
                        details.push(format!("Accepted input [{}]", one_line(id)));
                    }
                }
                Some("unconfirmed") => {
                    if verb != "Delivery unconfirmed" {
                        details.push("Delivery unconfirmed".into());
                    }
                    details.push("Check status before retrying".into());
                }
                Some("failed") if result["created"] == true => {
                    details.push("First message rejected".into())
                }
                _ => {}
            }
            if result["settings"] == "applied" {
                details.push("Settings applied".into());
            }
        }
    }
    if let Some(cwd) = result["cwd"].as_str().or_else(|| input["cwd"].as_str()) {
        details.push(one_line(cwd));
    }
    if let Some(error) = result["error"]
        .as_str()
        .or_else(|| output["text"].as_str())
        .filter(|s| !s.is_empty() && outcome == ToolOutcome::Failed)
    {
        details.push(match error {
            "chat_archived_restore_required" => "Restore the archived chat before sending.".into(),
            "chat_not_ready" => "Open the chat to check what’s blocking delivery.".into(),
            _ => one_line(error),
        });
    }
    if result["truncated"] == true {
        details.push("Some details shortened".into());
    }
    let mut lines = vec![title];
    lines.extend(details.into_iter().map(|d| format!("  {d}")));
    Some(Activity { lines, links })
}
