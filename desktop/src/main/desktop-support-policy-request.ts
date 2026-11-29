import { net } from "electron";

const POLICY_MAX_BYTES = 4_096;

/** Reads public policy through Chromium's network stack without account cookies. */
export function requestDesktopSupportPolicy(
  url: string,
  signal: AbortSignal
): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = net.request({
      url,
      credentials: "omit",
      cache: "no-store",
      redirect: "manual",
      headers: { Accept: "application/json" },
    });
    const cleanup = () => signal.removeEventListener("abort", abort);
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const abort = () => {
      fail(signal.reason);
      request.abort();
    };
    const finish = (response: Response) => {
      cleanup();
      resolve(response);
    };
    signal.addEventListener("abort", abort, { once: true });
    request.once("error", fail);
    request.once("redirect", (status) => {
      finish(new Response(null, { status }));
      request.abort();
    });
    request.once("response", (incoming) => {
      const status = incoming.statusCode;
      const type = incoming.headers["content-type"];
      if (
        status !== 200 ||
        typeof type !== "string" ||
        !type.startsWith("application/json")
      ) {
        finish(new Response(null, { status }));
        request.abort();
        return;
      }
      const bytes = new Uint8Array(POLICY_MAX_BYTES);
      let length = 0;
      incoming.once("error", fail);
      incoming.on("data", (chunk) => {
        if (length + chunk.length > bytes.length) {
          fail(new Error("Desktop support policy response is too large"));
          request.abort();
          return;
        }
        bytes.set(chunk, length);
        length += chunk.length;
      });
      incoming.once("end", () =>
        finish(
          new Response(bytes.subarray(0, length), {
            status,
            headers: { "Content-Type": type },
          })
        )
      );
    });
    request.end();
  });
}
