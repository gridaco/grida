//! Test-only projection of the production parser into the shared contract DTO.
use grida_agent::process::RunQuestions;
use serde_json::{Map, Value, json};

use crate::{
    AgentAction, AgentRunArgs, ChatAction, ChatDestination, Command, GenerationSource, Invocation,
    MeshOperation, MeshSource, ModelSelection, Request, RiggingSource, Selector,
};

type Object = Map<String, Value>;
fn put(object: &mut Object, name: &str, value: impl Into<Value>) {
    object.insert(name.to_owned(), value.into());
}
fn optional(object: &mut Object, name: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        put(object, name, value);
    }
}
fn selector(object: &mut Object, value: &Option<Selector>) {
    if let Some(value) = value {
        put(
            object,
            "selector",
            match value {
                Selector::Name(name) => json!({"name": name}),
                Selector::Id(id) => json!({"id": id}),
            },
        );
    }
}
fn model(object: &mut Object, value: &ModelSelection) {
    put(object, "provider", value.provider.as_str());
    put(object, "model", value.model.as_str());
    optional(object, "kind", value.kind.map(|v| v.as_str()));
    optional(object, "variant", value.variant.map(|v| v.as_str()));
}
fn request(value: &Request) -> Value {
    let mut object = Object::new();
    optional(&mut object, "prompt", value.prompt.as_deref());
    optional(&mut object, "promptFile", value.prompt_file.as_deref());
    optional(&mut object, "text", value.text.as_deref());
    optional(&mut object, "textFile", value.text_file.as_deref());
    optional(
        &mut object,
        "references",
        value.references.as_ref().map(|items| json!(items)),
    );
    optional(&mut object, "image", value.image.as_deref());
    optional(&mut object, "voice", value.voice.as_deref());
    put(
        &mut object,
        "parameters",
        Value::Array(
            value
                .parameters
                .iter()
                .map(|v| json!({"field": v.field, "value": v.value}))
                .collect(),
        ),
    );
    object.into()
}

