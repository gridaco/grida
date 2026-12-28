// GRIDA-SEC-004 — Verify the native Claude installation before starting a session.
import { execFile } from "node:child_process";
import { ClientError } from "./acp-client";

const requirement =
  'anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"';

export namespace ClaudeSession {
  export function verify(cli: string, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      execFile(
        "/usr/bin/codesign",
        ["--verify", "--strict", "-R=" + requirement, cli],
        { env: {}, timeout: 120_000, signal },
        (error) => {
          if (!error) return resolve();
          reject(
            new ClientError(
              error.killed
                ? "Claude signature verification timed out. Try again."
                : "Couldn’t verify the official Claude CLI. Check your installation."
            )
          );
        }
      );
    });
  }
}
