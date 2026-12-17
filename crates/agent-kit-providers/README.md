# Agent Kit Providers

Provider protocol adapters over a host-owned streaming transport. Each adapter
accepts an explicit model registry and supports text with client-executed JSON
function tools. The host selects and configures the adapter for each approved
provider binding.

## Anti-goals

The adapters do not discover endpoints, select accounts, hold credentials, or
apply product policy. The host owns those decisions. Image resolvers supply
bounded immutable bytes; these adapters do not decode or transform images.
Optional endpoint facets require an explicit profile and never follow from a
resolver or transport alone. Captured requests do not silently migrate profiles.

## Host transport

`StreamingTransport` receives a binding, a finite `TransportOperation`, and an
encoded JSON request. It returns selected response metadata and a stream of
nonempty byte chunks. The host checks that the operation belongs to the binding
and resolves it to the approved destination.

| Operation                     | Relative route for the corresponding API       |
| ----------------------------- | ---------------------------------------------- |
| `ChatCompletions`             | `chat/completions`                             |
| `LlamaCppChatInputTokens`     | `chat/completions/input_tokens`                |
| `OpenAiResponses`             | `responses`                                    |
| `OpenAiResponsesInputTokens`  | `responses/input_tokens`                       |
| `AnthropicMessages`           | `messages`                                     |
| `GeminiStreamGenerateContent` | `models/{model}:streamGenerateContent?alt=sse` |

The host applies current authority, deadlines and cancellation, injects
credentials, and bounds the response. It validates Gemini's model against
its registry and encodes it as a single path segment. Transport must disable
automatic retries and redirects. Dropping the body releases its stream.

A transport can also supply `terminal_receipt_decoder`, which projects its own
terminal evidence from the request receipt and the validated finish frame. Only
the OpenAI-compatible adapter consults it, and only a completed stream keeps
the decoded receipt.

Preparation performs no I/O. The adapters validate input and tool history
before dispatch. A prepared request captures the binding and model
capabilities. Change the supplied capability revision when wire profile
settings change. The host owns endpoint discovery, credential custody, model
selection, and funding. Request bodies have no debug projection. Failures
expose a classification and a fixed code.

Inference distinguishes transport failure before dispatch from an interrupted
attempt. The transport can report a proved connection refusal, which supplies
positive evidence that the request could not execute. Generic unavailability
covers other preflight failures and carries no signal that the cause is safe to
retry. HTTP timeouts and server errors preserve dispatch uncertainty.
Recognized provider codes distinguish unavailable models, quota
and rate limits for every adapter. A context limit is recognized where the
protocol reports a distinct signal: the `context_length_exceeded` error code,
or the Anthropic `model_context_window_exceeded` stop reason. A request-size
rejection is a configuration failure, not a context limit. An HTTP retry delay
is advisory. Failure evidence distinguishes an HTTP status, a premature
stream end, a failure declared by the provider inside the stream, and a host
transport fault. Eligible failures declare request or sampling recovery with
local backoff or required server advice. That evidence is independent of
whether dispatch was rejected and whether usage was reported. Each adapter
issues a single transport request per inference attempt. The master decides
whether to retry under the accepted authority and remaining allowance.

The Responses API profile records an admission rejection when generation
returns a complete HTTP 429 body with the explicit `rate_limit_exceeded`
error code. An OpenAI-compatible endpoint can supply the same evidence when
the host opts in to a reviewed contract that guarantees both the error code
and the `rate_limit_error` type precede execution. Other rate-limit responses
on that opt-in endpoint retain uncertainty. The evidence applies only to
complete HTTP rejection bodies from the reviewed generation route.

## Model requests and streams

The shared SSE framer handles fragmented bytes and UTF-8. Each adapter bounds
request bytes, response bytes, event bytes, tool count, and argument bytes.
Message and call identities are scoped to the supplied inference attempt.
Usage observations share that attempt identity. Missing usage stays absent.
Cache-related counters retain their provider-specific meanings.

