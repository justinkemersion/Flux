import test from "node:test";
import assert from "node:assert/strict";
import {
  engineModeAriaLabel,
  engineModeShortLabel,
  engineModeTooltip,
  resolveEngineMode,
} from "./engine-mode-display.ts";

test("resolveEngineMode defaults missing to v1_dedicated", () => {
  assert.equal(resolveEngineMode(undefined), "v1_dedicated");
  assert.equal(resolveEngineMode(null), "v1_dedicated");
});

test("engineModeShortLabel uses Shared and Dedicated", () => {
  assert.equal(engineModeShortLabel("v2_shared"), "Shared");
  assert.equal(engineModeShortLabel("v1_dedicated"), "Dedicated");
  assert.equal(engineModeShortLabel(undefined), "Dedicated");
});

test("engineModeTooltip uses plain language", () => {
  assert.equal(engineModeTooltip("v2_shared"), "Shared Postgres for this project.");
  assert.equal(
    engineModeTooltip("v1_dedicated"),
    "Dedicated Postgres and API for this project.",
  );
});

test("engineModeAriaLabel prefixes Deployment", () => {
  assert.equal(engineModeAriaLabel("v2_shared"), "Deployment: Shared");
});
