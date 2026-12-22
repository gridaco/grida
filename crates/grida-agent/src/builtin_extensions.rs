//! Agent resources from reviewed built-in extensions.

pub(crate) struct Extension {
    pub id: &'static str,
    pub description: &'static str,
    /// Desktop may offer this extension's skills alongside its verified command.
    pub has_command: bool,
    pub system_instructions: Option<&'static str>,
    pub skills: &'static [(&'static str, &'static str)],
}

pub(crate) const BUNDLED: &[Extension] =
    include!(concat!(env!("OUT_DIR"), "/builtin_extensions.rs"));

pub(crate) fn system_instructions(id: &str) -> Option<&'static str> {
    BUNDLED
        .iter()
        .find(|extension| extension.id == id)?
        .system_instructions
}
