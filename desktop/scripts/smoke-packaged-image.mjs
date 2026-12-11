import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const executable = process.argv[2] && path.resolve(process.argv[2]);
const chatProvider = process.argv[3] ?? "openrouter";
const imageProvider = chatProvider === "chatgpt" ? "openrouter" : chatProvider;
const includesPanel = chatProvider !== "chatgpt";
const resumeVideo = process.argv[4] === "resume";
const background = process.argv[4] === "background" ? "opaque" : undefined;
assert(
  process.platform === "darwin" &&
    executable &&
    ["openrouter", "vercel", "chatgpt"].includes(chatProvider) &&
    (process.argv[4] === undefined ||
      ((resumeVideo || background) && imageProvider === "openrouter")),
  "Usage on macOS: node scripts/smoke-packaged-image.mjs <packaged Insiders executable> [openrouter|vercel|chatgpt] [background|resume]"
);
assert.equal(
  execFileSync(
    "/usr/libexec/PlistBuddy",
    [
      "-c",
      "Print :CFBundleIdentifier",
      path.resolve(executable, "../../Info.plist"),
    ],
    { encoding: "utf8" }
  ).trim(),
  "co.grida.insiders",
  "Use the packaged Insiders app so the fixture stays independent of the native updater."
);

const browserOrigin = "grida-app://desktop";
const providers = {
  openrouter: {
    host: "openrouter.ai",
    key: "synthetic-packaged-openrouter",
    label: "OpenRouter",
    chat: "/api/v1/chat/completions",
    image: "/api/v1/images",
  },
  vercel: {
    host: "ai-gateway.vercel.sh",
    key: "synthetic-packaged-vercel",
    label: "Vercel AI Gateway",
    chat: "/v1/chat/completions",
    image: "/v4/ai/image-model",
  },
  chatgpt: {
    host: "chatgpt.com",
    key: "synthetic-packaged-chatgpt-access",
    label: "ChatGPT Subscription",
    chat: "/backend-api/codex/responses",
  },
};
const subscriptionAccount = "synthetic-packaged-chatgpt-account";
const subscriptionModel = "gpt-5.6-terra";
const chatToolCall = "packaged-image-tool";
const panelModel = "openai/gpt-image-2.5-sunburst";
const chatImageModel = "openai/gpt-image-2.6-sunburst";
const panelPrompt = "A blue compass from the packaged panel";
const chatPrompt = "A blue compass from packaged chat";
const workflowPrompt = "A gold compass from the packaged workflow";
const videoPrompt = "A rotating compass from packaged chat";
const includeVideo = imageProvider === "openrouter";
const chatAnswer = "The fixture image is ready in chat.";
const probeInput = "Check the saved image file in this chat.";
const foreignInput = "Check that the other chat’s saved image is private.";
const commandName = "exec_command";
const panelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==",
  "base64"
);
const chatPng = Buffer.from(
  background === "opaque"
    ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQcbsEAAGeAS3nC9h9AAAAAElFTkSuQmCC"
    : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=",
  "base64"
);
const animatedGif = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==",
  "base64"
);
const movie = await readFile(
  new URL(
    "../../editor/public/dummy/video/mp4/mp4-30s-5mb.mp4",
    import.meta.url
  )
);

