// Explicit opt-in, uses a real installed agent and may consume plan credits.
// Only a random test marker is submitted. No workspace content or credentials.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AcpProcess } from "../src/main/acp-process";

async function smoke() {
  const agent = process.argv[2];
  if ((agent !== "claude" && agent !== "codex") || process.argv[3] !== "--live")
    throw new Error("Specify codex or claude followed by --live.");
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "acp-empty-"));
  const install = AcpProcess.discover(agent, __dirname, folder);
  if (!install)
    throw new Error("Install the requested agent and build its adapter.");
  let output = "";
  const handle = AcpProcess.launch(
    install,
    __dirname,
    folder,
    (event) => {
      if (event.type === "text") output += event.text;
      if (event.type === "permission") void handle.client.cancel();
      if (event.type === "models")
        console.info(agent, "model choices", event.models.options.length);
    },
    { kind: "session" }
  );
  const deadline = setTimeout(() => void handle.close(), 90_000);
  try {
    await handle.client.start(folder);
    console.info(agent, "session ready");
    const marker = "violet-" + randomUUID().slice(0, 6);
    for (const [i, prompt] of [
      "Reply with only the following marker, without using tools: " + marker,
      "What was the marker? Reply with just the marker. Do not use tools.",
    ].entries()) {
      output = "";
      const result = await handle.client.prompt(prompt);
      console.info(
        agent,
        "turn",
        i + 1,
        result,
        "marker",
        output.includes(marker),
        "characters",
        output.length
      );
      if (!output.includes(marker)) throw new Error("Marker missing.");
    }
  } finally {
    clearTimeout(deadline);
    if (await handle.close()) rmSync(folder, { recursive: true, force: true });
    else {
      console.error("Cleanup not confirmed");
      process.exitCode = 1;
    }
  }
}
void smoke().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
