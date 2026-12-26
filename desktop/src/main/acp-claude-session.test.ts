// GRIDA-SEC-004 — Check the Claude executable identity.
import { expect, it } from "vitest";
import { ClaudeSession } from "./acp-claude-session";
import { ClientError } from "./acp-client";

it.runIf(process.platform === "darwin")(
  "rejects a signed system executable that is not Claude",
  async () => {
    await expect(ClaudeSession.verify("/usr/bin/true")).rejects.toThrow(
      ClientError
    );
  }
);