async function until(description, inspect, timeout = 25_000) {
  const expires = Date.now() + timeout;
  do {
    const value = await inspect();
    if (value) return value;
    await delay(80);
  } while (Date.now() < expires);
  throw new Error(`Timed out waiting for ${description}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const replies = new Map();
  let sequence = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    replies.get(message.id)?.(message);
  });
  const send = (method, params = {}) => {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        replies.delete(id);
        reject(new Error(`No reply to ${method}`));
      }, 8500);
      replies.set(id, ({ error, result }) => {
        clearTimeout(timeout);
        replies.delete(id);
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  return {
    send,
    close: () => socket.close(),
    async evaluate(expression) {
      const reply = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (reply.exceptionDetails)
        throw new Error(
          reply.exceptionDetails.exception?.description ??
            reply.exceptionDetails.text
        );
      return reply.result.value;
    },
  };
}

function replyToSubscription(res, tool, reply) {
  const id = tool?.id ?? "packaged-image-message";
  const item = tool
    ? {
        type: "function_call",
        id,
        call_id: id,
        status: "completed",
        name: tool.name,
        arguments: JSON.stringify(tool.arguments),
      }
    : {
        type: "message",
        id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: reply, annotations: [] }],
      };
  const events = [
    ...(!tool
      ? [{ type: "response.output_text.delta", item_id: id, delta: reply }]
      : []),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

async function fixture(root) {
  const key = path.join(root, "key.pem");
  const cert = path.join(root, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=openrouter.ai",
      "-addext",
      `subjectAltName=${Object.values(providers)
        .map(({ host }) => `DNS:${host}`)
        .join(",")}`,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "pipe" }
  );
  const certificate = await readFile(cert);
  const pin = createHash("sha256")
    .update(
      new X509Certificate(certificate).publicKey.export({
        type: "spki",
        format: "der",
      })
    )
    .digest("base64");
  const images = [];
  const videoPosts = [];
  let videoReady = !resumeVideo;
  let videoPolled = false;
  const jobPath = "/api/v1/videos/packaged-compass";
  const chatRequests = [];
  let chatImagePath;
  const chatPaths = [];
  const errors = [];
  const requests = [];
  let phase = "generate";
  const verifiedReads = [];
  const tool = (id, name, args) => ({ id, name, arguments: args });
  function command(id, verifyDenial = false) {
    assert(chatImagePath?.startsWith(`${root}${path.sep}`));
    const quoted = `'${chatImagePath.replaceAll("'", "'\\''")}'`;
    const cmd = verifyDenial
      ? `if /bin/cat ${quoted} >/dev/null 2>&1; then printf 'fixture access granted'; else printf 'fixture access denied'; fi`
      : `/usr/bin/base64 -i ${quoted}`;
    return tool(id, commandName, {
      cmd:
        'test -z "${GRIDA_FX_HOST+x}" && ! (: >&3) 2>/dev/null || exit 70\n' +
        cmd,
      access: "read",
    });
  }
  const handler = async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const { pathname } = new URL(req.url, "http://localhost");
      const host = req.headers.host?.split(":", 1)[0];
      requests.push(`${req.method} ${host}${pathname}`);
      if (pathname === "/desktop/auth/me")
        return json(200, { user: { id: "packaged-image-fixture" } });
      if (pathname === "/desktop/auth/migrate-onboarding") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end("<!doctype html><title>Empty migration fixture</title>");
      }
      const provider = Object.keys(providers).find(
        (id) => providers[id].host === host
      );
      if (!provider) return json(404, {});
      const route = providers[provider];
      if (
        provider === "openrouter" &&
        req.method === "GET" &&
        pathname.startsWith(jobPath)
      ) {
        assert.equal(req.headers.authorization, `Bearer ${route.key}`);
        if (pathname === jobPath) {
          videoPolled = true;
          if (!videoReady)
            return json(200, { id: "packaged-compass", status: "pending" });
          return json(200, {
            id: "packaged-compass",
            status: "completed",
            usage: { cost: 0.5 },
          });
        }
        assert.equal(pathname, jobPath + "/content");
        res.writeHead(200, { "content-type": "video/mp4" });
        return res.end(movie);
      }
      if (provider === "chatgpt") {
        assert.equal(req.headers["chatgpt-account-id"], subscriptionAccount);
        if (req.method === "GET" && pathname === "/backend-api/codex/models") {
          assert.equal(req.headers.authorization, `Bearer ${route.key}`);
          return json(200, {
            models: [{ slug: subscriptionModel, visibility: "list" }],
          });
        }
      }
      if (req.method !== "POST") return json(404, {});
      assert(
        pathname === route.image ||
          pathname === route.chat ||
          (provider === "openrouter" && pathname === "/api/v1/videos"),
        "Unexpected synthetic provider POST"
      );
      assert(
        req.headers.authorization === `Bearer ${route.key}`,
        "Expected the selected provider's synthetic key"
      );
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (pathname === "/api/v1/videos") {
        assert.equal(body.model, "alibaba/wan-3.0");
        assert.equal(body.prompt, videoPrompt);
        assert.equal(body.duration, 5);
        videoPosts.push(body);
        return json(202, { id: "packaged-compass", status: "pending" });
      }
      if (pathname === route.image) {
        const panel = body.prompt === panelPrompt;
        const gif = provider === "openrouter" && body.prompt === workflowPrompt;
        const model =
          provider === "vercel" ? req.headers["ai-model-id"] : body.model;
        const providerOptions =
          provider === "vercel" ? body.providerOptions?.openai : body;
        images.push({ provider, model, prompt: body.prompt });
        assert.equal(body.n, 1);
        assert.equal(model, panel ? panelModel : chatImageModel);
        assert.equal(provider, panel ? "openrouter" : imageProvider);
        if (panel) {
          assert.equal(body.quality, "max");
        } else {
          assert([chatPrompt, workflowPrompt].includes(body.prompt));
          assert.equal(providerOptions?.quality, undefined);
          if (background && body.prompt === chatPrompt)
            assert.equal(providerOptions?.background, background);
          else
            assert([undefined, "auto"].includes(providerOptions?.background));
        }
        if (gif) assert.equal(body.output_format, "gif");
        const base64 = (
          panel ? panelPng : gif ? animatedGif : chatPng
        ).toString("base64");
        return json(
          200,
          provider === "vercel"
            ? { images: [base64] }
            : {
                data: [
                  {
                    b64_json: base64,
                    media_type: gif ? "image/gif" : "image/png",
                  },
                ],
                usage: { cost: 0.01 },
              }
        );
      }
      const subscription = provider === "chatgpt";
      if (subscription) {
        assert.equal(body.model, subscriptionModel);
        assert(!JSON.stringify(body).includes(providers[imageProvider].key));
      } else {
        assert.match(body.model, /^openai\//);
      }
      const offers = (name) =>
        body.tools?.some(
          (entry) => (subscription ? entry.name : entry.function?.name) === name
        );
      const result = (id, name) => {
        if (subscription)
          return body.input?.find(
            (item) =>
              item.type === "function_call_output" && item.call_id === id
          );
        const calls =
          body.messages?.flatMap((item) => item.tool_calls ?? []) ?? [];
        const call =
          calls.find((entry) => entry.id === id) ??
          calls.findLast((entry) => entry.function?.name === name);
        return (
          call &&
          body.messages?.find(
            (item) => item.role === "tool" && item.tool_call_id === call.id
          )
        );
      };
      let next;
      let answer = "Fixture image";
      if (phase === "generate" && offers(commandName)) {
        assert(!offers("generate_video") && !offers("list_media_routes"));
        const instructions = subscription
          ? body.instructions
          : body.messages.find((message) =>
              ["system", "developer"].includes(message.role)
            )?.content;
        assert(
          offers("read_skill") &&
            JSON.stringify(instructions)?.includes("desktop-fx/generate-media")
        );
        const image = body.tools
          .map((entry) => (subscription ? entry : entry.function))
          .find((entry) => entry?.name === "generate_image");
        if (image) {
          const needsReference = (shape) =>
            shape.required?.some(
              (name) =>
                name === "attached_image" || name === "library_reference_id"
            );
          assert(
            needsReference(image.parameters) ||
              image.parameters.oneOf?.every(needsReference),
            "Workspace image generation must require an explicit reference"
          );
        }
        const script = [
          "set -eu",
          'test "$GRIDA_FX_HOST" = broker:3',
          'test -z "${OPENROUTER_API_KEY+x}${VERCEL_API_KEY+x}${GRIDA_FX_HOST_TOKEN+x}"',
          // The initial exec must yield before FX has connected or accepted a job.
          "/bin/sleep 2",
          "mkdir -p packaged-project/workflows",
          "cd packaged-project",
          'printf "fx: project/v1\\n" >fx.yaml',
          "cat >workflows/compass.yaml <<'WORKFLOW'",
          "fx: workflow/v1",
          "id: compass",
          "title: Packaged compass",
          "steps:",
          "  draw:",
          "    uses: fx/image.generate@2",
          `    with: { prompt: "${workflowPrompt}", output_format: ${includeVideo ? "gif" : "png"} }`,
          "outputs:",
          "  compass: ${{ steps.draw.outputs.image }}",
          "WORKFLOW",
          'grida-fx nodes image.generate >"$TMPDIR/routes"',
          'grida-fx plan compass >"$TMPDIR/plan" & first=$!',
          `grida-fx call image.generate --prompt '${chatPrompt}' --dry-run >"$TMPDIR/estimate" & second=$!`,
          'wait "$first" && wait "$second"',
          "cd ..",
          `grida-fx call image.generate --prompt '${chatPrompt}' ${background ? "--background opaque " : ""}--live --json`,
        ].join("\n");
        next = tool(chatToolCall, commandName, {
          cmd: script,
          access: "read_write",
          yield_time_ms: 1000,
        });
        phase = "poll-image";
      } else if (phase === "poll-image") {
        const receipt = result(chatToolCall, commandName);
        if (receipt) {
          const running = JSON.stringify(receipt).match(
            /Process running with session ID (\d+)/
          );
          assert(running, "The image command should survive its first yield");
          next = tool("packaged-image-poll", "write_stdin", {
            session_id: Number(running[1]),
            chars: "",
            yield_time_ms: 30000,
          });
          phase = "run-workflow";
        }
      } else if (
        ["run-workflow", "run-video", "read-generated"].includes(phase)
      ) {
        const first = phase === "run-workflow";
        const collecting = resumeVideo && phase === "read-generated";
        const receipt = collecting
          ? (subscription ? body.input : body.messages)?.find(
              (item) =>
                item.role === "user" &&
                JSON.stringify(item.content).includes(
                  "Desktop recovered these FX operation records"
                ) &&
                JSON.stringify(item.content).includes(".mp4")
            )
          : result(
              first
                ? "packaged-image-poll"
                : phase === "run-video" || !includeVideo
                  ? "packaged-workflow"
                  : "packaged-video",
              first ? "write_stdin" : commandName
            );
        if (receipt) {
          const match = JSON.stringify(receipt).match(
            /\/[^"\\\n]+?\.grida-chat-outputs\/[a-f0-9]{64}\/[a-f0-9-]{36}\.(?:png|gif|mp4)/
          );
          assert(
            match,
            `Expected a chat output path in the shell's result: ${JSON.stringify(receipt)}`
          );
          chatPaths.push(match[0]);
          if (!first && (phase === "run-video" || !includeVideo)) {
            assert(
              /operation\s+[a-f0-9]{32}\b/.test(JSON.stringify(receipt)),
              "The workflow must report its operation ID"
            );
          }
          assert(
            offers(commandName),
            "Expected an ordinary command tool to be offered"
          );
          if (first) {
            chatImagePath = match[0];
            next = tool("packaged-workflow", commandName, {
              cmd: "cd packaged-project && grida-fx run compass --live",
              access: "read_write",
              yield_time_ms: 30000,
            });
            phase = includeVideo ? "run-video" : "read-generated";
          } else if (phase === "run-video") {
            assert.equal(path.extname(match[0]), ".gif");
            next = tool("packaged-video", commandName, {
              cmd: `cd packaged-project && grida-fx call video.generate --route alibaba/wan-3.0@openrouter --duration 5 --prompt '${videoPrompt}' --live --json`,
              access: "read_write",
              yield_time_ms: 30000,
            });
            phase = "read-generated";
          } else {
            assert.notEqual(match[0], chatImagePath);
            next = command("packaged-image-first-read");
            phase = "settle-first";
          }
        }
      } else if (phase === "reopen" && offers(commandName)) {
        next = command("packaged-image-reopened-read");
        phase = "settle-reopen";
      } else if (phase === "foreign" && offers(commandName)) {
        next = command("packaged-image-foreign-read", true);
        phase = "settle-foreign";
      } else if (
        ["settle-first", "settle-reopen", "settle-foreign"].includes(phase)
      ) {
        const labels = {
          "settle-first": "first",
          "settle-reopen": "reopened",
          "settle-foreign": "foreign",
        };
        const label = labels[phase];
        const receipt = result(`packaged-image-${label}-read`, commandName);
        if (receipt) {
          const expected =
            label === "foreign"
              ? "fixture access denied"
              : chatPng.toString("base64");
          assert(
            JSON.stringify(receipt).includes(expected),
            `Expected ordinary command result ${label}: ${JSON.stringify(receipt)}`
          );
          verifiedReads.push(label);
          phase = "waiting";
          answer = chatAnswer;
        }
      }
      if (next || answer === chatAnswer) {
        assert.equal(provider, chatProvider);
        chatRequests.push(provider);
      }
      if (subscription) return replyToSubscription(res, next, answer);
      const delta = next
        ? {
            tool_calls: [
              {
                id: next.id,
                index: 0,
                type: "function",
                function: {
                  name: next.name,
                  arguments: JSON.stringify(next.arguments),
                },
              },
            ],
          }
        : { content: answer };
      const reply = {
        id: "packaged-image-fixture",
        choices: [
          {
            index: 0,
            delta,
            finish_reason: next ? "tool_calls" : "stop",
          },
        ],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      errors.push(String(error));
      json(500, {});
    }
  };
  const account = createHttpServer(handler);
  const accountV6 = createHttpServer(handler);
  const provider = createHttpsServer(
    { key: await readFile(key), cert: certificate },
    handler
  );
  // The packaged Insiders app fetches its account from the local editor port.
  account.listen(3000, "127.0.0.1");
  accountV6.listen(3000, "::1");
  provider.listen(0, "127.0.0.1");
  const servers = [account, accountV6, provider];
  const ready = await Promise.allSettled(
    servers.map((server) => once(server, "listening"))
  );
  const failure = ready.find((result) => result.status === "rejected");
  if (failure) {
    await closeServers(servers);
    throw failure.reason;
  }
  return {
    servers,
    provider,
    pin,
    images,
    videoPosts,
    videoPolled: () => videoPolled,
    completeVideo: () => {
      videoReady = true;
    },
    chatRequests,
    chatImagePath: () => chatImagePath,
    chatPaths: () => chatPaths,
    verifiedReads,
    reopen: () => {
      phase = "reopen";
    },
    foreign: () => {
      phase = "foreign";
    },
    errors,
    requests,
  };
}

