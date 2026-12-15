import { KeyCode, M, kb, match } from "@grida/keybinding";

const find = kb(KeyCode.KeyF, M.CtrlCmd);

/** Bind only while the pane is presented. Multiple chats can share a window. */
export function bindChatFindShortcut(pane: HTMLElement, open: () => void) {
  const doc = pane.ownerDocument;

  function owns(target: EventTarget | null) {
    return (
      target instanceof Element &&
      pane.contains(target) &&
      !target.closest(
        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
      )
    );
  }

  // Clicking or selecting plain transcript text can leave focus on the body.
  // Remember which pane was touched without moving the caret or selection.
  let lastInteractionInPane = false;
  function remember(event: Event) {
    lastInteractionInPane = owns(event.target);
  }

  // Bubble after focused controls but before the workbench's window shortcuts.
  function keydown(event: KeyboardEvent) {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      (!event.metaKey && !event.ctrlKey) ||
      !match(event, find)
    )
      return;

    const inPane =
      event.target === doc.body ? lastInteractionInPane : owns(event.target);
    if (
      !inPane ||
      !pane.isConnected ||
      pane.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;

    event.preventDefault();
    if (!event.repeat) open();
  }

  doc.addEventListener("pointerdown", remember, true);
  doc.addEventListener("focusin", remember, true);
  doc.addEventListener("keydown", keydown);
  return () => {
    doc.removeEventListener("pointerdown", remember, true);
    doc.removeEventListener("focusin", remember, true);
    doc.removeEventListener("keydown", keydown);
  };
}
