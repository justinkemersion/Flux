import { statSync } from "node:fs";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
  FLUX_CLI_SHA256_HEADER,
  resolveCliBundlePath,
  sha256File,
} from "../../../../src/lib/cli-install-artifact";

export const runtime = "nodejs";

const BUILD_HINT =
  "Build the CLI first: pnpm --filter @flux/cli run build (produces packages/cli/dist/index.cjs).";

/**
 * GET /api/install/cli — stream the self-contained CommonJS `flux` CLI (Node 20+).
 *
 * `X-Flux-Cli-Sha256` is the hex SHA-256 of this body. The installer refuses
 * the file when the header is missing or does not match.
 */
export async function GET() {
  const filePath = resolveCliBundlePath();
  if (!filePath) {
    return NextResponse.json(
      { error: "CLI bundle not found at packages/cli/dist/index.cjs.", hint: BUILD_HINT },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  let digest: string;
  let size: number;
  try {
    digest = await sha256File(filePath);
    size = statSync(filePath).size;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not read the CLI bundle.";
    return NextResponse.json(
      { error: message, hint: BUILD_HINT },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const nodeStream = createReadStream(filePath);
  const web = Readable.toWeb(nodeStream);
  return new NextResponse(web as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Content-Disposition": "attachment; filename=\"flux\"",
      "Content-Length": String(size),
      "Cache-Control": "no-store",
      [FLUX_CLI_SHA256_HEADER]: digest,
    },
  });
}