async function closeServers(servers) {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function verifyImageRun(fxRoot, operation, route, expectedBytes) {
  assert.match(operation ?? "", /^[0-9a-f]{32}$/);
  const run = path.join(fxRoot, operation, "run");
  const log = await readFile(path.join(run, "events.jsonl"), "utf8");
  const events = log
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const calls = events.filter(({ event }) => event === "call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].capability, "image.generate");
  assert.equal(calls[0].route, route);
  assert.equal(calls[0].cached, false);
  const finish = events.find(({ event }) => event === "run_finished");
  assert.equal(finish?.ok, true);
  for (const { key } of Object.values(providers)) assert(!log.includes(key));
  assert.deepEqual(
    await readFile(path.join(run, "outputs", "image.png")),
    expectedBytes
  );
}

const root = await mkdtemp(
  path.join(await realpath(tmpdir()), "grida-packaged-image-")
);
let backend;
let app;
let stopped;
let output = "";
let browser;
const pages = [];
async function stopApp() {
  for (const page of pages.splice(0)) page.close();
  if (browser) void browser.send("Browser.close").catch(() => {});
  if (stopped) {
    const closed = await Promise.race([
      stopped.then(
        () => true,
        () => true
      ),
      delay(4000, false),
    ]);
    if (!closed) {
      app.kill("SIGKILL");
      await stopped;
    }
  }
  browser?.close();
  browser = undefined;
  stopped = undefined;
}

try {
  const userData = path.join(root, "browser");
  const userHome = path.join(root, "home");
  const gridaHome = path.join(userHome, ".grida");
  await mkdir(userData, { mode: 0o700 });
  await mkdir(path.join(userHome, "Documents"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    path.join(userData, "preferences.json"),
    JSON.stringify({
      schema_version: 1,
      onboarding: { completed_version: 1 },
      migrations: { renderer_onboarding_v1: true },
    }),
    { mode: 0o600 }
  );

  if (chatProvider === "chatgpt") {
    const { AuthStore } = await import("@grida/daemon/server");
    const agentData = path.join(gridaHome, "agent");
    await mkdir(agentData, { recursive: true, mode: 0o700 });
    await new AuthStore(agentData).set("chatgpt", {
      type: "oauth",
      access: providers.chatgpt.key,
      refresh: "synthetic-packaged-chatgpt-refresh",
      account_id: subscriptionAccount,
      expires: Math.floor(Date.now() / 1000) + 3600,
      metadata: { credential_id: "synthetic-packaged-chatgpt-lineage" },
    });
  }

  backend = await fixture(root);
  const providerMappings = Object.values(providers).map(
    ({ host }) => `MAP ${host} 127.0.0.1:${backend.provider.address().port}`
  );
  let endpoint;
  async function startApp() {
    output = "";
    app = spawn(
      executable,
      [
        `--user-data-dir=${userData}`,
        "--use-mock-keychain",
        "--remote-debugging-port=0",
        "--no-proxy-server",
        `--host-resolver-rules=MAP localhost 127.0.0.1, ${providerMappings.join(", ")}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
        `--ignore-certificate-errors-spki-list=${backend.pin}`,
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-background-timer-throttling",
      ],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: userHome,
          CFFIXED_USER_HOME: userHome,
          GRIDA_HOME: gridaHome,
          GRIDA_AGENT_DISABLE_MODELS_FETCH: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    for (const stream of [app.stdout, app.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output = (output + chunk).slice(-20_000);
      });
    }
    stopped = once(app, "exit");
    void stopped.catch(() => {});
    endpoint = await until("the packaged DevTools endpoint", () => {
      if (app.exitCode !== null)
        throw new Error(`Grida exited with ${app.exitCode}`);
      return output.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
    });
    browser = await connect(endpoint);
  }
  await startApp();
  const targets = async () =>
    (await browser.send("Target.getTargets")).targetInfos.filter(
      ({ type }) => type === "page"
    );
  const page = async (description, match) => {
    const target = await until(
      description,
      async () =>
        (await targets()).find(
          ({ url }) =>
            url.startsWith(`${browserOrigin}/`) && match(new URL(url))
        ),
      45_000
    );
    const client = await connect(
      `ws://${new URL(endpoint).host}/devtools/page/${target.targetId}`
    );
    pages.push(client);
    return client;
  };
  const click = async (client, selector, text) => {
    await client.send("Page.bringToFront");
    const point = await until(text ?? selector, () =>
      client.evaluate(`(() => {
      const expected = ${JSON.stringify(text ?? null)};
      const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
        (candidate) => candidate.getClientRects().length &&
          (!expected || candidate.textContent.trim().includes(expected))
      );
      if (!element || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
      element.scrollIntoView({ block: 'nearest' });
      const {left, top, width, height} = element.getBoundingClientRect();
      return {x: left + width / 2, y: top + height / 2};
    })()`)
    );
    for (const [type, buttons] of [
      ["mousePressed", 1],
      ["mouseReleased", 0],
    ])
      await client.send("Input.dispatchMouseEvent", {
        ...point,
        type,
        button: "left",
        buttons,
        clickCount: 1,
      });
  };
  const enterText = async (client, selector, text) => {
    await until(selector, () =>
      client.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!input || input.disabled) return false;
      input.focus(); return true;
    })()`)
    );
    await client.send("Input.insertText", { text });
  };

  const welcome = await page(
    "the Welcome window",
    (url) => url.pathname === "/desktop/welcome"
  );
  await until("the hydrated Welcome window", () =>
    welcome.evaluate(`document.readyState === 'complete' &&
      document.querySelector('[data-testid="desktop-welcome"]') !== null &&
      Boolean(window.grida?.window.open_settings)`)
  );
  await welcome.evaluate("window.grida.window.open_settings()");
  const settings = await page(
    "the Settings window",
    (url) => url.pathname === "/desktop/settings"
  );
  await until("Settings provider custody", () =>
    settings.evaluate(`document.readyState === 'complete' &&
      document.querySelector('[data-testid="desktop-settings"]') !== null &&
      Boolean(window.grida?.secrets.set && window.grida?.chatImageGeneration?.get)`)
  );
  assert.deepEqual(
    await settings.evaluate("window.grida.chatImageGeneration.get()"),
    { provider: "auto", availableProviders: [] }
  );
  const installFixtureKey = async (provider) => {
    const id = JSON.stringify(provider);
    await settings.evaluate(
      `window.grida.secrets.set(${id}, ${JSON.stringify(providers[provider].key)})`
    );
    assert.equal(
      await settings.evaluate(`window.grida.secrets.has(${id})`),
      true
    );
  };
  await installFixtureKey("openrouter");
  console.log(
    "The packaged app opened Welcome and stored the synthetic key through Settings IPC."
  );

  await welcome.evaluate("window.grida.window.open_tools()");
  let tools = await page(
    "the Tools window",
    (url) => url.pathname === "/desktop/tools"
  );
  const fxRoot = path.join(userData, "fx-image-calls", ".fx", "host-calls");
  let panelOperation;
  if (includesPanel) {
    await tools.send("Page.navigate", {
      url: `${browserOrigin}/desktop/tools?tool=image-generator&model=${encodeURIComponent(panelModel)}`,
    });
    await click(tools, 'button[aria-label="Image settings"]');
    const maximumOption = `[...document.querySelectorAll('[role="menuitem"]')]
      .find(item => item.textContent.trim() === 'Maximum')`;
    await until("selection of Maximum quality", () =>
      tools.evaluate(`(() => {
      const option = ${maximumOption};
      if (!option || option.hasAttribute('data-disabled')) return false;
      option.click();
      return true;
    })()`)
    );
    await until("the image settings menu to close", () =>
      tools.evaluate(`!(${maximumOption})`)
    );
    await click(tools, 'button[aria-label="Image settings"]');
    await until("the Maximum quality checkmark", () =>
      tools.evaluate(
        `Boolean((${maximumOption})?.querySelector('.lucide-check'))`
      )
    );
    await tools.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await until("the verified menu to close", () =>
      tools.evaluate(`!(${maximumOption})`)
    );

    const toolInput = 'textarea[placeholder="Describe what you want to see…"]';
    await enterText(tools, toolInput, panelPrompt);
    await click(tools, 'form button[type="submit"]');
    await until(
      "the decoded panel image",
      () =>
        tools.evaluate(
          `document.querySelector('img[alt="${panelPrompt}"]')?.naturalWidth === 2`
        ),
      60_000
    );

    const operations = await readdir(fxRoot);
    assert.equal(operations.length, 1);
    [panelOperation] = operations;
    await verifyImageRun(
      fxRoot,
      panelOperation,
      `${panelModel}@openrouter`,
      panelPng
    );
    console.log("The packaged Sunburst panel rendered its FX output.");
  }

  if (includesPanel) await installFixtureKey("vercel");
  if (chatProvider === "vercel") {
    await settings.evaluate(`window.grida.secrets.delete("openrouter")`);
    assert.equal(
      await settings.evaluate(`window.grida.secrets.has("openrouter")`),
      false
    );
  }
  const expectedProviders =
    chatProvider === "openrouter" ? ["openrouter", "vercel"] : [imageProvider];
  const imageSettings = await settings.evaluate(
    "window.grida.chatImageGeneration.get()"
  );
  assert.equal(imageSettings.provider, "auto");
  assert.deepEqual(imageSettings.availableProviders.sort(), expectedProviders);

  await click(settings, '[role="tab"]', "Media Providers");
  await until("the Automatic chat image provider setting", () =>
    settings.evaluate(`(() => {
      const setting = [...document.querySelectorAll('label')].find(
        label => label.textContent.trim() === 'Chat image generation'
      )?.control;
      return setting?.selectedOptions[0]?.textContent.trim() === 'Automatic';
    })()`)
  );
  await welcome.send("Page.reload");
  await click(welcome, 'button[aria-label="Model connection"]');
  await click(
    welcome,
    '[data-testid="native-effort-panel"] button:has(.lucide-chevron-right)'
  );
  await enterText(welcome, 'input[placeholder="Search all models…"]', "Terra");
  const providerLabel = providers[chatProvider].label;
  const modelOption = `[role="option"][data-value*=${JSON.stringify(providerLabel)} i][data-value*="Terra" i]`;
  await until(`the ${providerLabel} Terra option`, () =>
    welcome.evaluate(`(() => {
      const option = document.querySelector(${JSON.stringify(modelOption)});
      if (!option || option.getAttribute('aria-disabled') === 'true') return false;
      option.click();
      return true;
    })()`)
  );
  await until("the selected Terra chat model", () =>
    welcome.evaluate(
      `document.querySelector('[data-testid="native-effort-panel"]')?.textContent.includes('Terra')`
    )
  );
  await welcome.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await until("the chat model picker to close", () =>
    welcome.evaluate(
      `document.querySelector('button[aria-label="Model connection"][aria-expanded="false"]')?.textContent.includes('Terra')`
    )
  );
  await enterText(
    welcome,
    '.ProseMirror[contenteditable="true"]',
    "Generate the fixture image."
  );
  await click(welcome, 'button[aria-label="Send"]');
  let chat = await page(
    "the native workbench",
    (url) => url.pathname === "/desktop/workspace"
  );
  const retainedChat = await until("the saved chat identity", () =>
    chat.evaluate(`(async () => {
      const url = new URL(location.href);
      const workspaceId = url.searchParams.get('id');
      if (!workspaceId || !window.grida?.chatCatalog) return;
      const page = await window.grida.chatCatalog.list({ workspaceId, limit: 1 })
        .catch(error => {
          if (String(error).includes('chat_catalog_unavailable')) return;
          throw error;
        });
      const session = page?.entries[0]?.sessionId;
      if (!session) return;
      url.searchParams.set('session', session);
      return url.href;
    })()`)
  );
  async function reopenChat() {
    const initialPid = app.pid;
    await stopApp();
    await startApp();
    assert.notEqual(app.pid, initialPid);
    chat = await page("a window after restarting Desktop", (url) =>
      ["/desktop/workspace", "/desktop/welcome"].includes(url.pathname)
    );
    await until("the admitted window after restarting Desktop", () =>
      chat.evaluate(`(async () => {
      if (document.readyState !== 'complete' || !window.grida?.window) return false;
      try { await window.grida.window.open_tools(); return true; } catch { return false; }
    })()`)
    );
    tools = await page(
      "the Tools window after restarting Desktop",
      (url) => url.pathname === "/desktop/tools"
    );
    await chat.send("Page.navigate", { url: retainedChat });
  }
  if (resumeVideo) {
    await until("the accepted Wan job to enter collection", () =>
      backend.videoPolled()
    );
    app.kill("SIGKILL");
    await stopped;
    await reopenChat();
    backend.completeVideo();
    await click(chat, 'button[aria-label="Resume"]');
  }
  await until(
    "the native chat result",
    () => {
      if (backend.errors.length) throw new Error(backend.errors[0]);
      return chat.evaluate(
        `document.body?.innerText.includes(${JSON.stringify(chatAnswer)})`
      );
    },
    60_000
  );
  const readChatImage = (description, previousSource = "") =>
    until(description, () =>
      chat.evaluate(`(async () => {
      const turn = document.querySelector('[data-testid="native-turn-activity"][data-state="collapsed"]');
      const image = turn?.querySelector('figure img[alt="image"][src^="blob:"]');
      const workflow = turn?.querySelector('figure img[alt="compass"][src^="blob:"]');
      if (!image?.naturalWidth || !workflow?.naturalWidth || image.src === ${JSON.stringify(previousSource)}) return;
      if (${includeVideo}) {
        const video = turn.querySelector('figure video[src^="blob:"]');
        if (!video?.videoWidth || !Number.isFinite(video.duration)) return;
        video.muted = true;
        await video.play();
        video.pause();
      }
      const bytes = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
      const workflowBytes = new Uint8Array(await (await fetch(workflow.src)).arrayBuffer());
      return { src: image.src, bytes: [...bytes], workflowBytes: [...workflowBytes] };
    })()`)
    );
  const inlineImage = await readChatImage(
    "the decoded image in the finished chat"
  );
  assert.deepEqual(Buffer.from(inlineImage.bytes), chatPng);
  assert.deepEqual(
    Buffer.from(inlineImage.workflowBytes),
    includeVideo ? animatedGif : chatPng
  );
  await reopenChat();
  const replayedImage = await readChatImage(
    "the decoded image in the reopened chat",
    inlineImage.src
  );
  assert.deepEqual(Buffer.from(replayedImage.bytes), chatPng);
  assert.deepEqual(
    Buffer.from(replayedImage.workflowBytes),
    includeVideo ? animatedGif : chatPng
  );
  if (resumeVideo) {
    // Clicking here would open the tester's default browser. IPC and renderer tests exercise that action.
    await until("the reopened workflow's viewer action", () =>
      chat.evaluate(`[...document.querySelectorAll('[data-testid="native-turn-activity"] button')]
          .some(button => button.textContent.trim() === 'Open workflow' &&
            button.getClientRects().length > 0 && !button.disabled)`)
    );
    console.log(
      "Resume collected the original Wan job. Its chat and the workflow viewer action were available after restarting Desktop."
    );
  }
  if (includeVideo) {
    assert.deepEqual(
      await readFile(backend.chatPaths().find((file) => file.endsWith(".mp4"))),
      movie
    );
    assert.equal(backend.videoPosts.length, 1);
  }
  assert.deepEqual(await readFile(backend.chatImagePath()), chatPng);
  assert.deepEqual(
    (await readdir(path.dirname(backend.chatImagePath()))).sort(),
    backend
      .chatPaths()
      .map((file) => path.basename(file))
      .sort()
  );

  backend.reopen();
  const composer = '.ProseMirror[contenteditable="true"]';
  await enterText(chat, composer, probeInput);
  await click(chat, 'button[aria-label="Send"]');
  await until("an ordinary command to read the reopened output", () =>
    backend.verifiedReads.includes("reopened")
  );
  backend.foreign();
  await chat.evaluate(`(async () => {
    const bridge = window.grida.nativeChat;
    const sessionId = new URL(location.href).searchParams.get('session');
    const { selection } = await bridge.selection({ sessionId });
    const other = await bridge.create();
    const target = { sessionId: other.sessionId };
    const initial = await bridge.selection(target);
    const selected = await bridge.updateSelection(target, initial.revision, crypto.randomUUID(), { profileId: selection.profileId, effort: selection.effort });
    return bridge.submitInRegime('submit', other.attachmentId, 'image-foreign-read', ${JSON.stringify(foreignInput)}, 'act', selection.effort, undefined, selected.revision);
  })()`);
  await until("another chat’s ordinary command to be denied", () =>
    backend.verifiedReads.includes("foreign")
  );
  assert.deepEqual(await readFile(backend.chatImagePath()), chatPng);
  assert.deepEqual(backend.verifiedReads, ["first", "reopened", "foreign"]);
  const completed = await readdir(fxRoot).catch((error) => {
    if (error.code === "ENOENT" && !includesPanel) return [];
    throw error;
  });
  assert.equal(completed.length, Number(includesPanel));
  if (panelOperation) assert(completed.includes(panelOperation));
  const expectedImages = [
    ...(includesPanel
      ? [{ provider: "openrouter", model: panelModel, prompt: panelPrompt }]
      : []),
    { provider: imageProvider, model: chatImageModel, prompt: chatPrompt },
    { provider: imageProvider, model: chatImageModel, prompt: workflowPrompt },
  ];
  assert.deepEqual(backend.images, expectedImages);
  assert.deepEqual(
    backend.chatRequests,
    Array(includeVideo ? 10 : 9).fill(chatProvider)
  );
  assert.deepEqual(
    backend.requests.filter((request) =>
      Object.values(providers).some(
        ({ host, image }) => request === `POST ${host}${image}`
      )
    ),
    expectedImages.map(({ provider }) => {
      const { host, image } = providers[provider];
      return `POST ${host}${image}`;
    })
  );
  assert.deepEqual(backend.errors, []);

  await tools.send("Page.navigate", { url: `${browserOrigin}/desktop/tools` });
  const recents = await until("the Tools media bridge", () =>
    tools.evaluate(
      `document.readyState === 'complete' && window.grida?.media?.list ? window.grida.media.list() : null`
    )
  );
  assert.equal(recents.length, includesPanel ? 1 : 0);
  const recent = '[aria-labelledby="tools-recents"] a[href*="item="]';
  await until("the retained images in Tools Recents", () =>
    tools.evaluate(
      `document.querySelectorAll(${JSON.stringify(recent)}).length === ${recents.length}`
    )
  );
  const recentLinks = await tools.evaluate(
    `[...document.querySelectorAll(${JSON.stringify(recent)})].map(link => link.href)`
  );
  assert.deepEqual(
    recentLinks.map((href) => new URL(href).searchParams.get("item")),
    recents.map(({ id }) => id)
  );
  let previousImage = null;
  const dimensions = [];
  for (const href of recentLinks) {
    const url = new URL(href);
    await click(
      tools,
      `${recent}[href=${JSON.stringify(url.pathname + url.search)}]`
    );
    const image = await until("a decoded retained image", () =>
      tools.evaluate(`(() => {
        const image = document.querySelector('img[alt="image-1.png"][src^="blob:"]');
        if (location.href !== ${JSON.stringify(href)} || !image || image.src === ${JSON.stringify(previousImage)} || !image.naturalWidth)
          return;
        return { src: image.src, width: image.naturalWidth, height: image.naturalHeight };
      })()`)
    );
    previousImage = image.src;
    dimensions.push(`${image.width}x${image.height}`);
  }
  assert.deepEqual(dimensions, includesPanel ? ["2x2"] : []);
  console.log(
    `The packaged chat used ${providerLabel} for reasoning and ${providers[imageProvider].label} for GPT Image 2.6 Sunburst. Restricted shells ran concurrent estimates, one-shot generation and an authored workflow. The chat reopened its PNG${includeVideo ? ", animated GIF and playable Wan video" : " and workflow PNG"} inline. Another chat was denied access. Tools Recents ${includesPanel ? "contained only the panel’s output" : "was empty"}.`
  );
} catch (error) {
  console.error(output);
  console.error(
    "Fixture evidence",
    JSON.stringify({
      images: backend?.images,
      chatRequests: backend?.chatRequests,
      errors: backend?.errors,
      requests: backend?.requests,
    })
  );
  if (browser) {
    const targets = await browser.send("Target.getTargets").catch(() => null);
    console.error(
      "Packaged windows",
      targets?.targetInfos.map(({ url }) => url)
    );
  }
  for (const page of pages) {
    const state = await page
      .evaluate(
        "({ url: location.href, text: document.body?.innerText.slice(0, 2500) })"
      )
      .catch(() => null);
    if (state) console.error(JSON.stringify(state));
  }
  throw error;
} finally {
  await stopApp();
  if (backend) await closeServers(backend.servers);
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
