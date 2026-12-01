import { NextResponse } from "next/server";
import { buildFluxInstallScript } from "../../src/lib/cli-install-artifact";

export const runtime = "nodejs";

/**
 * GET /install — bash installer for the self-contained `flux` CLI.
 * The script downloads GET /api/install/cli and checks its checksum.
 */
export function GET() {
  return new NextResponse(buildFluxInstallScript(), {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
    },
  });
}
