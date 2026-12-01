/**
 * Serve the real `/install` and `/api/install/cli` route handlers on 127.0.0.1.
 * Prints `PORT=<n>` when listening. Used by scripts/cli-install-smoke.sh.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { GET as getCli } from "../apps/dashboard/app/api/install/cli/route.ts";
import { GET as getInstall } from "../apps/dashboard/app/install/route.ts";

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const handler =
    url.pathname === "/install"
      ? getInstall
      : url.pathname === "/api/install/cli"
        ? getCli
        : null;
  if (!handler) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  try {
    const response = await handler();
    const headers: Record<string, string | number | readonly string[]> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    res.writeHead(response.status, headers);
    if (!response.body) {
      res.end();
      return;
    }
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>).pipe(res);
  } catch (err) {
    const message = err instanceof Error ? err.message : "install server error";
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end(`${message}\n`);
  }
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = addr != null && typeof addr !== "string" ? addr.port : 0;
  process.stdout.write(`PORT=${port}\n`);
});
