import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { filmExtension } from "../film-extension.mjs";

const windows = process.platform === "win32";
const packagedApp = process.argv[2] && path.resolve(process.argv[2]);
assert(
  packagedApp,
  "Usage: node scripts/smoke-packaged-film.mjs <app executable>"
);
const resources = path.resolve(
  path.dirname(packagedApp),
  process.platform === "darwin" ? "../Resources" : "resources"
);
const projectName = "Packaged Film Smoke";
const marker = '[data-role="timeline-marker"]';
const preview = `document.querySelector('[data-role="preview"]')`;
const playback = `document.querySelector('[data-role="playback"]')`;
const rendererOrigin = "grida-app://desktop";

async function waitFor(description, probe, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await sleep(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

// Keep the packaged account and update clients on their normal HTTPS origin.
// Chromium routes that origin to an isolated fixture with an ephemeral TLS key.
async function hostedFixture(directory) {
  const key = path.join(directory, "key.pem");
  const cert = path.join(directory, "cert.pem");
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
      "/CN=grida.co",
      "-addext",
      "subjectAltName=DNS:grida.co",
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
  const responses = new Map([
    ["/desktop/auth/me", { user: { id: "packaged-film-fixture" } }],
    [
      "/desktop/support-policy",
      { minimumVersion: "0.0.1", installerVersion: "0.0.1" },
    ],
  ]);
  const server = createServer(
    { key: await readFile(key), cert: certificate },
    (req, res) => {
      if (req.url === "/desktop/auth/migrate-onboarding") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><title>Empty Desktop migration fixture</title>"
        );
        return;
      }
      const body = responses.get(req.url);
      res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body ?? {}));
    }
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: server.address().port, pin, server };
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const pending = new Map();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  });
  return {
    close: () => socket.close(),
    send(method, params) {
      const request = ++id;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(request);
          reject(new Error(`${method} did not respond`));
        }, 5000);
        pending.set(request, ({ error, result }) => {
          clearTimeout(timeout);
          pending.delete(request);
          if (error) reject(new Error(error.message));
          else resolve(result);
        });
        socket.send(JSON.stringify({ id: request, method, params }));
      });
    },
  };
}

