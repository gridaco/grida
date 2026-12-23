//! Embed Models and the agent resources declared by reviewed built-in extensions.

#[path = "../../scripts/ai-catalogue/models.rs"]
mod models;

use serde::Deserialize;
use std::collections::BTreeSet;
use std::fmt::Write;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const MAX_SYSTEM_INSTRUCTION_BYTES: u64 = 16 * 1024;

#[derive(Deserialize)]
struct Manifest {
    id: String,
    description: String,
    #[serde(default)]
    skills: Vec<String>,
    command: Option<String>,
    agent: Option<AgentResources>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentResources {
    system_instructions: Option<PathBuf>,
}

fn system_instructions(root: &Path, path: &Path) -> String {
    assert!(
        !path.as_os_str().is_empty()
            && path
                .components()
                .all(|part| matches!(part, Component::Normal(_))),
        "{}: expected an extension-relative system instruction file",
        path.display()
    );
    let file = root.join(path);
    println!("cargo::rerun-if-changed={}", file.display());
    let resolved = file
        .canonicalize()
        .unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    assert!(
        resolved.starts_with(root.canonicalize().expect("built-in extension directory"))
            && resolved.is_file(),
        "{}: system instructions must name a file inside the extension",
        file.display()
    );
    println!("cargo::rerun-if-changed={}", resolved.display());
    let mut text = String::new();
    fs::File::open(&resolved)
        .and_then(|file| {
            file.take(MAX_SYSTEM_INSTRUCTION_BYTES + 1)
                .read_to_string(&mut text)
        })
        .unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    assert!(
        text.len() as u64 <= MAX_SYSTEM_INSTRUCTION_BYTES && !text.trim().is_empty(),
        "{}: expected nonempty UTF-8 system instructions up to {MAX_SYSTEM_INSTRUCTION_BYTES} bytes",
        file.display()
    );
    text
}

fn main() {
    models::embed();
    let mut catalog = String::from("&[\n");
    for package in ["browser", "desktop-fx", "desktop-film", "desktop-python"] {
        append_extension(
            &mut catalog,
            package,
            &format!("../../extensions/{package}"),
        );
    }
    catalog.push_str("#[cfg(test)]\n");
    append_extension(
        &mut catalog,
        "example-extension",
        "tests/fixtures/example-extension",
    );
    catalog.push(']');
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo output directory"));
    fs::write(out.join("builtin_extensions.rs"), catalog)
        .expect("write built-in extension catalog");
}

fn append_extension(catalog: &mut String, package: &str, root: &str) {
    let manifest = format!("{root}/extension.json");
    println!("cargo::rerun-if-changed={manifest}");
    let bytes = fs::read(&manifest).unwrap_or_else(|error| panic!("{manifest}: {error}"));
    let Manifest {
        id,
        description,
        skills,
        agent,
        command,
    } = serde_json::from_slice(&bytes).unwrap_or_else(|error| panic!("{manifest}: {error}"));
    assert_eq!(id, package, "extension ID must match its package directory");
    assert!(
        !description.trim().is_empty()
            && description.len() <= 160
            && !description
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
        "{id}: invalid summary"
    );
    let system_instructions = agent
        .and_then(|agent| agent.system_instructions)
        .map(|path| system_instructions(Path::new(root), &path));
    let has_command = command.is_some();
    writeln!(catalog, "Extension {{ id: {id:?}, description: {description:?}, has_command: {has_command}, system_instructions: {system_instructions:?}, skills: &[").unwrap();
    let mut names = BTreeSet::new();
    for name in &skills {
        assert!(
            name.len() <= 64
                && name.starts_with(|c: char| c.is_ascii_lowercase())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && names.insert(name),
            "{id}: invalid or duplicate skill {name:?}"
        );
        let document = format!("{root}/skills/{name}/SKILL.md");
        writeln!(
            catalog,
            "({name:?}, include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/\", {document:?}))),"
        )
        .unwrap();
    }
    catalog.push_str("] },\n");
}
