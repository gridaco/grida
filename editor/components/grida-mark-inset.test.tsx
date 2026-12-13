import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GridaMarkInset } from "@grida/react-icons/logos";

it("keeps the chat link mask in sync with GridaMarkInset", () => {
  const mask = new URL("./grida-mark-inset.svg", import.meta.url);
  expect(readFileSync(mask, "utf8").trim()).toBe(
    renderToStaticMarkup(<GridaMarkInset />)
  );
});
