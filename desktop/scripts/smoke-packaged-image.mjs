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
assert(
  process.platform === "darwin" &&
    executable &&
    ["openrouter", "vercel", "chatgpt"].includes(chatProvider),
  "Usage on macOS: node scripts/smoke-packaged-image.mjs <packaged Insiders executable> [openrouter|vercel|chatgpt]"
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
const chatAnswer = "The fixture image is ready in Recents.";
const panelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==",
  "base64"
);
const chatPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=",
  "base64"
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

function replyToSubscription(res, openTool, reply) {
  const id = openTool ? chatToolCall : "packaged-image-message";
  const item = openTool
    ? {
        type: "function_call",
        id,
        call_id: id,
        status: "completed",
        name: "generate_image",
        arguments: JSON.stringify({ prompt: chatPrompt }),
      }
    : {
        type: "message",
        id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: reply, annotations: [] }],
      };
  const events = [
    ...(!openTool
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
  const chatRequests = [];
  let chatMediaId;
  const errors = [];
  const requests = [];
  let requestedTool = false;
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
        pathname === route.image || pathname === route.chat,
        "Unexpected synthetic provider POST"
      );
      assert(
        req.headers.authorization === `Bearer ${route.key}`,
        "Expected the selected provider's synthetic key"
      );
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (pathname === route.image) {
        const panel = body.prompt === panelPrompt;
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
          assert.equal(body.prompt, chatPrompt);
          assert.equal(providerOptions?.quality, undefined);
          assert([undefined, "auto"].includes(providerOptions?.background));
        }
        const base64 = (panel ? panelPng : chatPng).toString("base64");
        return json(
          200,
          provider === "vercel"
            ? { images: [base64] }
            : {
                data: [{ b64_json: base64, media_type: "image/png" }],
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
      const resultCall = subscription
        ? chatToolCall
        : body.messages
            ?.flatMap((item) => item.tool_calls ?? [])
            .find(({ function: tool }) => tool?.name === "generate_image")?.id;
      const result = subscription
        ? body.input?.find(
            (item) =>
              item.type === "function_call_output" &&
              item.call_id === chatToolCall
          )
        : body.messages?.find(
            (item) => item.role === "tool" && item.tool_call_id === resultCall
          );
      const offersImage = body.tools?.some(
        (tool) =>
          (subscription ? tool.name : tool.function?.name) === "generate_image"
      );
      const imageTurn = offersImage || result;
      if (imageTurn) {
        assert.equal(provider, chatProvider);
        chatRequests.push(provider);
      }
      if (result) {
        const receipt = JSON.stringify(result);
        chatMediaId = receipt.match(
          /Desktop Recents \(media item ([\da-f-]{36})\)/
        )?.[1];
        assert(chatMediaId, "Expected the image tool's retained media receipt");
      }
      const opensTool = offersImage && !requestedTool;
      requestedTool ||= opensTool;
      const answer = result ? chatAnswer : "Fixture image";
      if (subscription) return replyToSubscription(res, opensTool, answer);
      const delta = opensTool
        ? {
            tool_calls: [
              {
                id: chatToolCall,
                index: 0,
                type: "function",
                function: {
                  name: "generate_image",
                  arguments: JSON.stringify({ prompt: chatPrompt }),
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
            finish_reason: opensTool ? "tool_calls" : "stop",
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
  await Promise.all(servers.map((server) => once(server, "listening")));
  return {
    servers,
    provider,
    pin,
    images,
    chatRequests,
    chatMediaId: () => chatMediaId,
    errors,
    requests,
  };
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
const userData = path.join(root, "browser");
const userHome = path.join(root, "home");
const gridaHome = path.join(userHome, ".grida");
await mkdir(userData, { mode: 0o700 });
await mkdir(path.join(userHome, "Documents"), { recursive: true, mode: 0o700 });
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

const backend = await fixture(root);
const providerMappings = Object.values(providers).map(
  ({ host }) => `MAP ${host} 127.0.0.1:${backend.provider.address().port}`
);
const app = spawn(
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
let output = "";
for (const stream of [app.stdout, app.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    output = (output + chunk).slice(-20_000);
  });
}
const stopped = once(app, "exit");
void stopped.catch(() => {});
let browser;
const pages = [];

try {
  const endpoint = await until("the packaged DevTools endpoint", () => {
    if (app.exitCode !== null)
      throw new Error(`Grida exited with ${app.exitCode}`);
    return output.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
  });
  browser = await connect(endpoint);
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
  const tools = await page(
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
  const chat = await page(
    "the native workbench",
    (url) => url.pathname === "/desktop/workspace"
  );
  await until(
    "the native chat result",
    () =>
      chat.evaluate(
        `[${JSON.stringify(chatAnswer)}, ${JSON.stringify(`Generated image · ${chatPrompt}`)}]
          .every(text => document.body?.innerText.includes(text))`
      ),
    60_000
  );
  const readChatImage = (description, previousSource = "") =>
    until(description, () =>
      chat.evaluate(`(async () => {
      const turn = document.querySelector('[data-testid="native-turn-activity"][data-state="collapsed"]');
      const image = turn?.querySelector('img[alt="Generated image"][src^="blob:"]');
      if (!image?.naturalWidth || image.src === ${JSON.stringify(previousSource)}) return;
      const bytes = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
      return { src: image.src, bytes: [...bytes] };
    })()`)
    );
  const inlineImage = await readChatImage(
    "the decoded image in the finished chat"
  );
  assert.deepEqual(Buffer.from(inlineImage.bytes), chatPng);
  const retainedChat = await until("the saved chat identity", () =>
    chat.evaluate(`(async () => {
      const url = new URL(location.href);
      const workspaceId = url.searchParams.get('id');
      const page = await window.grida.chatCatalog.list({ workspaceId, limit: 1 });
      const session = page.entries[0]?.sessionId;
      if (!session) return;
      url.searchParams.set('session', session);
      return url.href;
    })()`)
  );
  await chat.send("Page.navigate", { url: retainedChat });
  const replayedImage = await readChatImage(
    "the decoded image in the reopened chat",
    inlineImage.src
  );
  assert.deepEqual(Buffer.from(replayedImage.bytes), chatPng);
  const completed = await readdir(fxRoot);
  assert.equal(completed.length, includesPanel ? 2 : 1);
  if (panelOperation) assert(completed.includes(panelOperation));
  const chatOperation = completed.find((id) => id !== panelOperation);
  await verifyImageRun(
    fxRoot,
    chatOperation,
    `${chatImageModel}@${imageProvider}`,
    chatPng
  );
  const expectedImages = [
    ...(includesPanel
      ? [{ provider: "openrouter", model: panelModel, prompt: panelPrompt }]
      : []),
    { provider: imageProvider, model: chatImageModel, prompt: chatPrompt },
  ];
  assert.deepEqual(backend.images, expectedImages);
  assert.deepEqual(backend.chatRequests, [chatProvider, chatProvider]);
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
  const recent = '[aria-labelledby="tools-recents"] a[href*="item="]';
  await until("the retained images in Tools Recents", () =>
    tools.evaluate(
      `document.querySelectorAll(${JSON.stringify(recent)}).length === ${expectedImages.length}`
    )
  );
  const recentLinks = await tools.evaluate(
    `[...document.querySelectorAll(${JSON.stringify(recent)})].map(link => link.href)`
  );
  assert.equal(new Set(recentLinks).size, expectedImages.length);
  assert(
    recentLinks.some(
      (href) => new URL(href).searchParams.get("item") === backend.chatMediaId()
    ),
    "Expected the exact image receipt from the chat in Tools Recents"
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
  assert.deepEqual(dimensions.sort(), includesPanel ? ["1x1", "2x2"] : ["1x1"]);
  console.log(
    `The packaged chat used ${providerLabel} for reasoning and automatically routed GPT Image 2.6 Sunburst through ${providers[imageProvider].label} with FX. The exact image rendered in the finished and reopened chat and in Tools Recents.`
  );
} catch (error) {
  console.error(output);
  console.error(
    "Fixture evidence",
    JSON.stringify({
      images: backend.images,
      chatRequests: backend.chatRequests,
      errors: backend.errors,
      requests: backend.requests,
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
  for (const page of pages) page.close();
  if (browser) void browser.send("Browser.close").catch(() => {});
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
  browser?.close();
  for (const server of backend.servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
