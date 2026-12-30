// GRIDA-SEC-010 / GRIDA-SEC-013 / GRIDA-SEC-015 — real installed executable,
// disposable local OAuth/account/GG endpoints, no Node network or clock preloads.
// GRIDA-SEC-006 / GRIDA-GG: provider — scoped chat authority through the native entrypoint.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
  realpath,
  rm,
} from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildHostFixture,
  prepareHostFixture,
} from "../cli-release/native-fixture.mjs";
import { installNative } from "../cli-release/native-proof.mjs";

const identity = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "native-fixture@example.invalid",
  display_name: "Native fixture",
};
const organization = { id: 1, name: "fixture", display_name: "Fixture" };
const account = [
  { alg: "HS256", typ: "JWT" },
  {
    iss: "http://127.0.0.1:55431/auth/v1",
    aud: "authenticated",
    client_id: "native-fixture-client",
    sub: identity.id,
    session_id: "22222222-2222-4222-8222-222222222222",
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  "synthetic-signature",
]
  .map((v) =>
    Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString(
      "base64url"
    )
  )
  .join(".");
const refresh = "synthetic-native-refresh";
const grant = "synthetic.native.gg";
const ggProviderKey = "sk-gg-v1-synthetic-fx-key";
const ggEnvironmentKey = "sk-gg-v1-synthetic-env-key";
const ggInvalidKey = "synthetic-invalid-gg-key";
const png = Buffer.from("89504e470d0a1a0a", "hex");
const inputPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function listen(server, port) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}
async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
export function assertInstalledStderr({ stderr }) {
  assert.equal(stderr, "");
}
export function startInstalledCommand(
  command,
  args,
  options,
  timeoutMs = 15000
) {
  const grouped = process.platform !== "win32";
  const child = spawn(command, args, {
    ...options,
    stdio: "pipe",
    detached: grouped,
  });
  let stdout = "",
    stderr = "",
    finished = false;
  const closed = new Promise((resolve) =>
    child.once("close", () => {
      finished = true;
      resolve();
    })
  );
  const terminate = () => {
    if (finished || !child.pid) return;
    try {
      // Killing only the npm launcher leaves its native child holding pipes and
      // callback sockets. Own and terminate the entire POSIX proof process group.
      if (grouped) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const result = new Promise((resolve, reject) => {
    let timer;
    const fail = (error) => {
      clearTimeout(timer);
      try {
        terminate();
      } catch {
        /* stop() also verifies cleanup. */
      }
      reject(error);
    };
    timer = setTimeout(
      () => fail(new Error("Installed command timed out")),
      timeoutMs
    );
    child.once("error", fail);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
      if (stdout.length >= 1024 * 1024)
        fail(new Error("Installed stdout exceeded its bound"));
    });
    child.stderr.on("data", (c) => {
      stderr += c;
      if (stderr.length >= 65536)
        fail(new Error("Installed stderr exceeded its bound"));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, pid: child.pid });
    });
  });
  // A proof can be awaiting a socket or authorization URL when the child fails.
  // Observe that rejection immediately while preserving it for every consumer.
  result.catch(() => {});
  const stop = async () => {
    terminate();
    let timer;
    try {
      await Promise.race([
        closed,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Installed child cleanup timed out")),
            5000
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { child, result, closed, stop, stderr: () => stderr };
}
export async function proveInstalled({ binary, launcher, workdir }) {
  const owned = await realpath(
    await mkdtemp(path.join(workdir ?? tmpdir(), "grida-native-contract-"))
  );
  const home = path.join(owned, "home");
  await mkdir(home, { mode: 0o700 });
  const storage = path.join(owned, "grida");
  const registration = path.join(owned, "registration.json");
  await writeFile(
    registration,
    JSON.stringify({
      clientId: "native-fixture-client",
      publishableKey: "sb_publishable_fixture",
      issuer: "http://127.0.0.1:55431/auth/v1",
      apiOrigin: "http://127.0.0.1:3041",
      redirectUris: [
        "http://127.0.0.1:55435/callback",
        "http://127.0.0.1:55436/callback",
      ],
    }),
    { mode: 0o600 }
  );
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    GRIDA_HOME: storage,
    GRIDA_CLI_LOCAL_CONFIG: registration,
    NO_COLOR: "1",
    TERM: "dumb",
  };
  const command = launcher ? process.execPath : binary;
  const prefix = launcher ? [launcher] : [];
  const identityRoute = "/api/v1/auth/me";
  const logoutRoute = "/auth/v1/logout?scope=local";
  let failure;
  const counts = new Map();
  let rejectLogout = false;
  let generationMode = "ok";
  let releaseResponse;
  let pendingResponse;
  let heldRoute;
  let routeReached;
  let releaseRoute;
  let issuedGrant = grant;
  let grantLifetimeMs = 600_000;
  let renewalGate;
  let chatOrganization = organization;
  let chatStatus = 200;
  let chatBilling = "settled";
  const chatRequests = [];
  const respond = (res, value, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const discovery = JSON.parse(
    await readFile(
      new URL(
        "../../crates/grida-ai/tests/fixtures/gateway-discovery.json",
        import.meta.url
      ),
      "utf8"
    )
  );
  const handler = async (req, res) => {
    try {
      counts.set(req.url, (counts.get(req.url) ?? 0) + 1);
      let bytes = Buffer.alloc(0);
      for await (const chunk of req) {
        bytes = Buffer.concat([bytes, chunk]);
        assert(bytes.length < 32 * 1024 * 1024);
      }
      if (heldRoute === req.url) {
        routeReached?.();
        await new Promise((resolve) => {
          releaseRoute = resolve;
        });
      }
      if (
        ["/v1/models", "/v1/endpoints", "/schemas/operations.json"].includes(
          req.url
        )
      ) {
        assert.equal(req.method, "GET");
        assert.equal(req.headers.authorization, undefined);
        assert.equal(bytes.length, 0);
        const schemas = req.url === "/schemas/operations.json";
        if (schemas) {
          res.writeHead(200, { "content-type": "application/schema+json" });
          res.end(JSON.stringify(discovery.contracts));
        } else
          respond(
            res,
            req.url === "/v1/endpoints"
              ? {
                  object: "list",
                  revision: discovery.models.revision,
                  data: [],
                  next_change_at: null,
                }
              : discovery.models
          );
        return;
      }
      if (req.url === "/auth/v1/oauth/token") {
        assert.equal(req.method, "POST");
        const body = new URLSearchParams(bytes.toString());
        assert.equal(body.get("client_id"), "native-fixture-client");
        if (body.get("grant_type") === "authorization_code") {
          assert.equal(body.get("code"), "synthetic-code");
          assert.match(body.get("code_verifier"), /^[A-Za-z0-9_-]{43,128}$/);
        } else {
          assert.equal(body.get("grant_type"), "refresh_token");
          assert.equal(body.get("refresh_token"), refresh);
        }
        respond(res, {
          access_token: account,
          refresh_token: refresh,
          expires_in: 3600,
          token_type: "bearer",
        });
        return;
      }
      if (req.url === logoutRoute) {
        assert.equal(req.socket.localPort, 55431);
        assert.equal(req.method, "POST");
        assert.equal(req.headers.authorization, `Bearer ${account}`);
        assert.equal(req.headers.apikey, "sb_publishable_fixture");
        assert.equal(req.headers.cookie, undefined);
        assert.equal(bytes.length, 0);
        if (rejectLogout) {
          respond(
            res,
            { error_code: "no_authorization", msg: "private-issuer-message" },
            403
          );
        } else {
          res.writeHead(204);
          res.end();
        }
        return;
      }
      if (req.url === "/api/v1/ai/chat/completions") {
        assert.equal(req.headers.authorization, `Bearer ${issuedGrant}`);
        assert.equal(req.headers.accept, "text/event-stream");
        assert.equal(req.headers["x-grida-billing-receipt"], "1");
        assert.equal(req.method, "POST");
        const body = JSON.parse(bytes);
        assert.equal(body.model, "openai/fixture-chat");
        assert.equal(body.stream, true);
        assert.equal(body.stream_options.include_usage, true);
        assert.equal(body.max_completion_tokens, 4096);
        chatRequests.push(body);
        if (chatStatus !== 200) {
          respond(
            res,
            { error: { message: "private-upstream-error" } },
            chatStatus
          );
          return;
        }
        const requestId = `req_fixture_chat_${chatRequests.length}`;
        const gridaBilling =
          chatBilling === "missing"
            ? {}
            : {
                grida_billing: {
                  version: 1,
                  request_id:
                    chatBilling === "mismatched" ? "req_other" : requestId,
                  status: chatBilling === "pending" ? "pending" : "settled",
                  charged_mills: chatBilling === "pending" ? null : "0",
                },
              };
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "x-request-id": requestId,
        });
        res.write(
          `data: ${JSON.stringify({
            id: "fixture-gg-chat",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Scoped reply" },
              },
            ],
          })}\n\n`
        );
        res.end(
          `data: ${JSON.stringify({
            id: "fixture-gg-chat",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...gridaBilling,
          })}\n\ndata: ${JSON.stringify({
            id: "fixture-gg-chat",
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 3,
              total_tokens: 13,
            },
          })}\n\ndata: [DONE]\n\n`
        );
        return;
      }
      if (req.url.startsWith("/api/v1/ai/")) {
        assert.equal(req.headers.authorization, `Bearer ${grant}`);
        assert.equal(req.method, "POST");
        const body = JSON.parse(bytes);
        if (req.url === "/api/v1/ai/operations") {
          assert.equal(body.operation_id, "image.bfl.flux-2-pro.text");
          assert.equal(body.input.model, "bfl/flux-2-pro");
          assert.equal(typeof body.input.prompt, "string");
          if (generationMode === "failure") {
            respond(res, { error: "synthetic failure" }, 503);
            return;
          }
          if (generationMode === "cancel") {
            pendingResponse?.();
            await new Promise((resolve) => {
              releaseResponse = resolve;
            });
            if (res.destroyed) return;
          }
          respond(res, {
            data: Array.from({ length: body.input.n ?? 1 }, () => ({
              b64_json: png.toString("base64"),
              media_type: "image/png",
            })),
          });
          return;
        }
        throw new Error("Unexpected media route");
      }
      assert.equal(req.headers.authorization, `Bearer ${account}`);
      if (req.url === identityRoute) {
        respond(res, identity);
        return;
      }
      if (req.url === "/api/v1/account/organizations") {
        respond(res, { organizations: [chatOrganization], next_cursor: null });
        return;
      }
      if (req.url === "/api/v1/account/credits?organization_id=1") {
        respond(res, {
          organization,
          source: "cache",
          currency: "USD",
          account_present: true,
          state: "cached",
          balance_cents: 0,
          cache_updated_at: "2026-01-01T00:00:00.000Z",
          billing_gate: { allowed: true, reason: null },
        });
        return;
      }
      if (req.url === "/api/v1/auth/gg") {
        if (renewalGate) {
          const renewal = renewalGate;
          renewal.reached();
          await renewal.released;
          issuedGrant = renewal.token;
          grantLifetimeMs = 600_000;
        }
        assert.deepEqual(JSON.parse(bytes), {
          organization_id: chatOrganization.id,
        });
        respond(res, {
          token: issuedGrant,
          expires_at: new Date(Date.now() + grantLifetimeMs).toISOString(),
          organization: chatOrganization,
        });
        return;
      }
      throw new Error("Unexpected account route");
    } catch (e) {
      failure = e;
      respond(res, { error: "fixture_rejected" }, 500);
    }
  };
  const issuer = http.createServer(handler);
  const api = http.createServer(handler);
  const children = new Set();
  function start(argv, stdin = "") {
    const operation = startInstalledCommand(command, [...prefix, ...argv], {
      cwd: owned,
      env,
    });
    children.add(operation);
    operation.closed.then(() => children.delete(operation));
    if (stdin !== null) operation.child.stdin.end(stdin);
    return operation;
  }
  async function run(argv, { stdin = "", exit = 0 } = {}) {
    const r = await start(argv, stdin).result;
    for (const key of [ggProviderKey, ggEnvironmentKey, ggInvalidKey]) {
      assert(!r.stdout.includes(key));
      assert(!r.stderr.includes(key));
    }
    assert.equal(r.signal, null);
    assert.equal(r.code, exit, r.stderr || r.stdout);
    assertInstalledStderr(r);
    if (failure) throw failure;
    for (const secret of [account, refresh, grant, issuedGrant])
      assert(!r.stdout.includes(secret));
    return argv.includes("--json") ? JSON.parse(r.stdout) : r.stdout;
  }
  async function loginWithFileStorage() {
    const login = start(["auth", "login", "--no-browser", "--storage", "file"]);
    const authorize = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("No authorization URL")),
        10000
      );
      const inspect = () => {
        const url = login
          .stderr()
          .match(
            /http:\/\/127\.0\.0\.1:55431\/auth\/v1\/oauth\/authorize[^\s]+/
          )?.[0];
        if (url) {
          clearTimeout(timer);
          resolve(new URL(url));
        }
      };
      login.child.stderr.on("data", inspect);
      login.result.then(
        () => {
          clearTimeout(timer);
          reject(new Error("Login exited before callback"));
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
      inspect();
    });
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    const callback = new URL(authorize.searchParams.get("redirect_uri"));
    callback.searchParams.set("code", "synthetic-code");
    callback.searchParams.set("state", authorize.searchParams.get("state"));
    const callbackResult = await fetch(callback, { redirect: "error" });
    assert.equal(callbackResult.status, 200);
    const signed = await login.result;
    assert.equal(signed.code, 0, signed.stderr);
    assert(!signed.stdout.includes(account));
    assert.equal(signed.stdout, `Signed in as ${identity.email}.\n`);
  }
  async function checkGgProviderState(source) {
    const status = await run(["ai", "providers", "list", "--json"]);
    assert.deepEqual(
      status.providers.find((p) => p.provider === "gg"),
      {
        provider: "gg",
        environment: "GG_API_KEY",
        configured: source !== null,
        source,
      }
    );
    assert.deepEqual(status.grida, {
      authentication: "grida_login",
      checked: false,
    });
  }
  const checks = [];
  function holdRenewal(token) {
    const { promise: started, resolve: reached } = Promise.withResolvers();
    const { promise: released, resolve: release } = Promise.withResolvers();
    renewalGate = { token, reached, released, release };
    return { started, release };
  }
  function agentService(settings) {
    const operation = start(["agent", "serve", "--stdio", ...settings], null);
    const lines = createInterface({ input: operation.child.stdout });
    const output = lines[Symbol.asyncIterator]();
    const updates = [];
    const replies = new Map();
    function send(id, method, params) {
      operation.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
    }
    async function receive(id) {
      while (!replies.has(id)) {
        const line = await output.next();
        assert.equal(line.done, false, "agent ACP disconnected before reply");
        const reply = JSON.parse(line.value);
        if (reply.id !== undefined) replies.set(reply.id, reply);
        else {
          assert.equal(reply.method, "session/update");
          updates.push(reply.params.update);
        }
      }
      const reply = replies.get(id);
      replies.delete(id);
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    return {
      operation,
      updates,
      send,
      receive,
      async rpc(id, method, params) {
        send(id, method, params);
        return receive(id);
      },
      close: () => lines.close(),
    };
  }
  async function checkAgent() {
    const settings = [
      "--provider",
      "grida",
      "--model",
      "openai/fixture-chat",
      "--state-dir",
      path.join(owned, "native-agent"),
    ];
    const task = ["agent", "run", ...settings, "--cwd", owned, "--no-input"];
    const records = (stdout) =>
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const checkQuestionTools = (request, field) => {
      for (const name of ["question", "question_async"]) {
        const tool = request.tools.find((tool) => tool.function.name === name);
        assert.deepEqual(tool?.function.parameters.required, [field]);
      }
    };
    const checkBilling = (record, kind, chargedMills) => {
      const { attempts, omittedAttempts } = record.gateway_billing;
      assert.equal(attempts.length, 1);
      assert.equal(omittedAttempts, 0);
      const [attempt] = attempts;
      assert.equal(typeof attempt.operationId, "string");
      assert.equal(typeof attempt.attemptId, "string");
      assert.equal(attempt.refreshable, false);
      assert.equal(attempt.kind, kind);
      assert.equal(attempt.chargedMills, chargedMills);
    };
    const billingReads = () =>
      [...counts.entries()].reduce(
        (total, [route, count]) =>
          total + (route.startsWith("/api/v1/ai/jobs") ? count : 0),
        0
      );
    const readsBefore = billingReads();
    issuedGrant = "synthetic.agent.first";
    const [accepted, finished] = records(
      await run([...task, "--questions"], { stdin: "Remember this fixture." })
    );
    assert.equal(accepted.schema_version, 1);
    assert.equal(finished.schema_version, 1);
    assert.equal(accepted.kind, "accepted");
    assert.equal(finished.kind, "finished");
    assert.equal(finished.turn_id, accepted.turn_id);
    assert.equal(finished.disposition, "succeeded");
    checkBilling(finished, "settled", "0");
    assert.equal(chatRequests.length, 1);
    checkQuestionTools(chatRequests[0], "question");

    issuedGrant = "synthetic.agent.near-expiry";
    grantLifetimeMs = 20_000;
    const service = agentService(settings);
    try {
      const initialized = await service.rpc(1, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          _meta: {
            "co.grida/session/snapshot": 1,
            "co.grida/session/transcript-window": 1,
          },
        },
      });
      assert.equal(initialized.protocolVersion, 1);
      assert.equal(
        initialized.agentCapabilities._meta[
          "co.grida/session/optional-questions"
        ],
        1
      );
      const sessionId = accepted.session_id;
      await service.rpc(2, "session/load", {
        sessionId,
        cwd: owned,
        mcpServers: [],
      });
      const transcript = "co.grida/session/transcript-window";
      const reopened = await service.rpc(28, "session/load", {
        sessionId,
        cwd: owned,
        mcpServers: [],
        _meta: { [transcript]: { kind: "read", requestId: "captured-model" } },
      });
      const [record] = reopened._meta[transcript].turns;
      assert.equal(record.turnId, accepted.turn_id);
      assert.equal(record.modelId, "openai/fixture-chat");
      const second = await service.rpc(3, "session/new", {
        cwd: owned,
        mcpServers: [],
      });
      assert.equal(chatRequests.length, 1, "load is observational");
      const minted = counts.get("/api/v1/auth/gg");
      const memberships = counts.get("/api/v1/account/organizations");
      const renewal = holdRenewal("synthetic.agent.renewed");
      try {
        service.send(4, "session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "Use the saved context." }],
        });
        service.send(5, "session/prompt", {
          sessionId: second.sessionId,
          prompt: [{ type: "text", text: "Renew on this chat too." }],
        });
        await Promise.race([
          renewal.started,
          service.operation.result.then(() => {
            throw new Error("Agent service exited before grant renewal.");
          }),
        ]);
        let activePage;
        for (let id = 6; id < 26; id++) {
          activePage = await service.rpc(id, "session/list", { cwd: owned });
          if (activePage._meta["co.grida/runningSessionIds"].length === 2)
            break;
        }
        assert.deepEqual(
          new Set(activePage._meta["co.grida/runningSessionIds"]),
          new Set([sessionId, second.sessionId]),
          "both chats were admitted during the held renewal"
        );
        assert.deepEqual(
          activePage._meta["co.grida/inputNeededSessionIds"],
          []
        );
        const snapshot = await service.rpc(26, "_co.grida/session/snapshot", {
          sessionId: second.sessionId,
        });
        assert.equal(snapshot.current.inputNeeded, false);
        assert.equal(snapshot.current.modelId, "openai/fixture-chat");
        assert.equal(snapshot.latest.modelId, snapshot.current.modelId);
        assert.equal(
          chatRequests.length,
          1,
          "no inference uses the near-expiry grant"
        );
        renewal.release();
        assert.equal((await service.receive(4)).stopReason, "end_turn");
        assert.equal((await service.receive(5)).stopReason, "end_turn");
        const idlePage = await service.rpc(27, "session/list", { cwd: owned });
        assert.deepEqual(idlePage._meta["co.grida/runningSessionIds"], []);
        assert.equal(
          counts.get("/api/v1/auth/gg"),
          minted + 1,
          "one shared mint"
        );
        assert.equal(
          counts.get("/api/v1/account/organizations"),
          memberships,
          "renewal does not reselect the funding organization"
        );
      } finally {
        renewal.release();
        renewalGate = undefined;
      }
      assert(
        service.updates.some(
          (update) => update.content?.text === "Scoped reply"
        )
      );
      service.operation.child.stdin.end();
      const stopped = await service.operation.result;
      assert.equal(stopped.code, 0, stopped.stderr);
      assertInstalledStderr(stopped);
      assert(!stopped.stdout.includes(issuedGrant));
    } finally {
      service.close();
    }
    assert.equal(chatRequests.length, 3);
    const continuation = chatRequests.find((request) =>
      request.messages.some(
        (message) => message.content === "Use the saved context."
      )
    );
    assert(
      continuation.messages.some(
        (message) => message.content === "Remember this fixture."
      )
    );
    assert(
      continuation.messages.some(
        (message) => message.content === "Scoped reply"
      )
    );

    const otherOrganization = {
      id: 2,
      name: "other-fixture",
      display_name: "Other fixture",
    };
    chatOrganization = otherOrganization;
    issuedGrant = "synthetic.agent.other";
    // Creation records provenance. A new idle input can deliberately select
    // another authorized funding scope while retaining visible conversation.
    const [changedAccepted, changedFinished] = records(
      await run([
        ...task,
        "--session",
        accepted.session_id,
        "--org-id",
        "2",
        "--questions-v2",
        "--prompt",
        "Continue with the selected organization.",
      ])
    );
    assert.equal(changedAccepted.schema_version, 2);
    assert.equal(changedFinished.schema_version, 2);
    assert.equal(changedAccepted.kind, "accepted");
    assert.equal(changedAccepted.session_id, accepted.session_id);
    assert.notEqual(changedAccepted.turn_id, accepted.turn_id);
    assert.equal(changedFinished.kind, "finished");
    assert.equal(changedFinished.turn_id, changedAccepted.turn_id);
    assert.equal(changedFinished.disposition, "succeeded");
    checkBilling(changedFinished, "settled", "0");
    assert.equal(
      chatRequests.length,
      4,
      "one new idle turn dispatches with the selected organization's grant"
    );
    checkQuestionTools(chatRequests.at(-1), "questions");
    const changedContext = JSON.stringify(chatRequests.at(-1).messages);
    assert(changedContext.includes("Remember this fixture."));
    assert(changedContext.includes("Use the saved context."));
    assert(changedContext.includes("Scoped reply"));
    assert(changedContext.includes("Continue with the selected organization."));

    chatOrganization = organization;
    issuedGrant = "synthetic.agent.no-credits";
    chatStatus = 402;
    const [, rejected] = records(
      await run(
        [
          ...task,
          "--session",
          accepted.session_id,
          "--prompt",
          "One request only.",
        ],
        { exit: 1 }
      )
    );
    assert.equal(rejected.disposition, "failed");
    assert.equal(rejected.account.inference_failure.code, "payment_required");
    assert.equal(
      chatRequests.length,
      5,
      "credit refusal is never retried or moved to another provider"
    );
    assert(!JSON.stringify(rejected).includes("private-upstream-error"));
    chatStatus = 200;
    issuedGrant = "synthetic.agent.shutdown-near-expiry";
    grantLifetimeMs = 20_000;
    const closing = agentService(settings);
    try {
      await closing.rpc(1, "initialize", { protocolVersion: 1 });
      const sessionId = accepted.session_id;
      await closing.rpc(2, "session/load", {
        sessionId,
        cwd: owned,
        mcpServers: [],
      });
      const renewal = holdRenewal("synthetic.agent.shutdown-renewed");
      try {
        closing.send(3, "session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "Stop while renewal is held." }],
        });
        await Promise.race([
          renewal.started,
          closing.operation.result.then(() => {
            throw new Error("Agent service exited before the held renewal.");
          }),
        ]);
        closing.operation.child.stdin.end();
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, 100)),
          closing.operation.result.then(() => {
            throw new Error("Agent shutdown dropped a live renewal owner.");
          }),
        ]);
        renewal.release();
        const stopped = await closing.operation.result;
        assert.equal(stopped.code, 0, stopped.stderr);
        assertInstalledStderr(stopped);
      } finally {
        renewal.release();
        renewalGate = undefined;
      }
    } finally {
      closing.close();
    }
    assert.equal(
      chatRequests.length,
      5,
      "shutdown does not dispatch after a held renewal"
    );

    // The shutdown retained accepted, unfinished work under organization 1.
    // A new process must not resume or replace it using organization 2.
    chatOrganization = otherOrganization;
    issuedGrant = "synthetic.agent.other-retained";
    const changedRetained = await start([
      ...task,
      "--session",
      accepted.session_id,
      "--org-id",
      "2",
      "--prompt",
      "Do not rebind the accepted work.",
    ]).result;
    assert.equal(changedRetained.code, 1);
    assert.match(changedRetained.stderr, /session_active_route_changed/);
    assert.equal(changedRetained.stdout, "");
    assert.equal(
      chatRequests.length,
      5,
      "a changed organization cannot dispatch retained accepted work"
    );
    chatOrganization = organization;
    issuedGrant = grant;
    grantLifetimeMs = 600_000;
    for (const [scenario, expected] of [
      ["pending", "pending"],
      ["missing", "unavailable"],
      ["mismatched", "unavailable"],
    ]) {
      chatBilling = scenario;
      const [, finished] = records(
        await run([...task, "--prompt", `Check ${scenario} billing.`])
      );
      assert.equal(finished.disposition, "succeeded");
      assert.equal(finished.account.text, "Scoped reply");
      checkBilling(finished, expected);
    }
    assert.equal(chatRequests.length, 8);
    assert.equal(billingReads(), readsBefore);
    checks.push(
      "installed_native_agent_scoped_chat",
      "installed_native_agent_connection_transition",
      "installed_native_agent_renewal",
      "installed_native_agent_billing_receipt"
    );
  }
  async function cancelAt(route, argv) {
    heldRoute = route;
    const reached = new Promise((resolve) => {
      routeReached = resolve;
    });
    const operation = start(argv);
    await Promise.race([
      reached,
      operation.result.then(() => {
        throw new Error("Installed command exited before the held route");
      }),
    ]);
    operation.child.kill("SIGTERM");
    // The started request settles; the cancelled command must not begin its next step.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseRoute();
    const result = await operation.result;
    heldRoute = undefined;
    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.equal(JSON.parse(result.stdout).error.code, "cancelled");
    assertInstalledStderr(result);
  }

  try {
    await listen(issuer, 55431);
    await listen(api, 3041);
    assert.match(await run(["--version"]), /^grida /);
    checks.push("installed_version");
    const existing = path.join(owned, "existing project");
    const original = path.join(existing, "keep.txt");
    await mkdir(existing);
    await writeFile(original, "original");
    const occupied = await run(
      ["init", existing, "--example", "brand-assets", "--json"],
      { exit: 1 }
    );
    assert.equal(occupied.error.code, "destination_exists");
    assert.deepEqual(await readdir(existing), ["keep.txt"]);
    assert.equal(await readFile(original, "utf8"), "original");
    assert.equal(counts.size, 0);
    checks.push("installed_init_preserves_existing_project");
    const providerKey = "synthetic-elevenlabs-key";
    const configured = await run(
      ["ai", "providers", "configure", "elevenlabs", "--key-stdin", "--json"],
      { stdin: providerKey + "\n" }
    );
    assert.equal(configured.stored, true);
    assert.deepEqual(configured.verification, { status: "not_supported" });
    const providerState = async () =>
      (await run(["ai", "providers", "list", "--json"])).providers.find(
        (p) => p.provider === "elevenlabs"
      );
    assert.equal((await providerState()).source, "file");
    const storedBefore = await readFile(
      path.join(storage, "providers", "credentials.toml"),
      "utf8"
    );
    assert(storedBefore.includes(providerKey));
    assert.equal(
      (
        await run(
          [
            "ai",
            "providers",
            "configure",
            "elevenlabs",
            "--key-stdin",
            "--json",
          ],
          { stdin: " \n", exit: 1 }
        )
      ).error.code,
      "invalid_credentials"
    );
    assert.equal(
      await readFile(
        path.join(storage, "providers", "credentials.toml"),
        "utf8"
      ),
      storedBefore
    );
    env.ELEVENLABS_API_KEY = "synthetic-env-key";
    assert.equal((await providerState()).source, "environment");
    await run(["ai", "providers", "remove", "elevenlabs", "--json"]);
    assert.equal((await providerState()).configured, true);
    delete env.ELEVENLABS_API_KEY;
    assert.equal((await providerState()).configured, false);
    assert(
      !String(
        await readFile(path.join(storage, "providers", "credentials.toml"))
      ).includes("synthetic-env-key")
    );
    assert.equal(counts.size, 0);
    checks.push("installed_provider_configure_precedence_remove");
    const configureGg = [
      "ai",
      "providers",
      "configure",
      "gg",
      "--key-stdin",
      "--no-input",
      "--json",
    ];
    const ggConfigured = await run(configureGg, {
      stdin: ggProviderKey + "\n",
    });
    assert.equal(ggConfigured.provider, "gg");
    assert.equal(ggConfigured.stored, true);
    assert.deepEqual(ggConfigured.verification, { status: "not_supported" });
    await checkGgProviderState("file");
    const credentialFile = path.join(storage, "providers", "credentials.toml");
    const ggStored = await readFile(credentialFile, "utf8");
    assert.match(ggStored, /^\[providers\.gg\]$/m);
    assert(ggStored.includes(ggProviderKey));
    assert.equal(
      (await run(configureGg, { stdin: ggInvalidKey + "\n", exit: 1 })).error
        .code,
      "invalid_credentials"
    );
    assert.equal(await readFile(credentialFile, "utf8"), ggStored);
    assert.equal(counts.size, 0);
    const offers = await run([
      "ai",
      "models",
      "list",
      "--provider",
      "gg",
      "--json",
    ]);
    assert.equal(offers.operations.length, 1);
    assert.equal(offers.operations[0].model_id, "bfl/flux-2-pro");
    assert.equal(offers.access.checked, false);
    const inspected = await run([
      "ai",
      "models",
      "inspect",
      "--provider",
      "gg",
      "--model",
      "bfl/flux-2-pro",
      "--json",
    ]);
    assert.equal(inspected.input_schema.properties.n.maximum, 4);
    assert.equal(inspected.gateway_operation.id, "image.bfl.flux-2-pro.text");
    assert.equal(inspected.pricing.revision, "synthetic");
    assert.deepEqual(
      await run(["ai", "rigging", "list", "--provider", "gg", "--json"]),
      []
    );
    const missingRig = await run(
      [
        "ai",
        "rigging",
        "check",
        "--provider",
        "gg",
        "--mesh",
        path.join(owned, "must-not-exist-for-discovery-proof.glb"),
        "--json",
      ],
      { exit: 1 }
    );
    assert.equal(missingRig.error.code, "operation_unavailable");
    const beforeByok = new Map(counts);
    const byokRig = await run([
      "ai",
      "rigging",
      "inspect",
      "--provider",
      "tripo",
      "--feature",
      "rig-check",
      "--json",
    ]);
    assert.equal(byokRig.feature, "rig-check");
    assert.deepEqual(counts, beforeByok);
    checks.push("installed_anonymous_current_gg_discovery");
    const initial = await run(["auth", "storage", "show", "--json"]);
    assert.equal(initial.backend, "keyring");
    assert.equal(initial.initialized, false);
    const info = await run(["auth", "storage", "migrate", "file", "--json"]);
    assert.equal(info.backend, "file");
    assert.equal(
      (await run(["auth", "status", "--json"], { exit: 1 })).state,
      "signed-out"
    );
    await loginWithFileStorage();
    checks.push("installed_oauth_pkce_callback");
    const beforeStatus = Object.fromEntries(counts);
    const status = await run(["auth", "status", "--json"]);
    assert.equal(status.state, "signed-in");
    assert.deepEqual(status.identity, identity);
    assert.equal(typeof status.expiresAt, "number");
    assert.equal(
      await run(["auth", "status"]),
      `Saved CLI session: ${identity.email}\nNot checked online. Run grida account view to verify access.\n`
    );
    assert.deepEqual(Object.fromEntries(counts), beforeStatus);
    assert.deepEqual((await run(["account", "view", "--json"])).organizations, [
      organization,
    ]);
    const credits = await run([
      "account",
      "credits",
      "--org-id",
      "1",
      "--json",
    ]);
    assert.equal(credits.balance_cents, 0);
    assert.equal(credits.account_present, true);
    checks.push("installed_account_and_zero_credits");
    await cancelAt("/api/v1/account/credits?organization_id=1", [
      "ai",
      "models",
      "list",
      "--provider",
      "grida",
      "--available",
      "--json",
    ]);
    const grantsBeforeCancellation = counts.get("/api/v1/auth/gg") ?? 0;
    await cancelAt("/api/v1/account/organizations", [
      "ai",
      "generate",
      "--provider",
      "grida",
      "--model",
      "bfl/flux-2-pro",
      "--prompt",
      "synthetic",
      "--out",
      "./cancel-before-grant",
      "--json",
    ]);
    assert.equal(counts.get("/api/v1/auth/gg") ?? 0, grantsBeforeCancellation);
    checks.push("installed_cancelled_read_prevents_grant");
    assert.equal(
      (
        await run([
          "ai",
          "models",
          "list",
          "--provider",
          "grida",
          "--available",
          "--json",
        ])
      ).access.eligible,
      true
    );
    // Malformed input and unsupported file claims cannot mint grants or submit.
    const before = counts.get("/api/v1/auth/gg") ?? 0;
    assert.equal(
      (
        await run(
          [
            "ai",
            "generate",
            "--provider",
            "grida",
            "--model",
            "bfl/flux-2-pro",
            "--input",
            "-",
            "--out",
            "./bad",
            "--json",
          ],
          { stdin: "{}", exit: 1 }
        )
      ).error.code,
      "invalid_input"
    );
    assert.equal(counts.get("/api/v1/auth/gg") ?? 0, before);
    checks.push("installed_preflight_before_grant");
    const generate = [
      "ai",
      "generate",
      "--provider",
      "grida",
      "--model",
      "bfl/flux-2-pro",
      "--prompt",
      "synthetic native input",
      "--out",
      "./image",
      "--json",
    ];
    const receipt = await run(generate);
    assert.equal(counts.get("/api/v1/auth/gg"), before + 1);
    assert.equal(receipt.artifacts.length, 1);
    assert.equal(receipt.artifacts[0].sha256, sha(png));
    assert.deepEqual(await readFile(receipt.artifacts[0].path), png);
    assert(!JSON.stringify(receipt).includes("synthetic native input"));
    assert.deepEqual(
      JSON.parse(
        await readFile(path.join(receipt.directory, "receipt.json"), "utf8")
      ),
      receipt
    );
    checks.push("installed_gg_artifact_and_receipt");
    const submitted = counts.get("/api/v1/ai/operations");
    assert.equal(
      (await run(generate, { exit: 1 })).error.code,
      "output_unavailable"
    );
    assert.equal(counts.get("/api/v1/ai/operations"), submitted);
    checks.push("installed_no_overwrite_before_submission");
    await writeFile(path.join(owned, "image.png"), inputPng);
    env.OPENROUTER_API_KEY = " ";
    const referenced = await run(
      [
        "ai",
        "generate",
        "--provider",
        "openrouter",
        "--model",
        "bfl/flux-2-pro",
        "--prompt",
        "synthetic native input",
        "--reference",
        "./image.png",
        "--out",
        "./reference",
        "--json",
      ],
      { exit: 1 }
    );
    delete env.OPENROUTER_API_KEY;
    assert.equal(referenced.error.code, "invalid_credentials");
    checks.push("installed_local_image_preflight");
    generationMode = "failure";
    const failed = await run(
      generate.map((v) => (v === "./image" ? "./failed" : v)),
      { exit: 1 }
    );
    assert.equal(failed.error.code, "generation_failed");
    assert.equal(counts.get("/api/v1/ai/operations"), submitted + 1);
    checks.push("installed_no_paid_retry");
    generationMode = "cancel";
    const pending = new Promise((resolve) => {
      pendingResponse = resolve;
    });
    const cancel = start(
      generate.map((v) => (v === "./image" ? "./cancelled" : v))
    );
    await Promise.race([
      pending,
      cancel.result.then(() => {
        throw new Error("Installed command exited before media submission");
      }),
    ]);
    cancel.child.kill("SIGTERM");
    const cancelled = await cancel.result;
    assert.equal(cancelled.code, 1);
    assert.equal(cancelled.signal, null);
    assert(
      ["aborted", "cancelled"].includes(JSON.parse(cancelled.stdout).error.code)
    );
    releaseResponse?.();
    checks.push("installed_signal_cancellation");
    await checkAgent();
    env.GG_API_KEY = ggEnvironmentKey;
    await checkGgProviderState("environment");
    const ggRemoved = await run(["ai", "providers", "remove", "gg", "--json"]);
    assert.equal(ggRemoved.provider, "gg");
    assert.equal(ggRemoved.stored, false);
    await checkGgProviderState("environment");
    delete env.GG_API_KEY;
    await checkGgProviderState(null);
    const ggStoreAfterRemove = await readFile(credentialFile, "utf8");
    assert(!ggStoreAfterRemove.includes(ggProviderKey));
    assert(!ggStoreAfterRemove.includes(ggEnvironmentKey));
    checks.push("installed_gg_provider_configure_precedence_remove");
    const logout = await run(["auth", "logout", "--json"]);
    assert.equal(logout.revocation, "confirmed");
    assert.equal(
      (await run(["auth", "status", "--json"], { exit: 1 })).state,
      "signed-out"
    );
    assert.equal(
      await run(["auth", "status"], { exit: 1 }),
      "Signed out. Run grida auth login.\n"
    );
    assert.equal(
      await run(["auth", "logout"]),
      "Cleared this CLI session locally.\nRemote revocation: not-needed.\nOther Grida sessions and provider API keys are unchanged.\n"
    );
    checks.push("installed_logout_local_scope");
    await loginWithFileStorage();
    rejectLogout = true;
    const expectedLogoutRequests = new Map(counts);
    for (const route of [identityRoute, logoutRoute])
      expectedLogoutRequests.set(route, (counts.get(route) ?? 0) + 1);
    assert.deepEqual(await run(["auth", "logout", "--json"], { exit: 1 }), {
      state: "signed-out",
      revocation: "unconfirmed",
      revocation_failure: { stage: "issuer", http_status: 403 },
    });
    assert.deepEqual(await run(["auth", "status", "--json"], { exit: 1 }), {
      state: "signed-out",
    });
    assert.deepEqual(await run(["auth", "logout", "--json"]), {
      state: "signed-out",
      revocation: "not-needed",
    });
    assert.deepEqual(counts, expectedLogoutRequests);
    checks.push("installed_logout_issuer_rejection");
    if (failure) throw failure;
    return {
      passed: true,
      platform: `${process.platform}/${process.arch}`,
      checks,
      requests: Object.fromEntries(counts),
    };
  } finally {
    renewalGate?.release();
    releaseResponse?.();
    releaseRoute?.();
    await Promise.all([...children].map((operation) => operation.stop()));
    await Promise.all([close(issuer), close(api)]);
    await rm(owned, { recursive: true, force: true });
  }
}
async function main() {
  const { values } = parseArgs({
    options: {
      binary: { type: "string" },
      candidate: { type: "string" },
      direct: { type: "boolean" },
    },
  });
  if (values.direct && values.binary) {
    process.stdout.write(
      JSON.stringify(
        {
          ...(await proveInstalled({ binary: values.binary })),
          mode: "direct-executable",
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  const owned = await realpath(
    await mkdtemp(path.join(tmpdir(), "grida-native-installed-"))
  );
  try {
    const candidate = values.candidate ?? path.join(owned, "candidate");
    if (!values.candidate) {
      if (values.binary) await prepareHostFixture(values.binary, candidate);
      else await buildHostFixture(candidate);
    }
    const installed = await installNative(
      candidate,
      path.join(owned, "runtime")
    );
    const report = await proveInstalled({
      ...(values.direct
        ? { binary: installed.executable }
        : { launcher: installed.launcher }),
      workdir: owned,
    });
    process.stdout.write(
      JSON.stringify(
        {
          ...report,
          mode: values.direct ? "direct-executable" : "npm-installed",
          binary_sha256: installed.binary_sha256,
          fixture_targets: installed.report.fixture_targets ?? [],
        },
        null,
        2
      ) + "\n"
    );
  } finally {
    await rm(owned, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