pub fn project(invocation: &Invocation) -> Value {
    let mut object = Object::new();
    put(&mut object, "json", invocation.options.json);
    put(&mut object, "noInput", invocation.options.no_input);
    let name = match &invocation.command {
        Command::Help(topic) => {
            put(&mut object, "topic", topic.name());
            "help"
        }
        Command::Version => "version",
        Command::Fx => "fx",
        Command::Init(args) => {
            put(&mut object, "example", args.example.as_str());
            optional(&mut object, "directory", args.directory.as_deref());
            optional(&mut object, "registry", args.registry.as_deref());
            optional(&mut object, "sha256", args.sha256.as_deref());
            "init"
        }
        Command::Agent(agent) => {
            put(&mut object, "provider", "grida");
            put(&mut object, "model", agent.model.as_str());
            put(&mut object, "stateDir", json!(agent.state_dir));
            put(&mut object, "maxOutputTokens", agent.max_output_tokens);
            selector(&mut object, &agent.selector);
            match &agent.action {
                AgentAction::Run(args) => {
                    let AgentRunArgs {
                        cwd,
                        session,
                        prompt,
                        initial_title,
                        input_png,
                        input_file,
                        skills,
                        questions,
                        deadline_ms,
                    } = args.as_ref();
                    put(&mut object, "cwd", json!(cwd));
                    optional(
                        &mut object,
                        "session",
                        session.as_ref().map(|id| id.as_str()),
                    );
                    optional(&mut object, "prompt", prompt.as_deref());
                    optional(&mut object, "initialTitle", initial_title.as_deref());
                    if let Some(path) = input_png {
                        put(&mut object, "inputPng", json!(path));
                    }
                    if let Some(path) = input_file {
                        put(&mut object, "inputFile", json!(path));
                    }
                    if !skills.is_empty() {
                        put(
                            &mut object,
                            "skills",
                            skills.iter().map(|skill| skill.name()).collect::<Vec<_>>(),
                        );
                    }
                    put(
                        &mut object,
                        "questions",
                        *questions == RunQuestions::Singleton,
                    );
                    if *questions == RunQuestions::Batch {
                        put(&mut object, "questionsV2", true);
                    }
                    put(&mut object, "deadlineMs", *deadline_ms);
                    "agent run"
                }
                AgentAction::ServeStdio => {
                    put(&mut object, "stdio", true);
                    "agent serve"
                }
            }
        }
        Command::AgentExternal(command) => {
            put(&mut object, "stateDir", json!(command.state_dir));
            put(&mut object, "profile", json!(command.profile));
            optional(&mut object, "prompt", command.prompt.as_deref());
            put(&mut object, "deadlineMs", command.deadline_ms);
            "agent run-external"
        }
        Command::AgentChat(command) => {
            put(&mut object, "cwd", json!(command.cwd));
            optional(
                &mut object,
                "socket",
                command.socket.as_ref().map(|p| json!(p)),
            );
            match &command.action {
                ChatAction::List {
                    archived,
                    limit,
                    cursor,
                } => {
                    put(&mut object, "archived", *archived);
                    optional(&mut object, "limit", *limit);
                    optional(&mut object, "cursor", cursor.as_deref());
                    "agent chat list"
                }
                ChatAction::Status {
                    session,
                    owner_id,
                    input_id,
                    after_cursor,
                } => {
                    put(&mut object, "session", session.as_str());
                    optional(
                        &mut object,
                        "ownerId",
                        owner_id.as_ref().map(|id| id.as_str()),
                    );
                    optional(
                        &mut object,
                        "inputId",
                        input_id.as_ref().map(|id| id.as_str()),
                    );
                    optional(&mut object, "afterCursor", after_cursor.as_deref());
                    "agent chat status"
                }
                ChatAction::Message {
                    destination,
                    text,
                    request_id,
                    receipt_only,
                } => {
                    optional(&mut object, "text", text.as_deref());
                    optional(
                        &mut object,
                        "requestId",
                        request_id.as_ref().map(|id| id.as_str()),
                    );
                    put(&mut object, "receiptOnly", *receipt_only);
                    match destination {
                        ChatDestination::New { title } => {
                            optional(&mut object, "title", title.as_deref());
                            "agent chat new"
                        }
                        ChatDestination::Existing { session, owner_id } => {
                            put(&mut object, "session", session.as_str());
                            optional(
                                &mut object,
                                "ownerId",
                                owner_id.as_ref().map(|id| id.as_str()),
                            );
                            "agent chat send"
                        }
                    }
                }
            }
        }
        Command::Docs(topic) => {
            put(&mut object, "topic", topic.name());
            "docs"
        }
        Command::AuthLogin {
            storage,
            no_browser,
        } => {
            optional(&mut object, "storage", storage.map(|v| v.as_str()));
            put(&mut object, "noBrowser", *no_browser);
            "auth login"
        }
        Command::AuthStatus => "auth status",
        Command::AuthLogout => "auth logout",
        Command::AuthStorageShow => "auth storage show",
        Command::AuthStorageMigrate(backend) => {
            put(&mut object, "backend", backend.as_str());
            "auth storage migrate"
        }
        Command::AccountView => "account view",
        Command::AccountCredits(value) => {
            selector(&mut object, value);
            "account credits"
        }
        Command::ProvidersList => "ai providers list",
        Command::ProvidersConfigure {
            provider,
            key_stdin,
        } => {
            put(&mut object, "provider", provider.as_str());
            put(&mut object, "keyStdin", *key_stdin);
            "ai providers configure"
        }
        Command::ProvidersRemove(provider) => {
            put(&mut object, "provider", provider.as_str());
            "ai providers remove"
        }
        Command::ModelsList {
            provider,
            kind,
            modality,
            available,
            local_image,
            selector: value,
        } => {
            optional(&mut object, "provider", provider.map(|v| v.as_str()));
            optional(&mut object, "kind", kind.map(|v| v.as_str()));
            optional(&mut object, "modality", modality.map(|v| v.as_str()));
            put(&mut object, "available", *available);
            put(&mut object, "localImage", *local_image);
            selector(&mut object, value);
            "ai models list"
        }
        Command::ModelsInspect(value) => {
            model(&mut object, value);
            "ai models inspect"
        }
        Command::Generate {
            model: value,
            source,
            out,
            retry_submission,
            gateway_files,
            key_stdin,
            selector: selected,
        } => {
            model(&mut object, value);
            match source {
                GenerationSource::Json(input) => put(&mut object, "input", input.as_str()),
                GenerationSource::Flags(value) => put(&mut object, "request", request(value)),
            }
            put(&mut object, "out", out.as_str());
            optional(&mut object, "retrySubmission", retry_submission.as_deref());
            if !gateway_files.is_empty() {
                put(
                    &mut object,
                    "gatewayFiles",
                    gateway_files
                        .iter()
                        .map(|input| json!({"field":input.field,"path":input.value}))
                        .collect::<Vec<_>>(),
                );
            }
            put(&mut object, "keyStdin", *key_stdin);
            selector(&mut object, selected);
            "ai generate"
        }
        Command::GatewayJob {
            job_id,
            out,
            key_stdin,
        } => {
            put(&mut object, "provider", "gg");
            put(&mut object, "jobId", job_id.as_str());
            optional(&mut object, "out", out.as_deref());
            put(&mut object, "keyStdin", *key_stdin);
            "ai jobs get"
        }
        Command::VoicesList { key_stdin } => {
            put(&mut object, "provider", "elevenlabs");
            put(&mut object, "keyStdin", *key_stdin);
            "ai voices list"
        }
        Command::RiggingList { provider, feature } => {
            optional(&mut object, "provider", provider.map(|v| v.as_str()));
            optional(&mut object, "feature", feature.map(|v| v.as_str()));
            "ai rigging list"
        }
        Command::RiggingInspect {
            provider,
            operation,
        } => {
            put(&mut object, "provider", provider.as_str());
            match operation {
                MeshOperation::Check => put(&mut object, "feature", "rig-check"),
                MeshOperation::Rig { model } => {
                    put(&mut object, "feature", "rigging");
                    put(&mut object, "model", model.as_str());
                }
            }
            "ai rigging inspect"
        }
        Command::RiggingCheck {
            provider,
            source,
            key_stdin,
            selector: value,
        } => {
            put(&mut object, "provider", provider.as_str());
            put(&mut object, "keyStdin", *key_stdin);
            selector(&mut object, value);
            match source {
                MeshSource::Mesh(path) => put(&mut object, "mesh", path.as_str()),
                MeshSource::Json(input) => put(&mut object, "input", input.as_str()),
            }
            "ai rigging check"
        }
        Command::RiggingRun {
            provider,
            model,
            source,
            out,
            retry_submission,
            key_stdin,
            selector: value,
        } => {
            put(&mut object, "provider", provider.as_str());
            put(&mut object, "model", model.as_str());
            put(&mut object, "out", out.as_str());
            optional(&mut object, "retrySubmission", retry_submission.as_deref());
            put(&mut object, "keyStdin", *key_stdin);
            selector(&mut object, value);
            match source {
                RiggingSource::Mesh {
                    path,
                    rig_type,
                    spec,
                } => {
                    put(&mut object, "mesh", path.as_str());
                    put(&mut object, "rigType", rig_type.as_str());
                    put(&mut object, "spec", spec.as_str());
                }
                RiggingSource::Json(input) => put(&mut object, "input", input.as_str()),
            }
            "ai rigging run"
        }
    };
    put(&mut object, "command", name);
    object.into()
}
