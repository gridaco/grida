// GRIDA-SEC-010 / GRIDA-SEC-013 / GRIDA-SEC-014 — arguments cannot introduce implicit authority.
use std::collections::HashSet;
use std::path::PathBuf;

use agent_kit_core::{ChangeId, ConversationOwnerId, ModelId, SessionId};
use clap::{Arg, ArgAction, ArgMatches, Command as ClapCommand, parser::ValueSource};
use grida_agent::process::RunQuestions;
use grida_registry::{valid_digest, valid_id, valid_registry};
use unicode_general_category::{GeneralCategory, get_general_category};

use crate::{Failure, FailureCode, Topic};

macro_rules! choices {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum $name { $($variant),+ }
        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
            fn parse(value: &str) -> Result<Self, Failure> {
                match value { $($text => Ok(Self::$variant)),+, _ => Err(Failure::usage()) }
            }
        }
    };
}
choices!(Provider { OpenRouter => "openrouter", Vercel => "vercel", Fal => "fal", ElevenLabs => "elevenlabs", Tripo => "tripo", Grida => "grida", Gg => "gg" });
choices!(MeshProvider { Tripo => "tripo", Grida => "grida", Gg => "gg" });
choices!(Kind { Image => "image", Video => "video", Music => "music", SoundEffect => "sound-effect", TextToSpeech => "text-to-speech", ThreeD => "three-d" });
choices!(Variant { Text => "text", References => "references", Image => "image", Multiview => "multiview" });
choices!(Modality { Image => "image", Video => "video", Audio => "audio", ThreeD => "3d" });
choices!(Storage { Keyring => "keyring", File => "file" });
choices!(MeshFeature { Check => "rig-check", Rig => "rigging" });

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selector {
    Name(String),
    Id(u64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Options {
    pub json: bool,
    pub no_input: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub options: Options,
    pub command: Command,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitArgs {
    pub directory: Option<String>,
    pub example: String,
    pub registry: Option<String>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCommand {
    pub state_dir: PathBuf,
    pub model: ModelId,
    pub max_output_tokens: u64,
    pub selector: Option<Selector>,
    pub action: AgentAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentAction {
    Run(Box<AgentRunArgs>),
    ServeStdio,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRunArgs {
    pub cwd: PathBuf,
    pub session: Option<SessionId>,
    pub prompt: Option<String>,
    pub initial_title: Option<String>,
    pub input_png: Option<PathBuf>,
    pub input_file: Option<PathBuf>,
    pub skills: Vec<grida_agent::skills::SkillReference>,
    pub questions: RunQuestions,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalAgentCommand {
    pub state_dir: PathBuf,
    pub profile: PathBuf,
    pub prompt: Option<String>,
    pub deadline_ms: u64,
}

/// A client of a running saved-chat owner. This command cannot select a
/// provider, open a state directory, or impersonate a peer conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatCommand {
    pub cwd: PathBuf,
    pub socket: Option<PathBuf>,
    pub action: ChatAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatAction {
    List {
        archived: bool,
        limit: Option<u8>,
        cursor: Option<String>,
    },
    Status {
        session: SessionId,
        owner_id: Option<ConversationOwnerId>,
        input_id: Option<ChangeId>,
        after_cursor: Option<String>,
    },
    Message {
        destination: ChatDestination,
        text: Option<String>,
        request_id: Option<ChangeId>,
        receipt_only: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatDestination {
    New {
        title: Option<String>,
    },
    Existing {
        session: SessionId,
        owner_id: Option<ConversationOwnerId>,
    },
}

pub(crate) const CHAT_TEXT_BYTES: usize = 32 * 1024;

pub(crate) fn valid_chat_text(text: &str) -> bool {
    text.len() <= CHAT_TEXT_BYTES && !text.trim().is_empty() && !text.contains('\0')
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSelection {
    pub provider: Provider,
    pub model: String,
    pub kind: Option<Kind>,
    pub variant: Option<Variant>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parameter {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub prompt: Option<String>,
    pub prompt_file: Option<String>,
    pub text: Option<String>,
    pub text_file: Option<String>,
    pub references: Option<Vec<String>>,
    pub image: Option<String>,
    pub voice: Option<String>,
    pub parameters: Vec<Parameter>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GenerationSource {
    Json(String),
    Flags(Request),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeshSource {
    Mesh(String),
    Json(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RiggingSource {
    Mesh {
        path: String,
        rig_type: String,
        spec: String,
    },
    Json(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeshOperation {
    Check,
    Rig { model: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Help(Topic),
    Version,
    Docs(Topic),
    Init(InitArgs),
    /// `grida fx …`: Grida FX's command line. The npm launcher hands it to `@grida/fx` before
    /// this executable runs; its arguments belong to FX and are not read here.
    Fx,
    Agent(AgentCommand),
    AgentExternal(ExternalAgentCommand),
    AgentChat(ChatCommand),
    AuthLogin {
        storage: Option<Storage>,
        no_browser: bool,
    },
    AuthStatus,
    AuthLogout,
    AuthStorageShow,
    AuthStorageMigrate(Storage),
    AccountView,
    AccountCredits(Option<Selector>),
    ProvidersList,
    ProvidersConfigure {
        provider: Provider,
        key_stdin: bool,
    },
    ProvidersRemove(Provider),
    ModelsList {
        provider: Option<Provider>,
        kind: Option<Kind>,
        modality: Option<Modality>,
        available: bool,
        local_image: bool,
        selector: Option<Selector>,
    },
    ModelsInspect(ModelSelection),
    Generate {
        model: ModelSelection,
        source: GenerationSource,
        out: String,
        gateway_files: Vec<Parameter>,
        retry_submission: Option<String>,
        key_stdin: bool,
        selector: Option<Selector>,
    },
    GatewayJob {
        job_id: String,
        out: Option<String>,
        key_stdin: bool,
    },
    VoicesList {
        key_stdin: bool,
    },
    RiggingList {
        provider: Option<MeshProvider>,
        feature: Option<MeshFeature>,
    },
    RiggingInspect {
        provider: MeshProvider,
        operation: MeshOperation,
    },
    RiggingCheck {
        provider: MeshProvider,
        source: MeshSource,
        key_stdin: bool,
        selector: Option<Selector>,
    },
    RiggingRun {
        provider: MeshProvider,
        model: String,
        source: RiggingSource,
        out: String,
        retry_submission: Option<String>,
        key_stdin: bool,
        selector: Option<Selector>,
    },
}

const BOOLEANS: &[&str] = &[
    "help",
    "version",
    "json",
    "no-input",
    "no-browser",
    "available",
    "local-image",
    "key-stdin",
    "stdio",
    "questions",
    "questions-v2",
    "archived",
    "receipt-only",
];
const STRINGS: &[&str] = &[
    "example",
    "registry",
    "sha256",
    "storage",
    "org",
    "org-id",
    "provider",
    "job-id",
    "retry-submission",
    "model",
    "feature",
    "mesh",
    "rig-type",
    "spec",
    "kind",
    "modality",
    "variant",
    "input",
    "prompt",
    "prompt-file",
    "input-png",
    "input-file",
    "initial-title",
    "text",
    "text-file",
    "image",
    "voice",
    "out",
    "state-dir",
    "profile",
    "cwd",
    "session",
    "socket",
    "limit",
    "cursor",
    "after-cursor",
    "owner-id",
    "input-id",
    "request-id",
    "title",
    "deadline-ms",
    "max-output-tokens",
];
const REPEATED: &[&str] = &["reference", "param", "file", "skill"];
const REQUEST_FLAGS: &[&str] = &[
    "prompt",
    "prompt-file",
    "text",
    "text-file",
    "reference",
    "image",
    "voice",
    "param",
];

struct Tokens(ArgMatches);
impl Tokens {
    fn parse(argv: &[String]) -> Result<Self, Failure> {
        let mut grammar = ClapCommand::new("grida")
            .disable_help_flag(true)
            .disable_version_flag(true)
            .no_binary_name(true)
            .arg(Arg::new("words").num_args(0..).action(ArgAction::Append));
        for &name in BOOLEANS {
            let mut arg = Arg::new(name).long(name).action(ArgAction::SetTrue);
            if name == "help" {
                arg = arg.short('h');
            }
            if name == "version" {
                arg = arg.short('v');
            }
            grammar = grammar.arg(arg);
        }
        for &name in STRINGS {
            grammar = grammar.arg(Arg::new(name).long(name).action(ArgAction::Set));
        }
        for &name in REPEATED {
            grammar = grammar.arg(Arg::new(name).long(name).action(ArgAction::Append));
        }
        // Clap diagnostics may contain a pasted credential; never expose them.
        grammar
            .try_get_matches_from(argv)
            .map(Self)
            .map_err(|_| Failure::usage())
    }
    fn value(&self, name: &str) -> Option<&str> {
        self.0.get_one::<String>(name).map(String::as_str)
    }
    fn values(&self, name: &str) -> Option<Vec<String>> {
        self.0
            .get_many::<String>(name)
            .map(|v| v.cloned().collect())
    }
    fn flag(&self, name: &str) -> bool {
        self.0.get_flag(name)
    }
    fn seen(&self, name: &str) -> bool {
        self.0.value_source(name) == Some(ValueSource::CommandLine)
    }
    fn allowed(&self, common: bool, names: &[&str]) -> Result<(), Failure> {
        if BOOLEANS.iter().chain(STRINGS).chain(REPEATED).any(|name| {
            self.seen(name)
                && !names.contains(name)
                && !(common && ["json", "no-input"].contains(name))
        }) {
            Err(Failure::usage())
        } else {
            Ok(())
        }
    }
    fn required(&self, name: &str) -> Result<&str, Failure> {
        self.value(name).ok_or_else(Failure::usage)
    }
    fn organization(&self) -> Result<Option<Selector>, Failure> {
        match (self.value("org"), self.value("org-id")) {
            (None, None) => Ok(None),
            (Some(name), None) => {
                let valid_letter = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
                if name.is_empty()
                    || name.len() > 39
                    || !name.bytes().enumerate().all(|(i, c)| {
                        valid_letter(c)
                            || (c == b'-'
                                && i > 0
                                && name
                                    .as_bytes()
                                    .get(i + 1)
                                    .is_some_and(|next| valid_letter(*next)))
                    })
                {
                    return Err(Failure::usage());
                }
                Ok(Some(Selector::Name(name.to_owned())))
            }
            (None, Some(value)) => {
                if !value.starts_with(|c: char| c.is_ascii_digit() && c != '0')
                    || !value.bytes().all(|c| c.is_ascii_digit())
                {
                    return Err(Failure::usage());
                }
                let id = value.parse::<u64>().map_err(|_| Failure::usage())?;
                if id > 9_007_199_254_740_991 {
                    return Err(Failure::usage());
                }
                Ok(Some(Selector::Id(id)))
            }
            _ => Err(Failure::usage()),
        }
    }
}

/// Parse only syntax. This function never opens storage, browsers or connections.
pub fn parse(argv: &[String]) -> Result<Invocation, Failure> {
    if argv.first().is_some_and(|word| word == "fx") {
        let options = Options {
            json: false,
            no_input: false,
        };
        // Through the launcher, `grida fx --help` is FX's own help; run directly, this
        // executable describes how `grida fx` is reached.
        let command = match &argv[1..] {
            [flag] if flag == "--help" || flag == "-h" => Command::Help(Topic::Fx),
            _ => Command::Fx,
        };
        return Ok(Invocation { options, command });
    }
    let tokens = Tokens::parse(argv)?;
    let options = Options {
        json: tokens.flag("json"),
        no_input: tokens.flag("no-input"),
    };
    let words = tokens.values("words").unwrap_or_default();
    let topic = words.join(" ");
    let invocation = |command| Ok(Invocation { options, command });
    if words.first().is_some_and(|word| word == "help") {
        tokens.allowed(false, &["help"])?;
        return invocation(Command::Help(Topic::parse(&words[1..].join(" "))?));
    }
    if tokens.flag("help") || (topic.is_empty() && !tokens.flag("version")) {
        tokens.allowed(false, &["help"])?;
        return invocation(Command::Help(Topic::parse(&topic)?));
    }
    if tokens.flag("version") {
        tokens.allowed(false, &["version"])?;
        if !topic.is_empty() {
            return Err(Failure::usage());
        }
        return invocation(Command::Version);
    }
    if words.first().is_some_and(|word| word == "docs") {
        tokens.allowed(false, &[])?;
        return invocation(Command::Docs(Topic::parse(&words[1..].join(" "))?));
    }
    if [
        "auth",
        "account",
        "auth storage",
        "ai",
        "ai models",
        "ai providers",
        "ai voices",
        "ai rigging",
        "ai jobs",
        "agent",
        "agent chat",
    ]
    .contains(&topic.as_str())
    {
        tokens.allowed(false, &[])?;
        return invocation(Command::Help(Topic::parse(&topic)?));
    }
    let command = match topic.as_str() {
        "agent run" | "agent serve" => Command::Agent(parse_agent(&tokens, topic == "agent run")?),
        "agent run-external" => Command::AgentExternal(parse_external_agent(&tokens)?),
        "agent chat list" | "agent chat status" | "agent chat new" | "agent chat send" => {
            Command::AgentChat(parse_chat(&tokens, &topic)?)
        }
        "ai rigging list" => {
            tokens.allowed(true, &["provider", "feature"])?;
            Command::RiggingList {
                provider: tokens
                    .value("provider")
                    .map(MeshProvider::parse)
                    .transpose()?,
                feature: tokens
                    .value("feature")
                    .map(MeshFeature::parse)
                    .transpose()?,
            }
        }
        "ai rigging inspect" => {
            tokens.allowed(true, &["provider", "feature", "model"])?;
            let provider = MeshProvider::parse(tokens.required("provider")?)?;
            let operation = match MeshFeature::parse(tokens.required("feature")?)? {
                MeshFeature::Check if tokens.value("model").is_none() => MeshOperation::Check,
                MeshFeature::Rig => MeshOperation::Rig {
                    model: rigging_value(tokens.required("model")?)?,
                },
                _ => return Err(Failure::usage()),
            };
            Command::RiggingInspect {
                provider,
                operation,
            }
        }
        "ai rigging check" | "ai rigging run" => parse_rigging(&tokens, topic == "ai rigging run")?,
        "auth login" => {
            tokens.allowed(true, &["storage", "no-browser"])?;
            if options.json || options.no_input {
                return Err(Failure {
                    code: FailureCode::InteractionRequired,
                    message: "Login needs browser interaction. Run grida auth login without --json or --no-input.",
                });
            }
            Command::AuthLogin {
                storage: tokens.value("storage").map(Storage::parse).transpose()?,
                no_browser: tokens.flag("no-browser"),
            }
        }
        "account credits" => {
            tokens.allowed(true, &["org", "org-id"])?;
            Command::AccountCredits(tokens.organization()?)
        }
        "ai providers list" => {
            tokens.allowed(true, &[])?;
            Command::ProvidersList
        }
        "ai models list" => {
            tokens.allowed(
                true,
                &[
                    "provider",
                    "modality",
                    "kind",
                    "available",
                    "local-image",
                    "org",
                    "org-id",
                ],
            )?;
            let provider = tokens.value("provider").map(Provider::parse).transpose()?;
            let kind = tokens.value("kind").map(Kind::parse).transpose()?;
            let modality = tokens.value("modality").map(Modality::parse).transpose()?;
            let available = tokens.flag("available");
            let selector = tokens.organization()?;
            if (available && provider.is_none())
                || (selector.is_some() && (!available || provider != Some(Provider::Grida)))
            {
                return Err(Failure::usage());
            }
            Command::ModelsList {
                provider,
                kind,
                modality,
                available,
                local_image: tokens.flag("local-image"),
                selector,
            }
        }
        "ai jobs get" => {
            tokens.allowed(true, &["provider", "job-id", "out", "key-stdin"])?;
            let id = tokens.required("job-id")?;
            if tokens.required("provider")? != "gg"
                || !grida_ai::gateway_id(id)
                || tokens
                    .value("out")
                    .is_some_and(|value| value.is_empty() || value.contains('\0'))
            {
                return Err(Failure::usage());
            }
            Command::GatewayJob {
                job_id: id.into(),
                out: tokens.value("out").map(str::to_owned),
                key_stdin: tokens.flag("key-stdin"),
            }
        }
        "ai voices list" => {
            tokens.allowed(true, &["provider", "key-stdin"])?;
            if tokens.value("provider") != Some("elevenlabs") {
                return Err(Failure::usage());
            }
            Command::VoicesList {
                key_stdin: tokens.flag("key-stdin"),
            }
        }
        "ai models inspect" | "ai generate" => parse_media(&tokens, topic == "ai generate")?,
        "auth status" | "auth logout" | "auth storage show" | "account view" => {
            tokens.allowed(true, &[])?;
            match topic.as_str() {
                "auth status" => Command::AuthStatus,
                "auth logout" => Command::AuthLogout,
                "auth storage show" => Command::AuthStorageShow,
                _ => Command::AccountView,
            }
        }
        _ => match words
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice()
        {
            ["init"] if argv.len() == 1 => Command::Help(Topic::Init),
            ["init"] => Command::Init(parse_init(&tokens, None)?),
            ["init", directory] => Command::Init(parse_init(&tokens, Some(directory))?),
            [
                "ai",
                "providers",
                action @ ("configure" | "remove"),
                provider,
            ] => {
                let configure = *action == "configure";
                tokens.allowed(true, if configure { &["key-stdin"] } else { &[] })?;
                let provider = Provider::parse(provider)?;
                if provider == Provider::Grida {
                    return Err(Failure::usage());
                }
                if configure {
                    let key_stdin = tokens.flag("key-stdin");
                    if !key_stdin && (options.json || options.no_input) {
                        return Err(Failure {
                            code: FailureCode::InteractionRequired,
                            message: "Use --key-stdin to configure a provider without terminal interaction.",
                        });
                    }
                    Command::ProvidersConfigure {
                        provider,
                        key_stdin,
                    }
                } else {
                    Command::ProvidersRemove(provider)
                }
            }
            ["auth", "storage", "migrate", backend] => {
                tokens.allowed(true, &[])?;
                Command::AuthStorageMigrate(Storage::parse(backend)?)
            }
            _ => return Err(Failure::usage()),
        },
    };
    invocation(command)
}

fn parse_init(tokens: &Tokens, directory: Option<&str>) -> Result<InitArgs, Failure> {
    tokens.allowed(true, &["example", "registry", "sha256"])?;
    let example = tokens.required("example")?;
    let registry = tokens.value("registry");
    let sha256 = tokens.value("sha256");
    if directory.is_some_and(|path| path.trim().is_empty() || has_control_or_format(path))
        || !valid_id(example)
        || registry.is_some_and(|url| !valid_registry(url))
        || sha256.is_some_and(|digest| !valid_digest(digest))
    {
        return Err(Failure::usage());
    }
    Ok(InitArgs {
        directory: directory.map(str::to_owned),
        example: example.to_owned(),
        registry: registry.map(str::to_owned),
        sha256: sha256.map(str::to_owned),
    })
}

fn parse_chat(tokens: &Tokens, topic: &str) -> Result<ChatCommand, Failure> {
    let path = |value: &str| {
        let path = PathBuf::from(value);
        (path.is_absolute() && value.len() <= 4096 && !value.chars().any(char::is_control))
            .then_some(path)
            .ok_or_else(Failure::usage)
    };
    let cursor = |name| {
        tokens
            .value(name)
            .map(|value| {
                (!value.is_empty() && value.len() <= 4096 && !has_control_or_format(value))
                    .then(|| value.to_owned())
                    .ok_or_else(Failure::usage)
            })
            .transpose()
    };
    let target = || {
        let session = SessionId::new(tokens.required("session")?).map_err(|_| Failure::usage())?;
        let owner = tokens
            .value("owner-id")
            .map(ConversationOwnerId::new)
            .transpose()
            .map_err(|_| Failure::usage())?;
        Ok::<_, Failure>((session, owner))
    };
    let cwd = path(tokens.required("cwd")?)?;
    let socket = tokens.value("socket").map(path).transpose()?;
    let action = match topic {
        "agent chat list" => {
            tokens.allowed(true, &["cwd", "socket", "archived", "limit", "cursor"])?;
            let limit = tokens
                .value("limit")
                .map(|value| {
                    value
                        .parse::<u8>()
                        .ok()
                        .filter(|n| {
                            (1..=32).contains(n) && value.bytes().all(|b| b.is_ascii_digit())
                        })
                        .ok_or_else(Failure::usage)
                })
                .transpose()?;
            ChatAction::List {
                archived: tokens.flag("archived"),
                limit,
                cursor: cursor("cursor")?,
            }
        }
        "agent chat status" => {
            tokens.allowed(
                true,
                &[
                    "cwd",
                    "socket",
                    "session",
                    "owner-id",
                    "input-id",
                    "after-cursor",
                ],
            )?;
            let (session, owner_id) = target()?;
            ChatAction::Status {
                session,
                owner_id,
                input_id: tokens
                    .value("input-id")
                    .map(ChangeId::new)
                    .transpose()
                    .map_err(|_| Failure::usage())?,
                after_cursor: cursor("after-cursor")?,
            }
        }
        "agent chat new" | "agent chat send" => {
            let destination = if topic == "agent chat new" {
                tokens.allowed(
                    true,
                    &[
                        "cwd",
                        "socket",
                        "text",
                        "request-id",
                        "receipt-only",
                        "title",
                    ],
                )?;
                let title = tokens.value("title");
                if title.is_some_and(|s| {
                    s.trim().is_empty() || s.len() > 256 || s.chars().any(char::is_control)
                }) {
                    return Err(Failure::usage());
                }
                ChatDestination::New {
                    title: title.map(str::to_owned),
                }
            } else {
                tokens.allowed(
                    true,
                    &[
                        "cwd",
                        "socket",
                        "text",
                        "request-id",
                        "receipt-only",
                        "session",
                        "owner-id",
                    ],
                )?;
                let (session, owner_id) = target()?;
                ChatDestination::Existing { session, owner_id }
            };
            let text = tokens.value("text");
            let receipt_only = tokens.flag("receipt-only");
            let request_id = tokens
                .value("request-id")
                .map(ChangeId::new)
                .transpose()
                .map_err(|_| Failure::usage())?;
            if (receipt_only && request_id.is_none()) || text.is_some_and(|s| !valid_chat_text(s)) {
                return Err(Failure::usage());
            }
            ChatAction::Message {
                destination,
                text: text.map(str::to_owned),
                request_id,
                receipt_only,
            }
        }
        _ => return Err(Failure::usage()),
    };
    Ok(ChatCommand {
        cwd,
        socket,
        action,
    })
}

fn parse_agent(tokens: &Tokens, run: bool) -> Result<AgentCommand, Failure> {
    let mut allowed = vec![
        "provider",
        "state-dir",
        "model",
        "max-output-tokens",
        "org",
        "org-id",
        "no-input",
    ];
    if run {
        allowed.extend([
            "cwd",
            "session",
            "prompt",
            "input-png",
            "input-file",
            "initial-title",
            "skill",
            "questions",
            "questions-v2",
            "deadline-ms",
        ]);
    } else {
        allowed.push("stdio");
    }
    tokens.allowed(false, &allowed)?;
    if tokens.required("provider")? != "grida" || (!run && !tokens.flag("stdio")) {
        return Err(Failure::usage());
    }
    if tokens.seen("input-png") && tokens.seen("input-file") {
        return Err(Failure::usage());
    }
    let questions = match (tokens.flag("questions"), tokens.flag("questions-v2")) {
        (false, false) => RunQuestions::Disabled,
        (true, false) => RunQuestions::Singleton,
        (false, true) => RunQuestions::Batch,
        (true, true) => return Err(Failure::usage()),
    };
    let absolute = |name| {
        let value = PathBuf::from(tokens.required(name)?);
        value
            .is_absolute()
            .then_some(value)
            .ok_or_else(Failure::usage)
    };
    let integer = |name, default, maximum| {
        let value = tokens
            .value(name)
            .unwrap_or(default)
            .parse::<u64>()
            .map_err(|_| Failure::usage())?;
        (value > 0 && value <= maximum)
            .then_some(value)
            .ok_or_else(Failure::usage)
    };
    Ok(AgentCommand {
        state_dir: absolute("state-dir")?,
        model: ModelId::new(tokens.required("model")?).map_err(|_| Failure::usage())?,
        max_output_tokens: integer("max-output-tokens", "4096", 65_536)?,
        selector: tokens.organization()?,
        action: if run {
            AgentAction::Run(Box::new(AgentRunArgs {
                cwd: absolute("cwd")?,
                session: tokens
                    .value("session")
                    .map(SessionId::new)
                    .transpose()
                    .map_err(|_| Failure::usage())?,
                prompt: tokens.value("prompt").map(str::to_owned),
                initial_title: tokens.value("initial-title").map(str::to_owned),
                input_png: tokens.value("input-png").map(PathBuf::from),
                input_file: tokens.value("input-file").map(PathBuf::from),
                skills: tokens
                    .values("skill")
                    .unwrap_or_default()
                    .into_iter()
                    .map(grida_agent::skills::SkillReference::named)
                    .collect::<agent_kit_core::Result<_>>()
                    .map_err(|_| Failure::usage())?,
                questions,
                deadline_ms: integer("deadline-ms", "120000", 600_000)?,
            }))
        } else {
            AgentAction::ServeStdio
        },
    })
}

fn parse_external_agent(tokens: &Tokens) -> Result<ExternalAgentCommand, Failure> {
    tokens.allowed(
        false,
        &["state-dir", "profile", "prompt", "deadline-ms", "no-input"],
    )?;
    let state_dir = PathBuf::from(tokens.required("state-dir")?);
    let profile = PathBuf::from(tokens.required("profile")?);
    let deadline_ms = tokens
        .value("deadline-ms")
        .unwrap_or("120000")
        .parse::<u64>()
        .map_err(|_| Failure::usage())?;
    if !state_dir.is_absolute() || !profile.is_absolute() || !(1..=600_000).contains(&deadline_ms) {
        return Err(Failure::usage());
    }
    Ok(ExternalAgentCommand {
        state_dir,
        profile,
        prompt: tokens.value("prompt").map(str::to_owned),
        deadline_ms,
    })
}

fn parse_rigging(tokens: &Tokens, run: bool) -> Result<Command, Failure> {
    let mut allowed = vec!["provider", "mesh", "input", "key-stdin", "org", "org-id"];
    if run {
        allowed.extend(["model", "out", "rig-type", "spec", "retry-submission"]);
    }
    tokens.allowed(true, &allowed)?;
    let provider = MeshProvider::parse(tokens.required("provider")?)?;
    let mesh = tokens.value("mesh").map(rigging_value).transpose()?;
    let input = tokens.value("input").map(rigging_value).transpose()?;
    let key_stdin = tokens.flag("key-stdin");
    let selector = tokens.organization()?;
    if (key_stdin && provider == MeshProvider::Grida)
        || (selector.is_some() && provider != MeshProvider::Grida)
    {
        return Err(Failure::usage());
    }
    let source = match (mesh, input) {
        (Some(path), None) if path != "-" => MeshSource::Mesh(path),
        (None, Some(input)) if json_source(&input) && !(key_stdin && input == "-") => {
            MeshSource::Json(input)
        }
        _ => return Err(Failure::usage()),
    };
    if !run {
        return Ok(Command::RiggingCheck {
            provider,
            source,
            key_stdin,
            selector,
        });
    }
    if matches!(source, MeshSource::Json(_)) && (tokens.seen("rig-type") || tokens.seen("spec")) {
        return Err(Failure::usage());
    }
    let model = rigging_value(tokens.required("model")?)?;
    let out = rigging_value(tokens.required("out")?)?;
    let source = match source {
        MeshSource::Json(input) => RiggingSource::Json(input),
        MeshSource::Mesh(path) => RiggingSource::Mesh {
            path,
            rig_type: rigging_value(tokens.required("rig-type")?)?,
            spec: rigging_value(tokens.required("spec")?)?,
        },
    };
    let retry_submission = retry_submission(tokens, provider == MeshProvider::Gg)?;
    Ok(Command::RiggingRun {
        provider,
        model,
        source,
        out,
        retry_submission,
        key_stdin,
        selector,
    })
}

fn parse_media(tokens: &Tokens, generate: bool) -> Result<Command, Failure> {
    let mut allowed = vec!["provider", "model", "kind", "variant"];
    if generate {
        allowed.extend([
            "input",
            "out",
            "key-stdin",
            "org",
            "org-id",
            "retry-submission",
            "file",
        ]);
        allowed.extend(REQUEST_FLAGS);
    }
    tokens.allowed(true, &allowed)?;
    let provider = Provider::parse(tokens.required("provider")?)?;
    let model = tokens.required("model")?;
    if model.is_empty() || model.encode_utf16().count() > 256 || has_control_or_format(model) {
        return Err(Failure::usage());
    }
    let model = ModelSelection {
        provider,
        model: model.to_owned(),
        kind: tokens.value("kind").map(Kind::parse).transpose()?,
        variant: tokens.value("variant").map(Variant::parse).transpose()?,
    };
    if !generate {
        return Ok(Command::ModelsInspect(model));
    }
    let input = tokens.value("input");
    let out = tokens.required("out")?;
    let key_stdin = tokens.flag("key-stdin");
    let selector = tokens.organization()?;
    let has_request = REQUEST_FLAGS.iter().any(|name| tokens.seen(name));
    if input.is_some_and(|value| !json_source(value) || value.contains('\0'))
        || (input.is_none() && !has_request)
        || (input.is_some() && has_request)
        || out.is_empty()
        || out.contains('\0')
        || (key_stdin && (input == Some("-") || provider == Provider::Grida))
        || (selector.is_some() && provider != Provider::Grida)
    {
        return Err(Failure::usage());
    }
    let source = if let Some(input) = input {
        GenerationSource::Json(input.to_owned())
    } else {
        GenerationSource::Flags(request_values(tokens)?)
    };
    if let GenerationSource::Flags(request) = &source
        && key_stdin
        && (request.prompt_file.as_deref() == Some("-")
            || request.text_file.as_deref() == Some("-"))
    {
        return Err(Failure {
            code: FailureCode::InvalidUsage,
            message: "Only one input can read stdin; use a file for the other input.",
        });
    }
    let retry_submission = retry_submission(tokens, provider == Provider::Gg)?;
    let mut gateway_files = Vec::new();
    if let Some(values) = tokens.values("file") {
        if provider != Provider::Gg || !matches!(source, GenerationSource::Json(_)) {
            return Err(Failure::usage());
        }
        for value in values {
            let (field, path) = value.split_once('=').ok_or_else(Failure::usage)?;
            if field.is_empty() || path.is_empty() || path.contains('\0') {
                return Err(Failure::usage());
            }
            gateway_files.push(Parameter {
                field: field.to_owned(),
                value: path.to_owned(),
            });
        }
    }
    Ok(Command::Generate {
        model,
        source,
        out: out.to_owned(),
        retry_submission,
        gateway_files,
        key_stdin,
        selector,
    })
}

fn retry_submission(tokens: &Tokens, standalone: bool) -> Result<Option<String>, Failure> {
    tokens
        .value("retry-submission")
        .map(|path| {
            if !standalone || !path.starts_with('@') || !json_source(path) || path.contains('\0') {
                return Err(Failure::usage());
            }
            Ok(path.to_owned())
        })
        .transpose()
}

fn request_values(tokens: &Tokens) -> Result<Request, Failure> {
    let source = |name| -> Result<Option<String>, Failure> {
        tokens
            .value(name)
            .map(|value| {
                if value.is_empty() || value.contains('\0') {
                    Err(Failure::usage())
                } else {
                    Ok(value.to_owned())
                }
            })
            .transpose()
    };
    let prompt = tokens.value("prompt").map(str::to_owned);
    let prompt_file = source("prompt-file")?;
    let text = tokens.value("text").map(str::to_owned);
    let text_file = source("text-file")?;
    let references = tokens.values("reference");
    let image = source("image")?;
    if (prompt.is_some() && prompt_file.is_some())
        || (text.is_some() && text_file.is_some())
        || ((prompt.is_some() || prompt_file.is_some()) && (text.is_some() || text_file.is_some()))
        || (references.is_some() && image.is_some())
        || image.as_deref() == Some("-")
        || references.as_ref().is_some_and(|items| {
            items
                .iter()
                .any(|v| v.is_empty() || v == "-" || v.contains('\0'))
        })
    {
        return Err(Failure::usage());
    }
    let mut fields = HashSet::new();
    let mut parameters = Vec::new();
    for entry in tokens.values("param").unwrap_or_default() {
        let invalid = || Failure {
            code: FailureCode::InvalidUsage,
            message: "Use --param FIELD=VALUE once per advertised scalar field.",
        };
        let (field, value) = entry.split_once('=').ok_or_else(invalid)?;
        if !field.starts_with(|c: char| c.is_ascii_lowercase())
            || !field
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            || !fields.insert(field.to_owned())
        {
            return Err(invalid());
        }
        parameters.push(Parameter {
            field: field.to_owned(),
            value: value.to_owned(),
        });
    }
    Ok(Request {
        prompt,
        prompt_file,
        text,
        text_file,
        references,
        image,
        voice: tokens.value("voice").map(str::to_owned),
        parameters,
    })
}

fn json_source(value: &str) -> bool {
    value == "-" || (value.starts_with('@') && value.len() > 1)
}
fn rigging_value(value: &str) -> Result<String, Failure> {
    if value.is_empty() || has_control_or_format(value) {
        Err(Failure::usage())
    } else {
        Ok(value.to_owned())
    }
}
fn has_control_or_format(value: &str) -> bool {
    value.chars().any(|character| {
        matches!(
            get_general_category(character),
            GeneralCategory::Control | GeneralCategory::Format
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Absolute on each platform, as the agent's directories must be.
    #[cfg(windows)]
    const STATE_DIR: &str = "--state-dir=C:\\state";
    #[cfg(not(windows))]
    const STATE_DIR: &str = "--state-dir=/state";
    #[cfg(windows)]
    const CWD: &str = "--cwd=C:\\workspace";
    #[cfg(not(windows))]
    const CWD: &str = "--cwd=/workspace";

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }
    fn parsed(values: &[&str]) -> Invocation {
        parse(&args(values)).unwrap()
    }

    #[test]
    fn init_help_is_offline_and_a_directory_is_one_argument() {
        for argv in [vec!["init"], vec!["init", "--help"], vec!["help", "init"]] {
            assert_eq!(parsed(&argv).command, Command::Help(Topic::Init));
        }
        assert_eq!(
            parsed(&["docs", "init"]).command,
            Command::Docs(Topic::Init)
        );
        assert_eq!(
            parsed(&["init", "--example", "film-tom-tom"]).command,
            Command::Init(InitArgs {
                directory: None,
                example: "film-tom-tom".into(),
                registry: None,
                sha256: None,
            })
        );
        let pin = "ab".repeat(32);
        let registry = "https://example.org/registry/v1/index.json";
        let invocation = parsed(&[
            "--json",
            "init",
            "--example=film-tom-tom",
            "my film",
            "--registry",
            registry,
            "--sha256",
            &pin,
            "--no-input",
        ]);
        assert!(invocation.options.json && invocation.options.no_input);
        assert_eq!(
            invocation.command,
            Command::Init(InitArgs {
                directory: Some("my film".into()),
                example: "film-tom-tom".into(),
                registry: Some(registry.into()),
                sha256: Some(pin),
            })
        );
    }

    #[test]
    fn init_accepts_registry_ids_without_a_project_type_prefix() {
        for id in ["starter", "2026-kit", "brand-assets-2"] {
            assert!(matches!(
                parsed(&["init", "--example", id]).command,
                Command::Init(args) if args.example == id
            ));
        }
        for id in ["Starter", "-kit", "kit-", "kit--2", "kit_2"] {
            let argv = args(&["init", &format!("--example={id}")]);
            assert_eq!(parse(&argv).unwrap_err(), Failure::usage(), "{id}");
        }
    }

    #[test]
    fn init_rejects_invalid_arguments_before_accessing_the_registry() {
        let example = "--example=film-tom-tom";
        for argv in [
            vec!["init", "my-film"],
            vec!["init", "--json"],
            vec!["init", "--registry=https://example.org/index.json"],
            vec!["init", "--example="],
            vec!["init", "--example=../project"],
            vec!["init", example, example],
            vec!["init", example, ""],
            vec!["init", example, "my\nfilm"],
            vec!["init", example, "one", "two"],
            vec!["init", example, "--sha256=deadbeef"],
            vec!["init", example, "--registry=http://example.org/index.json"],
            vec!["init", example, "--registry=https://user@example.org/file"],
            vec!["init", example, "--registry=https://example.org/file?token"],
            vec!["init", example, "--registry=https://example.org/file#v1"],
            vec!["init", example, "--force"],
            vec!["init", example, "--key-stdin"],
            vec!["init", example, "--provider=grida"],
            vec!["auth", "status", example],
        ] {
            assert_eq!(
                parse(&args(&argv)).unwrap_err(),
                Failure::usage(),
                "{argv:?}"
            );
        }
    }

    #[test]
    fn saved_chat_commands_keep_their_own_help_and_require_an_absolute_workspace() {
        assert_eq!(
            parsed(&["agent", "chat"]).command,
            Command::Help(Topic::AgentChat)
        );
        for (name, topic) in [
            ("list", Topic::AgentChatList),
            ("new", Topic::AgentChatNew),
            ("send", Topic::AgentChatSend),
            ("status", Topic::AgentChatStatus),
        ] {
            assert_eq!(
                parsed(&["help", "agent", "chat", name]).command,
                Command::Help(topic)
            );
            assert_eq!(
                parsed(&["docs", "agent", "chat", name]).command,
                Command::Docs(topic)
            );
            assert_eq!(topic.docs_url(), "https://grida.co/docs/cli/agent");
            assert!(
                topic
                    .help()
                    .contains(&format!("grida agent chat {name} --cwd DIRECTORY"))
            );
            let mut argv = args(&["agent", "chat", name]);
            if matches!(name, "send" | "status") {
                argv.push("--session=s".into());
            }
            assert!(parse(&argv).is_err());
            argv.push("--cwd=relative".into());
            assert!(parse(&argv).is_err());
            *argv.last_mut().unwrap() = CWD.into();
            assert!(matches!(
                parse(&argv).unwrap().command,
                Command::AgentChat(_)
            ));
        }
    }

    #[test]
    fn saved_chat_flags_cannot_select_credentials_execution_or_sender_authority() {
        for flag in [
            "--provider=grida",
            "--model=secret",
            "--org=demo",
            "--profile=profile",
            STATE_DIR,
            "--speed=fast",
            "--effort=low",
            "--origin=forged",
            "--caller=a",
            "--steer",
            "--approve",
            "--prompt=text",
            "--key-stdin",
            "--skill=test",
            "--input=@raw",
            "--socket=https://example.com",
            "--socket=./cli.sock",
            "--title=other",
            "--input-id=other",
            "--cursor=other",
            "--archived",
            "--receipt-only",
        ] {
            let argv = args(&["agent", "chat", "send", CWD, "--session=s", flag]);
            assert_eq!(parse(&argv).unwrap_err(), Failure::usage(), "{flag}");
        }
        for argv in [
            vec!["list", "--limit=0"],
            vec!["list", "--limit=33"],
            vec!["list", "--limit=+1"],
            vec!["list", "--cursor="],
            vec!["list", "--after-cursor=c"],
            vec!["list", "--session=s"],
            vec!["read", "--session=s"],
            vec!["new", "--owner-id=o"],
            vec!["new", "--receipt-only"],
            vec!["new", "--text=   "],
            vec!["new", "--title=bad\nname"],
            vec!["new", "--request-id=bad id"],
            vec!["send", "--text=test"],
            vec!["status", "--input-id=i"],
            vec!["status", "--session=s", "--request-id=r"],
            vec!["status", "--session=s", "--text=secret"],
            vec!["status", "--session=s", "--session=t"],
            vec!["status", "--session=s", "--input-id="],
        ] {
            let mut values = args(&["agent", "chat", CWD]);
            values.extend(args(&argv));
            assert_eq!(parse(&values).unwrap_err(), Failure::usage(), "{argv:?}");
        }
    }

    #[test]
    fn saved_chat_options_are_bounded_in_utf8_bytes_before_connecting() {
        for (command, flag, limit) in [
            ("new", "text", CHAT_TEXT_BYTES),
            ("new", "title", 256),
            ("list", "cursor", 4096),
        ] {
            let mut argv = args(&["--json", "agent", CWD, "chat", command, "--no-input"]);
            argv.push(format!("--{flag}={}", "é".repeat(limit / 2)));
            assert_eq!(
                parse(&argv).unwrap().options,
                Options {
                    json: true,
                    no_input: true
                }
            );
            argv.last_mut().unwrap().push('x');
            assert_eq!(parse(&argv).unwrap_err(), Failure::usage());
        }
    }

    #[test]
    fn fx_belongs_to_grida_fx_and_its_arguments_are_not_read() {
        for argv in [
            vec!["fx"],
            vec!["fx", "--help", "run"],
            vec!["fx", "run", "--help"],
            vec!["fx", "run", "case", "--live", "--max-usd", "2", "--json"],
            vec!["fx", "--definitely-not-a-grida-flag", "secret-token"],
        ] {
            let invocation = parsed(&argv);
            assert_eq!(invocation.command, Command::Fx);
            assert!(!invocation.options.json && !invocation.options.no_input);
        }
        assert_eq!(parsed(&["help", "fx"]).command, Command::Help(Topic::Fx));
        assert_eq!(parsed(&["fx", "--help"]).command, Command::Help(Topic::Fx));
        assert_eq!(parsed(&["fx", "-h"]).command, Command::Help(Topic::Fx));
        assert_eq!(parsed(&["docs", "fx"]).command, Command::Docs(Topic::Fx));
        // Only the first word selects FX.
        assert_eq!(parse(&args(&["ai", "fx"])).unwrap_err(), Failure::usage());
        assert_eq!(Failure::launcher_required().code.exit_code(), 1);
    }

    #[test]
    fn options_can_precede_follow_and_interrupt_command_words() {
        let expected = parsed(&[
            "ai",
            "models",
            "inspect",
            "--provider",
            "fal",
            "--model",
            "model",
            "--json",
        ]);
        assert_eq!(
            parsed(&[
                "--json",
                "ai",
                "models",
                "--provider=fal",
                "inspect",
                "--model=model"
            ]),
            expected
        );
        assert_eq!(
            parsed(&[
                "--provider=fal",
                "--model=model",
                "ai",
                "models",
                "inspect",
                "--json"
            ]),
            expected
        );
        assert_eq!(
            parsed(&["help", "ai", "providers", "configure", "tripo"]).command,
            Command::Help(Topic::ProvidersConfigure)
        );
    }

    #[test]
    fn agent_run_accepts_one_headless_attachment() {
        let arguments = [
            "agent",
            "run",
            "--provider=grida",
            "--model=openai/gpt-5.6-sol",
            STATE_DIR,
            CWD,
            "--initial-title=Draft",
            "--input-png=example.png",
        ];
        let Command::Agent(AgentCommand {
            action: AgentAction::Run(run),
            ..
        }) = parsed(&arguments).command
        else {
            panic!("expected agent run");
        };
        assert_eq!(run.input_png, Some(PathBuf::from("example.png")));
        assert_eq!(run.initial_title.as_deref(), Some("Draft"));
        let mut file_arguments = arguments.to_vec();
        file_arguments.pop();
        file_arguments.push("--input-file=document.pdf");
        let Command::Agent(AgentCommand {
            action: AgentAction::Run(run),
            ..
        }) = parsed(&file_arguments).command
        else {
            panic!("expected agent run");
        };
        assert_eq!(run.input_file, Some(PathBuf::from("document.pdf")));
        let mut duplicate = arguments.to_vec();
        duplicate.push("--input-png=other.png");
        assert!(parse(&args(&duplicate)).is_err());
        let mut conflicting = arguments.to_vec();
        conflicting.push("--input-file=document.pdf");
        assert!(parse(&args(&conflicting)).is_err());
        assert!(
            parse(&args(&[
                "agent",
                "serve",
                "--provider=grida",
                "--model=openai/gpt-5.6-sol",
                STATE_DIR,
                "--stdio",
                "--input-png=example.png",
            ]))
            .is_err()
        );
    }

    #[test]
    fn agent_run_selects_the_question_output_contract() {
        let base = [
            "agent",
            "run",
            "--provider=grida",
            "--model=fixture",
            STATE_DIR,
            CWD,
        ];
        for (flag, expected) in [
            (None, RunQuestions::Disabled),
            (Some("--questions"), RunQuestions::Singleton),
            (Some("--questions-v2"), RunQuestions::Batch),
        ] {
            let mut arguments = base.to_vec();
            arguments.extend(flag);
            let Command::Agent(AgentCommand {
                action: AgentAction::Run(run),
                ..
            }) = parsed(&arguments).command
            else {
                panic!("expected agent run");
            };
            assert_eq!(run.questions, expected);
        }

        let mut conflicting = base.to_vec();
        conflicting.extend(["--questions", "--questions-v2"]);
        assert_eq!(parse(&args(&conflicting)).unwrap_err(), Failure::usage());
    }

    #[test]
    fn agent_run_accepts_repeated_named_skill_references() {
        let invocation = parsed(&[
            "agent",
            "run",
            "--provider=grida",
            "--model=fixture",
            STATE_DIR,
            CWD,
            "--skill=slides",
            "--skill=svg",
        ]);
        let Command::Agent(AgentCommand {
            action: AgentAction::Run(run),
            ..
        }) = invocation.command
        else {
            panic!("expected agent run");
        };
        assert_eq!(
            run.skills
                .iter()
                .map(|skill| skill.name())
                .collect::<Vec<_>>(),
            ["slides", "svg"]
        );
        assert_eq!(
            parse(&args(&[
                "agent",
                "run",
                "--provider=grida",
                "--model=fixture",
                STATE_DIR,
                CWD,
                "--skill=../outside",
            ]))
            .unwrap_err(),
            Failure::usage()
        );
    }

    #[test]
    fn external_agent_uses_an_explicit_private_profile_instead_of_gateway_options() {
        let root = std::env::temp_dir();
        let state = root.join("external-state");
        let profile = root.join("external-acp.json");
        let state_flag = format!("--state-dir={}", state.display());
        let profile_flag = format!("--profile={}", profile.display());
        let base = ["agent", "run-external", &state_flag, &profile_flag];
        assert_eq!(
            parsed(&base).command,
            Command::AgentExternal(ExternalAgentCommand {
                state_dir: state,
                profile,
                prompt: None,
                deadline_ms: 120_000,
            })
        );
        for unsupported in [
            "--provider=grida",
            "--org-id=5",
            "--json",
            "--deadline-ms=0",
        ] {
            let mut rejected = base.to_vec();
            rejected.push(unsupported);
            assert_eq!(parse(&args(&rejected)).unwrap_err(), Failure::usage());
        }
        let relative = ["agent", "run-external", &state_flag, "--profile=peer.json"];
        assert_eq!(parse(&args(&relative)).unwrap_err(), Failure::usage());
    }

    #[test]
    fn repeated_request_values_retain_order_and_values() {
        let invocation = parsed(&[
            "ai",
            "generate",
            "--provider=fal",
            "--model=model",
            "--out=./out",
            "--prompt=",
            "--reference=./a",
            "--reference=./b",
            "--param=size=3=4",
            "--param=count=",
        ]);
        let Command::Generate {
            source: GenerationSource::Flags(request),
            ..
        } = invocation.command
        else {
            panic!("Expected request-building flags")
        };
        assert_eq!(request.prompt.as_deref(), Some(""));
        assert_eq!(
            request.references,
            Some(vec!["./a".to_owned(), "./b".to_owned()])
        );
        assert_eq!(
            request.parameters,
            vec![
                Parameter {
                    field: "size".to_owned(),
                    value: "3=4".to_owned()
                },
                Parameter {
                    field: "count".to_owned(),
                    value: "".to_owned()
                }
            ]
        );
        for values in [
            vec!["--help", "-h"],
            vec!["auth", "status", "--json", "--json"],
            vec!["ai", "models", "list", "--provider=fal", "--provider=tripo"],
        ] {
            assert_eq!(parse(&args(&values)).unwrap_err(), Failure::usage());
        }
    }

    #[test]
    fn organization_names_and_ids_are_distinct_and_bounded() {
        assert_eq!(
            parsed(&["account", "credits", "--org=123"]).command,
            Command::AccountCredits(Some(Selector::Name("123".to_owned())))
        );
        assert_eq!(
            parsed(&["account", "credits", "--org-id=9007199254740991"]).command,
            Command::AccountCredits(Some(Selector::Id(9_007_199_254_740_991)))
        );
        for option in [
            "--org-id=9007199254740992",
            "--org-id=01",
            "--org-id=0",
            "--org-id=-1",
            "--org=a--b",
            "--org=-a",
            "--org=a-",
            "--org=À",
        ] {
            assert_eq!(
                parse(&args(&["account", "credits", option])).unwrap_err(),
                Failure::usage()
            );
        }
        assert!(parse(&args(&["account", "credits", "--org=a-b-2"])).is_ok());
        assert!(parse(&args(&["account", "credits", "--org=name", "--org-id=1"])).is_err());
    }

    #[test]
    fn model_bound_counts_utf16_and_rejects_unicode_control_categories() {
        let prefix = args(&["ai", "models", "inspect", "--provider=fal", "--model"]);
        for (model, accepted) in [
            ("雪".repeat(256), true),
            ("雪".repeat(257), false),
            ("😀".repeat(128), true),
            ("😀".repeat(129), false),
            ("a\u{200b}".to_owned(), false),
            ("a\u{85}".to_owned(), false),
            ("a\u{2028}".to_owned(), true),
        ] {
            let mut argv = prefix.clone();
            argv.push(model);
            assert_eq!(parse(&argv).is_ok(), accepted);
        }
    }

    #[test]
    fn stdin_and_input_alternatives_are_owned_by_one_source() {
        let prefix = [
            "ai",
            "generate",
            "--provider=tripo",
            "--model=model",
            "--out=./out",
        ];
        let with = |tail: &[&str]| args(&prefix.iter().chain(tail).copied().collect::<Vec<_>>());
        assert!(parse(&with(&["--input=-"])).is_ok());
        assert!(parse(&with(&["--input=@request.json", "--key-stdin"])).is_ok());
        assert!(parse(&with(&["--prompt-file=prompt.txt", "--key-stdin"])).is_ok());
        assert_eq!(
            parse(&with(&["--input=-", "--key-stdin"])).unwrap_err(),
            Failure::usage()
        );
        assert_eq!(
            parse(&with(&["--input=@request.json", "--prompt=hello"])).unwrap_err(),
            Failure::usage()
        );
        let error = parse(&with(&["--prompt-file=-", "--key-stdin"])).unwrap_err();
        assert_eq!(
            error.message,
            "Only one input can read stdin; use a file for the other input."
        );
        assert!(parse(&with(&["--prompt=hello", "--text=speech"])).is_err());
    }

    #[test]
    fn grida_and_gg_require_distinct_authority() {
        let generate = |provider, option| {
            args(&[
                "ai",
                "generate",
                provider,
                "--model=lab/model",
                "--out=./result",
                "--prompt=synthetic",
                option,
            ])
        };
        assert!(parse(&generate("--provider=gg", "--key-stdin")).is_ok());
        assert!(parse(&generate("--provider=grida", "--org=studio")).is_ok());
        assert!(parse(&generate("--provider=gg", "--org=studio")).is_err());
        assert!(parse(&generate("--provider=grida", "--key-stdin")).is_err());
        let job = |provider| args(&["ai", "jobs", "get", provider, "--job-id=req_fixture"]);
        assert!(matches!(
            parse(&job("--provider=gg")).unwrap().command,
            Command::GatewayJob { .. }
        ));
        assert!(parse(&job("--provider=grida")).is_err());
        assert!(parse(&args(&["ai", "providers", "remove", "grida"])).is_err());
        let multipart = |provider, input| {
            args(&[
                "ai",
                "generate",
                provider,
                "--model=lab/model",
                "--out=./result",
                input,
                "--file=images.front=./front.png",
            ])
        };
        assert!(matches!(
            parse(&multipart("--provider=gg", "--input=@input.json")).unwrap().command,
            Command::Generate { gateway_files, .. } if gateway_files == vec![Parameter {
                field: "images.front".into(), value: "./front.png".into(),
            }]
        ));
        assert!(parse(&multipart("--provider=grida", "--input=@input.json")).is_err());
        assert!(parse(&multipart("--provider=gg", "--prompt=synthetic")).is_err());
    }

    #[test]
    fn rigging_sources_and_provider_custody_are_explicit() {
        let check = parsed(&[
            "ai",
            "rigging",
            "check",
            "--provider=grida",
            "--mesh=./mesh.glb",
            "--org=studio",
        ]);
        assert!(matches!(
            check.command,
            Command::RiggingCheck {
                provider: MeshProvider::Grida,
                source: MeshSource::Mesh(_),
                selector: Some(_),
                ..
            }
        ));
        for argv in [
            vec![
                "ai",
                "rigging",
                "check",
                "--provider=grida",
                "--mesh=mesh.glb",
                "--key-stdin",
            ],
            vec![
                "ai",
                "rigging",
                "check",
                "--provider=tripo",
                "--mesh=mesh.glb",
                "--org=studio",
            ],
            vec!["ai", "rigging", "check", "--provider=tripo", "--mesh=-"],
            vec![
                "ai",
                "rigging",
                "run",
                "--provider=tripo",
                "--model=m",
                "--out=o",
                "--input=@i",
                "--spec=tripo",
            ],
            vec![
                "ai",
                "rigging",
                "inspect",
                "--provider=tripo",
                "--feature=rig-check",
                "--model=m",
            ],
        ] {
            assert_eq!(parse(&args(&argv)).unwrap_err(), Failure::usage());
        }
        assert!(matches!(
            parsed(&[
                "ai",
                "rigging",
                "run",
                "--provider=tripo",
                "--model=m",
                "--out=o",
                "--input=@i"
            ])
            .command,
            Command::RiggingRun {
                source: RiggingSource::Json(_),
                ..
            }
        ));
    }

    #[test]
    fn parser_failures_never_echo_untrusted_arguments() {
        for argv in [
            vec!["secret-token"],
            vec!["--secret-token"],
            vec!["auth", "status", "--provider=secret-token"],
            vec![
                "ai",
                "models",
                "inspect",
                "--provider=secret-token",
                "--model=m",
            ],
        ] {
            let error = parse(&args(&argv)).unwrap_err();
            assert_eq!(error, Failure::usage());
            assert!(!error.to_string().contains("secret-token"));
        }
        assert_eq!(
            parse(&args(&["auth", "login", "--json", "--storage=invalid"]))
                .unwrap_err()
                .code,
            FailureCode::InteractionRequired
        );
    }

    #[test]
    fn ai_tools_exist_only_under_ai() {
        assert_eq!(parsed(&["ai"]).command, Command::Help(Topic::Ai));
        assert_eq!(
            parsed(&["ai", "providers", "list"]).command,
            Command::ProvidersList
        );
        for argv in [
            vec!["providers", "list"],
            vec![
                "generate",
                "--provider=fal",
                "--model=m",
                "--prompt=p",
                "--out=o",
            ],
            vec!["ai", "auth", "status"],
            vec!["ai", "ai", "models", "list"],
            vec!["ai", "--version"],
        ] {
            assert_eq!(
                parse(&args(&argv)).unwrap_err(),
                Failure::usage(),
                "{argv:?}"
            );
        }
    }
}