Every adapter parses each completed tool call's arguments before emitting the
call. Arguments that are not one JSON object do not fail the attempt: the call
is emitted with `ToolArguments::Malformed` carrying the text as received. The
runtime gives such a call a failed `tool_arguments_malformed` result without
admitting it to any tool, so the model can send the call again in a later step
of the same turn; the turn's step limit bounds repeated failures. On replay,
Chat Completions and Responses return the text the model wrote; Messages and
Gemini, whose wire formats require an object, return an empty object beside the
failed result. Incomplete calls (no terminal event) still interrupt the
attempt.

- `OpenAiCompatible` validates the configured output-token field and usage
  option. Completion requires a finish reason and `[DONE]`. It emits calls
  after the tool-call finish reason and JSON validation. Compatible reasoning
  deltas remain separate from answer text and are omitted from portable request
  history. An interrupted OpenRouter stream can end in HTTP 200 with the cause
  in `error.metadata.error_type` and a choice whose finish reason is `error`.
  The adapter reports the typed cause and keeps content and completed tool
  calls that had already been emitted. [OpenRouter error formats](https://openrouter.ai/docs/api_reference/errors-and-debugging#mid-stream-errors)
  A terminal accounting chunk may have no choices, or one content-free
  choice repeating index zero and the exact normalized/native finish reasons.
  A repeated choice must report at least one supported token counter. It cannot
  add text, reasoning, refusal, tool deltas or non-null unrecognized output
  fields. Accounting updates the same attempt's final counters without emitting
  another call or replacing the original terminal receipt. `[DONE]` remains
  required; malformed late frames preserve the valid prefix and interrupt the
  attempt. An accounting chunk after the finish reports final usage. Usage in
  the finishing chunk becomes final with `[DONE]`, and usage reported only
  before the finish stays provisional.
  [Compatible terminal usage](https://openrouter.ai/docs/api_reference/streaming)
  Endpoints that read `max_tokens` (for example Ollama) use
  `OutputLimitField::Tokens`. [Ollama compatibility](https://docs.ollama.com/api/openai-compatibility) · [Chat Completions streaming](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)
- `Responses` uses stateless SSE with top-level instructions, `store: false`,
  and explicitly requested encrypted reasoning. It keeps completed output
  item order and remote function call IDs for replay. Tool calls become
  eligible after the verified terminal response. `ResponsesEndpoint` names
  the accepted wire facets. The API profile accepts an explicit output-token
  bound. Both restricted profiles reject that field, so a host using them must
  select an effective output policy before preparing the request. The API
  profile can also accept image references when the host supplies an
  immutable image resolver. `RestrictedImages` accepts those image references
  while retaining all other restricted facets: no output-token field,
  input measurement or admission-rejection evidence. Supplying a resolver
  does not enable any endpoint facet. Both the endpoint and the model must
  accept images; user images support PNG, JPEG, WebP and GIF, while tool-result
  images require PNG. The resolver reads bounded bytes only
  during authorized counting or generation. Both operations send the same
  image content, while the prepared request keeps just the references. The
  adapter provides protocol fixtures for every profile. Restricted Responses
  accepts a selected processing tier and an explicit live web search offer.
  A restricted endpoint can send a completed response with an empty output
  array after streaming its output items. The adapter uses the complete,
  ordered streamed items when they include an answer, refusal, or tool call.
  A nonempty restricted snapshot can omit a finalized suffix when the
  response contains only messages and reasoning and includes an answer or
  refusal. Each reported item keeps its position and identity, and any
  repeated semantic fields agree with the stream. With search offered, the
  terminal snapshot can supply search evidence and a message body that the
  stream did not supply. The adapter verifies the entire output before
  publishing terminal text, citations, replay state, or a local tool call.
  On a conflict, previously streamed content remains available as progress.
  The provider executes searches within the inference. Search activity and
  cited HTTP(S) sources survive streaming and history replay. A completed
  search creates no local tool invocation or function result.
  [Responses migration](https://developers.openai.com/api/docs/guides/migrate-to-responses)
- `Anthropic` requires an explicit output-token limit and lowers leading
  instructions to the system field. It emits a call after its complete
  tool-use block. Completion requires a stop reason and `message_stop`.
  A premature close or a declared overload can supply sampling retry evidence.
  Assistant reasoning in history is display-only and is not sent. Reasoning
  levels, extended thinking blocks and server-side tools require a different
  adapter profile. [Anthropic Messages streaming](https://platform.claude.com/docs/en/build-with-claude/streaming)
- `Gemini` preserves original part order, thought signatures and remote call
  IDs in opaque continuation state. It emits calls only with a completed
  response and a clean stream end. A clean end after a known finish reason
  completes normally. A close before any finish reason can supply sampling
  retry evidence. Results are sent in original call order,
  with the provider ID when available. Reasoning levels, streamed function
  arguments and media parts require a different profile. [Gemini thought signatures](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/thinking/thought-signatures)

Gemini and Responses use an opaque replay binding for each endpoint and
provider-account lineage. Recreating live execution authority can reuse that
replay binding when lineage is verified. Rotate the replay binding when
lineage cannot be established. The adapters check the replay binding, model,
and original assistant message content before using stored parts. Responses
also checks the selected endpoint profile and wire model. Replay state is
trusted history from the host. Fingerprints detect mismatches with that history.
The adapters check the fresh execution binding independently before dispatch.

Responses endpoint identities are durable: `Api` remains `api` and
`Restricted` remains `subscription`, with their original capability revisions
and wire behavior. `RestrictedImages` has the distinct `restricted_images`
identity and derives a new capability revision. It can replay completed
`Restricted` assistant items when every other scope field and the original
message still match. Fresh items use the new identity; legacy restricted and
API profiles reject them. This compatibility is one-way and does not change
prepared-request validation. To recover previously accepted prepared work, the
host must reconstruct the original endpoint and model capabilities, including
their revision seed and modalities. A prepared request from an old profile
cannot start under the expanded profile.

Responses streams reasoning summaries separately from answer text. It retains
completed encrypted reasoning in the provider-state envelope for replay. When a
stream ends without verified completion, the visible prefix and available
usage survive without publishing a tool call from that stream. Stopping the
local reader closes its stream. Remote execution and charges follow the
provider's contract. An identified `response.failed` can report a terminal
failure. A general `error` event can classify the fault while leaving the
attempt interrupted. [Responses streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)

The Responses API profile can measure the prepared input before generation.
It sends the same model, input items, instructions, tool definitions, and
reasoning settings to the input token count endpoint. Generation controls such
as streaming and the output limit are separate. The adapter reads a bounded
JSON response and preserves the provider's failure classification. A host must
authorize this operation at the approved API destination. Every restricted
profile leaves this measurement unavailable. [Token counting guide](https://developers.openai.com/api/docs/guides/token-counting) · [Count endpoint reference](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count)

An OpenAI-compatible endpoint offers input measurement only after the host
opts in with `with_llama_cpp_input_count` for a text profile. The adapter sends
the encoded chat request to the llama.cpp count route and accepts only a
bounded `response.input_tokens` JSON response. Without the opt-in, measurement
is unavailable.

Completed calls still require executor schema preflight and authority checks.
A stream failure retains the valid prefix and available usage and request
evidence. The host can present the supported content independently from
opaque continuation state.

## Verification

The fixture transport covers lowering, fragmented streams, terminal and partial
outcomes, attempt-scoped usage, redacted failures, cancellation and limits,
and opaque tool-history continuation across live authority generations.

```sh
cargo test -p agent-kit-providers --all-features --locked
cargo clippy -p agent-kit-providers --all-targets --all-features --locked -- -D warnings
```
