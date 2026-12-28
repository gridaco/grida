const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");
require("../scripts/hidden-electron.cjs")(app);

const [page, profile] = process.argv.slice(2);
app.setPath("userData", profile);
app.setPath("sessionData", profile);

async function run() {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  const contents = window.webContents;
  const rendererErrors = [];
  contents.on("console-message", ({ level, message }) => {
    if (level === "error") rendererErrors.push(message);
  });
  const evaluate = (fn, ...args) =>
    contents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const waitFor = async (description, predicate, ...args) => {
    const deadline = Date.now() + 4_000;
    while (!(await evaluate(predicate, ...args))) {
      if (rendererErrors.length) throw new Error(rendererErrors.join("\n"));
      if (Date.now() >= deadline) throw new Error(`Timed out: ${description}`);
      await delay(20);
    }
  };
  const click = async (find, button = "left", modifiers = 0, ...args) => {
    const point = await evaluate(find, ...args);
    assert.ok(point, "The control to click is present");
    await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button,
      clickCount: 1,
      modifiers,
      ...point,
    });
    await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button,
      clickCount: 1,
      modifiers,
      ...point,
    });
  };

  try {
    await window.loadFile(page);
    await waitFor(
      "the media card to mount",
      () => !!document.querySelector("button[data-role='video-media-item']")
    );
    contents.debugger.attach("1.3");
    await evaluate(() =>
      document.querySelector("[aria-label='Chat draft']").focus()
    );
    const chatDraft = "A separate Chat draft";
    await contents.insertText(chatDraft);
    const center = (selector) => {
      const { x, y, width, height } = document
        .querySelector(selector)
        .getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    };
    const openComment = async () => {
      await click(center, "right", 0, "button[data-role='video-media-item']");
      await waitFor("the focused comment field", () =>
        document.activeElement?.matches("textarea[aria-label='Comment']")
      );
    };
    const press = async (key) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await contents.debugger.sendCommand("Input.dispatchKeyEvent", {
          type,
          key,
          code: key,
          windowsVirtualKeyCode: key === "Enter" ? 13 : 27,
        });
      }
    };
    await openComment();
    await contents.insertText("Tighten this cut");
    await press("Enter");
    await waitFor(
      "the composer to close before Chat accepts",
      () =>
        window.filmCommentTest.attempts.length === 1 &&
        !document.querySelector("[role='dialog'][aria-label='Media actions']")
    );
    assert.equal(
      await evaluate(() => document.querySelector("[role='alert']") === null),
      true
    );

    await evaluate(() => window.filmCommentTest.failFirst());
    await waitFor("the Film comment failure notice", () =>
      document
        .querySelector("[role='alert']")
        ?.textContent.includes("Simulated comment delivery failure.")
    );
    assert.match(
      await evaluate(
        () => document.querySelector("[role='alert']").textContent
      ),
      /Interview clip/
    );
    await click(() => {
      const retry = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent.trim() === "Retry"
      );
      const { x, y, width, height } = retry.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
    await waitFor("the retry to remain visible while pending", () =>
      Array.from(document.querySelectorAll("[role='status']")).some((element) =>
        element.textContent.includes("Retrying comment…")
      )
    );
    const attempts = await evaluate(() => window.filmCommentTest.attempts);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);

    await evaluate(() => window.filmCommentTest.acceptRetry());
    await waitFor(
      "the recovery notice to clear",
      () =>
        !Array.from(document.querySelectorAll("button")).some(
          (button) => button.textContent.trim() === "Retry"
        )
    );
    assert.equal(
      await evaluate(() =>
        document.querySelector("[role='dialog'][aria-label='Media actions']")
      ),
      null
    );
    assert.equal(
      await evaluate(
        () => document.querySelector("[aria-label='Chat draft']").value
      ),
      chatDraft
    );

    const button = (name) => `button[aria-label="${name}"]`;
    const clickButton = (name) => click(center, "left", 0, button(name));
    const waitForButton = (name) =>
      waitFor(
        name,
        (selector) => !!document.querySelector(selector),
        button(name)
      );
    const dictate = async () => {
      await clickButton("Dictate");
      await waitFor(
        "Send while recording",
        () =>
          !!document.querySelector('button[aria-label="Stop dictation"]') &&
          !!document.querySelector('button[aria-label="Send to Chat"]:enabled')
      );
    };
    const expectPending = async () => {
      await waitForButton("Sending…");
      assert.equal(
        await evaluate(() => window.filmCommentTest.attempts.length),
        2
      );
    };

    await openComment();
    await waitForButton("Dictate");
    await contents.insertText("Cut");
    await dictate();
    await clickButton("Stop dictation");
    await waitForButton("Transcribing…");
    await evaluate(() => window.filmCommentTest.transcribe("earlier."));
    await waitFor(
      "the editable transcript",
      () =>
        document.querySelector('textarea[aria-label="Comment"]')?.value ===
        "Cut earlier."
    );
    await dictate();
    await clickButton("Send to Chat");
    await expectPending();
    await evaluate(() => window.filmCommentTest.transcribe(""));
    await waitFor(
      "an empty transcript to leave the draft open",
      () =>
        !!document.querySelector('button[aria-label="Dictate"]') &&
        document.querySelector('textarea[aria-label="Comment"]')?.value ===
          "Cut earlier."
    );
    await dictate();
    await press("Escape");
    await waitForButton("Transcribing…");
    await press("Enter");
    await expectPending();
    await clickButton("Cancel dictation");
    await waitForButton("Dictate");
    assert.equal(
      await evaluate(() => document.activeElement.value),
      "Cut earlier."
    );
    await dictate();
    await press("Enter");
    await press("Enter");
    await expectPending();
    await evaluate(() => window.filmCommentTest.transcribe("Keep the audio."));
    await waitFor(
      "the dictated comment to close",
      () => !document.querySelector('[aria-label="Media actions"]')
    );
    assert.deepEqual(
      await evaluate(() =>
        window.filmCommentTest.attempts.slice(2).map(({ text }) => text)
      ),
      ["Cut earlier. Keep the audio."]
    );

    await evaluate(() => {
      window.filmCommentTest.openSelectionComment =
        window.filmCommentTest.mountMediaSelection();
    });
    await waitFor(
      "the two media options",
      () =>
        document.querySelectorAll(
          '[data-testid="media-selection"] [role="option"]'
        ).length === 2
    );
    const mediaOptionCenter = (source) => {
      const card = document.querySelector(
        `[data-testid="media-selection"] [role="option"][data-source="${source}"]`
      );
      const { x, y, width, height } = card.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    };
    await click(mediaOptionCenter, "left", 0, "interview.mp4");
    await click(mediaOptionCenter, "left", 4, "outro.mp4");
    await waitFor(
      "both cards to be selected",
      () =>
        document.querySelectorAll(
          '[data-testid="media-selection"] [aria-selected="true"]'
        ).length === 2
    );
    await evaluate(() => window.filmCommentTest.openSelectionComment());
    await click(mediaOptionCenter, "left", 0, "outro.mp4");
    await waitFor(
      "the comment to move",
      () => !!window.filmCommentTest.retargeted
    );
    assert.deepEqual(await evaluate(() => window.filmCommentTest.retargeted), {
      text: "Keep the note",
      sources: ["interview.mp4", "outro.mp4"],
    });
    await evaluate(() => window.filmCommentTest.openSelectionComment());
    await click(() => {
      const { x, y, width, height } = document
        .querySelector('[data-testid="outside-media-selection"]')
        .getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
    await waitFor(
      "an outside click to clear the selection",
      () =>
        !document.querySelector(
          '[data-testid="media-selection"] [aria-selected="true"]'
        )
    );

    assert.deepEqual(rendererErrors, []);
  } finally {
    window.destroy();
  }
}

run().then(
  () => {
    console.log("Film comment Electron scenario passed");
    app.exit(0);
  },
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
