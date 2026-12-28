import type { CreateElicitationRequest } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { expect, it, vi } from "vitest";
import { AcpQuestions, type QuestionEvent } from "./acp-questions";

const sessionId = "child";
const toolCallId = "tool";
const choices = ["Dawn", "Dusk"].map((label) => ({
  const: label,
  title: label,
  description: "A clip",
}));
const owner = { id: "scout", name: "Scout" };
const note = { type: "string", title: "Other" };
const meta = { codex: { isOther: false, isSecret: false } };
const codexChoice = {
  title: "Which clip?",
  type: "string",
  oneOf: choices,
  _meta: meta,
};
function request(
  properties: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): CreateElicitationRequest {
  return {
    sessionId,
    toolCallId,
    mode: "form",
    message: "Codex needs your input to continue.",
    _meta: { codex: {} },
    requestedSchema: { type: "object", properties },
    ...overrides,
  } as CreateElicitationRequest;
}
function setup() {
  const questions = new AcpQuestions();
  const abort = new AbortController();
  const events: QuestionEvent[] = [];
  const emit = (event: QuestionEvent) => events.push(event);
  const ask = (
    params: CreateElicitationRequest,
    agent: "claude" | "codex" = "codex"
  ) => questions.ask(agent, params, abort.signal, emit, owner);
  function question() {
    const event = events.at(-1);
    if (event?.type !== "question") throw new Error("Missing question");
    return event.question;
  }
  return { ask, events, questions, abort, question };
}

it("handles a mix of Claude multi-selects, skipped steps and write-ins on the child tool only", async () => {
  const { ask, events, questions, question } = setup();
  const params = request({
    question_0: {
      type: "array",
      description: "Choose clips",
      items: { anyOf: choices },
    },
    question_0_custom: note,
    question_1: { type: "string", description: "Start with?", oneOf: choices },
    question_1_custom: note,
    question_2: { type: "string", description: "End with?", oneOf: choices },
    question_2_custom: note,
  });
  const update = {
    sessionUpdate: "tool_call_update",
    name: "AskUserQuestion",
    title: "Ask",
    toolCallId,
  } as const;
  questions.observe("other", update);
  expect(await ask(params, "claude")).toEqual({ action: "decline" });
  expect(events).toEqual([]);
  questions.observe(sessionId, update);
  const answer = ask(params, "claude");
  const q = question();
  expect(q.owner).toEqual(owner);
  expect(q.questions[0]).toMatchObject({
    multi_select: true,
    question: "Choose clips",
  });
  expect(
    questions.answer(q.id, [["Dawn", "Dusk"], [], ["Blue"]], () => owner)
  ).toBe(true);
  expect(await answer).toEqual({
    action: "accept",
    content: { question_0: ["Dawn", "Dusk"], question_2_custom: "Blue" },
  });
});

it("preserves Codex identifiers and returns custom choices through their companion note fields", async () => {
  const { ask, questions, question } = setup();
  const answer = ask(
    request({
      clip: {
        ...codexChoice,
        oneOf: [
          ...choices,
          { title: "None of the above", const: "None of the above" },
        ],
        _meta: { codex: { isOther: true, isSecret: false } },
      },
      clip_note1: {
        type: "string",
        title: "Note",
        _meta: {
          codex: { questionId: "clip", role: "user_note", isSecret: false },
        },
      },
      clip_note: { type: "string", title: "What else?", _meta: meta },
    })
  );
  const q = question();
  expect(q.questions[0].options).toHaveLength(2);
  expect(
    questions.answer(q.id, [["Sunrise"], ["Roll credits"]], () => owner)
  ).toBe(true);
  expect(await answer).toEqual({
    action: "accept",
    content: {
      clip: "None of the above",
      clip_note1: "Sunrise",
      clip_note: "Roll credits",
    },
  });
});

it("declines arbitrary forms, URL and secret requests without presenting them", async () => {
  const { ask, events } = setup();
  for (const params of [
    request({ password: { type: "string" } }),
    request({
      clip: {
        ...codexChoice,
        _meta: { codex: { isOther: false, isSecret: true } },
      },
    }),
    request({ clip: codexChoice }, { mode: "url", url: "https://example.com" }),
    request({ clip: codexChoice }, { _meta: {} }),
    request({ clip: codexChoice }, { requestId: 123, sessionId: undefined }),
  ])
    expect((await ask(params)).action).not.toBe("accept");
  expect(events).toEqual([]);
});

it("rejects malformed, duplicate and out-of-scope answers, and distinguishes a skip from cancellation", async () => {
  const { ask, questions, events, question } = setup();
  const result = ask(request({ clip: codexChoice }));
  const q = question();
  expect(q.questions[0].allowCustom).toBe(false);
  for (const values of [[["Blue"]], [["Dawn", "Dusk"]], [], [["Dawn"], []]])
    expect(questions.answer(q.id, values, () => owner)).toBe(false);
  expect(questions.answer(q.id, [[]], () => owner)).toBe(true);
  expect(await result).toEqual({ action: "decline" });
  expect(questions.answer(q.id, [["Dusk"]], () => owner)).toBe(false);
  expect(events.at(-1)).toMatchObject({
    type: "questionClosed",
    answers: [[]],
  });
});

it.each(["abort", "cancel", "tool completion", "withdrawn child"])(
  "withdraws unanswered questions on %s",
  async (reason) => {
    const { ask, questions, events, question, abort } = setup();
    const result = ask(request({ clip: codexChoice }));
    const { id } = question();
    if (reason === "abort") abort.abort();
    if (reason === "cancel") questions.cancel();
    if (reason === "tool completion")
      questions.observe(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
      });
    if (reason === "withdrawn child")
      questions.answer(id, [["Dusk"]], () => undefined);
    expect(await result).toEqual({ action: "cancel" });
    expect(events.at(-1)).toMatchObject({
      type: "questionClosed",
      answers: undefined,
    });
    expect(questions.answer(id, [["Dawn"]], vi.fn())).toBe(false);
  }
);
