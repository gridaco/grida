import { Editor } from "@tiptap/core";
import { afterEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { ComposerCore } from "./composer-core";
import { ComposerHistory } from "./composer-history";
import { ComposerTiptap } from "./composer-tiptap";
import { ComposerTiptapHistory } from "./composer-tiptap-history";

let editor: Editor;
afterEach(() => {
  editor.destroy();
  document.body.replaceChildren();
});

function setup() {
  const element = document.createElement("div");
  document.body.append(element);
  const core = new ComposerCore();
  editor = new Editor({
    element,
    extensions: ComposerTiptap.extensions({ placeholder: "Compose" }),
    editorProps: {
      handleKeyDown(_view, event) {
        return ComposerTiptap.handleKeyDown({
          editor,
          event,
          core,
          triggerIndex: core.getSnapshot().triggerIndex,
          moveTriggerIndex: (delta) => core.moveTriggerIndex(delta),
          submit() {},
        });
      },
    },
    onUpdate: ({ editor }) => ComposerTiptap.syncCore(core, editor),
  });
  const history = new ComposerHistory();
  ComposerTiptapHistory.for(editor).configure({
    scope: history,
    active: true,
    history,
    source: {
      previous: () => [
        { id: "latest", text: "**Latest**" },
        { id: "earlier", text: "Earlier" },
      ],
    },
  });
  editor.view.focus();
}

it("browses sent prompts in both directions and restores the empty draft as one undoable step", async () => {
  setup();
  await userEvent.keyboard("{ArrowUp}{ArrowUp}");
  expect(editor.getText()).toBe("Earlier");
  await userEvent.keyboard("{ArrowUp}{ArrowDown}");
  expect(editor.getText()).toBe("Latest");
  expect(editor.view.dom.querySelector("strong")?.textContent).toBe("Latest");
  await userEvent.keyboard("{ArrowDown}");
  expect(editor.isEmpty).toBe(true);
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getText()).toBe("Latest");
  await userEvent.keyboard("{ArrowUp}");
  expect(editor.getText()).toBe("Earlier");
});

it("leaves edits alone and starts from the latest prompt after a manual clear", async () => {
  setup();
  await userEvent.keyboard("{ArrowUp} prose{ArrowUp}{ArrowDown}");
  expect(editor.getText()).toBe("Latest prose");
  editor.commands.clearContent();
  await userEvent.keyboard("{ArrowUp}");
  expect(editor.getText()).toBe("Latest");
});