const scratch = await mkdtemp(
  path.join(await realpath(tmpdir()), "grida-film-smoke-")
);
let fixture;
try {
  const profile = path.join(scratch, "profile");
  const history = path.join(profile, "project-history");
  const project = path.join(scratch, projectName);
  const timeline = path.join(project, "composition.timeline");
  await mkdir(history, { recursive: true });
  await mkdir(project);
  await writeFile(
    path.join(profile, "preferences.json"),
    JSON.stringify({
      schema_version: 1,
      onboarding: { completed_version: 1 },
      migrations: { renderer_onboarding_v1: true },
    }),
    { mode: 0o600 }
  );
  const recentFile = path.join(history, "recent.json");
  await writeFile(
    recentFile,
    JSON.stringify([
      {
        path: await realpath(project),
        kind: "film",
        pinned: false,
        opened_at: 1,
      },
    ]),
    { mode: 0o600 }
  );

  // The same two-tone movie as the Nothing release check makes the displayed frame
  // observable and requires the package's actual decoder and shared libraries.
  const ffmpeg = path.join(
    resources,
    filmExtension.resourceDirectory,
    "native",
    windows ? "ffmpeg.exe" : "ffmpeg"
  );
  const movie = path.join(project, "colors.mov");
  execFileSync(
    ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:r=24:d=2",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=160x90:r=24:d=2",
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0[out]",
      "-map",
      "[out]",
      "-c:v",
      "qtrle",
      "-pix_fmt",
      "rgb24",
      movie,
    ],
    { timeout: 30_000, stdio: "pipe" }
  );
  await writeFile(
    path.join(project, "outro.nothing"),
    '<scene background="#FFFFFFFF"/>'
  );
  const original = `#timeline 0.9
composition fps 24/1 size 160x90
[0,48) V1 colors.mov in 8
[64,96) V1 colors.mov in 64
[88,96) V2 outro.nothing
`;
  await writeFile(timeline, original);
  fixture = await hostedFixture(scratch);

  async function launch(check) {
    const app = spawn(
      packagedApp,
      [
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        "--no-proxy-server",
        `--host-resolver-rules=MAP grida.co 127.0.0.1:${fixture.port}`,
        `--ignore-certificate-errors-spki-list=${fixture.pin}`,
        "--disable-gpu",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-background-timer-throttling",
        "--disable-agent",
      ],
      {
        env: {
          ...process.env,
          GRIDA_HOME: path.join(scratch, "home"),
          GRIDA_AGENT_DISABLE_MODELS_FETCH: "1",
          SDL_AUDIODRIVER: "dummy",
          ...(windows && { LOCALAPPDATA: path.join(scratch, "local") }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let output = "";
    for (const stream of [app.stdout, app.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output = (output + chunk).slice(-24_000);
      });
    }
    const exited = once(app, "exit");
    // Preserve the spawn failure even if it precedes the first DevTools poll.
    void exited.catch(() => {});
    let browser;
    let page;
    try {
      const endpoint = await waitFor(
        "the packaged app's DevTools endpoint",
        () => {
          if (app.exitCode !== null)
            throw new Error(`Grida exited with ${app.exitCode}`);
          return output.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
        }
      );
      browser = await connect(endpoint);
      const target = await waitFor(
        "the packaged Welcome window",
        async () => {
          const { targetInfos } = await browser.send("Target.getTargets");
          return targetInfos.find(
            ({ type, url }) =>
              type === "page" &&
              url.split("?", 1)[0] === `${rendererOrigin}/desktop/welcome`
          );
        },
        45_000
      );
      const origin = new URL(endpoint).host;
      page = await connect(`ws://${origin}/devtools/page/${target.targetId}`);
      const evaluate = async (expression) => {
        const value = await page.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
        });
        if (value.exceptionDetails)
          throw new Error(
            value.exceptionDetails.exception?.description ??
              value.exceptionDetails.text
          );
        return value.result.value;
      };
      const click = (selector) =>
        evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      const videos = 'button[data-preset="video"]:not([aria-disabled])';
      await waitFor("the available Videos tab", () =>
        evaluate(
          `document.readyState === 'complete' && document.querySelector(${JSON.stringify(videos)}) !== null`
        )
      );
      await click(videos);
      const card = "button[data-video-project-card][data-existing]:enabled";
      await waitFor("the Film Recents card", () =>
        evaluate(
          `document.querySelector(${JSON.stringify(card)})?.textContent.trim() === ${JSON.stringify(projectName)}`
        )
      );
      await click(card);
      await waitFor(
        "the first presented Film frame",
        () =>
          evaluate(
            `document.querySelector('[data-video-editor][data-ready="true"]') !== null`
          ),
        45_000
      );
      await check(evaluate, click, page.send);
    } catch (error) {
      console.error(output);
      if (page) {
        const result = await page
          .send("Runtime.evaluate", {
            expression: `({ url: location.href, status: document.querySelector('[data-role="editor-status"]')?.textContent, text: document.body?.innerText.slice(0, 2000) })`,
            returnByValue: true,
          })
          .catch(() => undefined);
        console.error(result?.result.value);
      }
      throw error;
    } finally {
      page?.close();
      if (browser) void browser.send("Browser.close").catch(() => {});
      const stopped = await Promise.race([
        exited.then(
          () => true,
          () => true
        ),
        sleep(5000, false),
      ]);
      if (!stopped) {
        app.kill();
        await exited;
      }
      browser?.close();
    }
  }

  await launch(async (evaluate, click, send) => {
    const frame = () => evaluate(`Number(${preview}.dataset.frame)`);
    const pixel = () =>
      evaluate(
        `${preview}.getContext('2d').getImageData(80, 45, 1, 1).data[0]`
      );
    // Open the actual movie thumbnail before playing. Its sampler must leave
    // the source identity used by the timeline worker unchanged.
    await waitFor("the movie thumbnail", () =>
      evaluate(
        `document.querySelector('[data-source="colors.mov"] canvas[data-role="video-media-thumbnail"]:not([hidden])') !== null`
      )
    );
    assert.equal(await frame(), 0);
    assert((await pixel()) < 16, "Expected the decoded black frame");
    await click('[data-role="playback"]');
    await waitFor("playback to advance", async () => (await frame()) >= 5);
    if (await evaluate(`${playback}.hasAttribute('data-playing')`))
      await click('[data-role="playback"]');
    await waitFor(
      "playback to pause",
      async () => !(await evaluate(`${playback}.hasAttribute('data-playing')`))
    );
    console.log("Packaged Film decoded video and advanced playback.");

    const { left, top, width } = await evaluate(
      `document.querySelector('[role="slider"][aria-label="Timeline playhead"]').getBoundingClientRect().toJSON()`
    );
    const y = top + 10;
    for (const [type, x, buttons] of [
      ["mousePressed", left + width * 0.15, 1],
      ["mouseMoved", left + width * 0.75, 1],
      ["mouseReleased", left + width * 0.75, 0],
    ]) {
      await send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        buttons,
        clickCount: 1,
      });
    }
    await waitFor(
      "the scrubbed white frame",
      async () => (await frame()) >= 48 && (await pixel()) > 240
    );
    await click('[data-role="add-marker"]');
    await waitFor(
      "the marker autosave",
      async () => (await readFile(timeline, "utf8")) !== original
    );

    // Keep focus in Grida's toolbar so M takes the host shortcut. Skim the
    // empty V2 row first over the trimmed V1 shot, then over a gap on both.
    await evaluate(`document.querySelector('[data-role="playback"]').focus()`);
    const row = await evaluate(
      `document.querySelector('[data-timeline-row="lane/V2"]').getBoundingClientRect().toJSON()`
    );
    for (const at of [33, 56]) {
      const before = await readFile(timeline, "utf8");
      // The fitted timeline starts eight CSS pixels in. Aim at the frame center.
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: left + 8 + ((width - 8) * (at + 0.5)) / 96,
        y: row.top + row.height / 2,
      });
      await waitFor(
        `V2 skim at frame ${at}`,
        async () =>
          (await frame()) === at &&
          (await evaluate(
            `!!document.querySelector('[data-role="add-marker"]:enabled')`
          ))
      );
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", {
          type,
          key: "m",
          code: "KeyM",
          windowsVirtualKeyCode: 77,
        });
      }
      await waitFor(
        `M autosave at frame ${at}`,
        async () => (await readFile(timeline, "utf8")) !== before
      );
    }
    assert(JSON.parse(await readFile(recentFile, "utf8"))[0].opened_at > 1);
    console.log(
      "Timeline scrub showed a different decoded frame and saved the marker."
    );
  });

  await launch(async (evaluate) => {
    await waitFor("three saved markers after reopening from Recents", () =>
      evaluate(`document.querySelectorAll('${marker}').length === 3`)
    );
    const saved = await readFile(timeline, "utf8");
    assert.match(saved, /^\[0,48\) V1 colors\.mov in 8\n  marker \S+ at 41f$/m);
    assert.match(saved, /^marker \S+ at 56f$/m);
    assert.equal(
      await evaluate(
        `document.querySelectorAll('${marker}[data-on-clip]').length`
      ),
      2
    );
  });
  console.log(
    "Packaged Film restored the trimmed clip marker and gap ruler marker."
  );

  if (!windows) {
    // Reuse the confined command fixture here to check the other end of
    // the workflow. Videos must present and save edits to a generated cut.
    const inputs = path.join(scratch, "generator");
    await cp(new URL("./fixtures/python/", import.meta.url), inputs, {
      recursive: true,
    });
    execFileSync(
      path.join(resources, "managed-python", "grida-python"),
      ["make_video.py", "generated"],
      {
        cwd: inputs,
        timeout: 45_000,
        env: {
          HOME: scratch,
          PATH: path.join(resources, "bundled-programs", "bin"),
        },
      }
    );
    await cp(path.join(inputs, "generated"), project, { recursive: true });
    const generated = await readFile(timeline, "utf8");
    await launch(async (evaluate, click) => {
      await waitFor("the red product in the generated first shot", () =>
        evaluate(
          `${preview}.getContext('2d').getImageData(80, 28, 1, 1).data[0] > 240`
        )
      );
      await click('[data-role="add-marker"]');
      await waitFor("a saved edit to the generated cut", async () => {
        const edited = await readFile(timeline, "utf8");
        return (
          edited !== generated &&
          edited.includes("shot-0.nothing") &&
          edited.includes("marker ")
        );
      });
    });
    console.log("Videos opened the Python cut and saved an edit.");
  }
} finally {
  fixture?.server.closeAllConnections();
  fixture?.server.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10 });
}
