/**
 * User-visible deployment labels for `projects.mode`.
 * Prefer "Shared" / "Dedicated" over bare "v1" / "v2" so the UI does not read like a version ladder.
 */

export type FluxEngineMode = "v1_dedicated" | "v2_shared";

export function resolveEngineMode(
  mode: FluxEngineMode | undefined | null,
): FluxEngineMode {
  return mode ?? "v1_dedicated";
}

export function engineModeShortLabel(
  mode: FluxEngineMode | undefined | null,
): string {
  return resolveEngineMode(mode) === "v2_shared" ? "Shared" : "Dedicated";
}

/** Tooltip / title text; plain language, no internal engine names. */
export function engineModeTooltip(
  mode: FluxEngineMode | undefined | null,
): string {
  return resolveEngineMode(mode) === "v2_shared"
    ? "Shared Postgres for this project."
    : "Dedicated Postgres and API for this project.";
}

export function engineModeAriaLabel(
  mode: FluxEngineMode | undefined | null,
): string {
  return `Deployment: ${engineModeShortLabel(mode)}`;
}
