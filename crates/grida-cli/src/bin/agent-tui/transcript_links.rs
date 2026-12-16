//! GRIDA-SEC-004 — links can select a saved chat already identified by the
//! host. Opening it still requires a fresh metadata read in the same folder.
use crate::transcript::one_line;
use agent_kit_core::messages::DeliveryOrigin;
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    pub id: String,
    pub owner: String,
    pub cwd: PathBuf,
    pub title: String,
}

impl Link {
    pub fn sender(origin: &DeliveryOrigin) -> Option<Self> {
        if origin.temporary() {
            return None;
        }
        Self::new(
            origin.session().as_str(),
            origin.owner().as_str(),
            origin.workspace(),
            origin.label(),
        )
    }

    pub fn observed(row: &Value, scope: &Value) -> Option<Self> {
        let owner = row["ownerId"]
            .as_str()
            .or_else(|| scope["ownerId"].as_str())?;
        let cwd = observed_directory(row, scope).or_else(|| scope["cwd"].as_str())?;
        Self::new(row["threadId"].as_str()?, owner, cwd, row["title"].as_str())
    }

    fn new(id: &str, owner: &str, cwd: &str, title: Option<&str>) -> Option<Self> {
        let cwd = PathBuf::from(cwd);
        if !cwd.is_absolute()
            || !canonical_id(id)
            || agent_kit_core::ConversationOwnerId::new(owner).is_err()
        {
            return None;
        }
        Some(Self {
            id: id.into(),
            cwd,
            owner: owner.into(),
            title: one_line(title.unwrap_or_default()),
        })
    }
}

pub fn observed_directory<'a>(row: &'a Value, result: &'a Value) -> Option<&'a str> {
    row["cwd"].as_str().or_else(|| {
        let owner = row["ownerId"].as_str()?;
        result["workspaces"].get(owner)?.as_str()
    })
}

fn canonical_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

/// A Markdown link contains only an ID. Do not guess between two observed
/// owners with the same ID, or resolve it from the label or tool arguments.
#[derive(Default)]
pub struct Links {
    pub entries: Vec<Link>,
    by_id: BTreeMap<String, Option<usize>>,
}

impl Links {
    pub fn collect<'a>(
        links: impl Iterator<Item = &'a Link>,
        roots: &[PathBuf],
        current: &str,
    ) -> Self {
        let mut result = Self::default();
        let mut unique = BTreeMap::new();
        for link in links {
            if link.id == current {
                continue;
            }
            if !roots.contains(&link.cwd) {
                // A replay can mention a folder this launch no longer admits.
                // Never reinterpret its UUID as the chat in another folder.
                result.by_id.insert(link.id.clone(), None);
                continue;
            }
            // Newest activity comes first. A status row may omit a title
            // previously observed for exactly the same chat.
            let index = *unique
                .entry((&link.id, &link.cwd, &link.owner))
                .or_insert(result.entries.len());
            if let Some(known) = result.entries.get_mut(index) {
                if known.title.is_empty() {
                    known.title.clone_from(&link.title);
                }
                continue;
            }
            result
                .by_id
                .entry(link.id.clone())
                .and_modify(|index| *index = None)
                .or_insert(Some(result.entries.len()));
            result.entries.push(link.clone());
        }
        result
    }

    pub fn index(&self, link: &Link) -> Option<usize> {
        let same = |entry: &Link| {
            entry.id == link.id && entry.owner == link.owner && entry.cwd == link.cwd
        };
        match self.by_id.get(&link.id)? {
            Some(index) => same(&self.entries[*index]).then_some(*index),
            None => self.entries.iter().position(same),
        }
    }
    pub fn resolve(&self, destination: &str) -> Option<usize> {
        let id = destination.strip_prefix("grida://threads/")?;
        *self.by_id.get(id)?
    }
}
