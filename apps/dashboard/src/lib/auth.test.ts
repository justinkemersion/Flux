import assert from "node:assert/strict";
import test from "node:test";
import type { NextAuthConfig } from "next-auth";

const DEMO_ENV_KEYS = [
  "FLUX_DEMO_ENABLED",
  "FLUX_DEMO_USER_ID",
  "FLUX_DEMO_INTERNAL_KEY",
] as const;

/**
 * Auth.js stores caller overrides on `options` and merges them before the
 * sign-in page and `signIn(id)` run. The credentials default id is
 * "credentials"; `id: "flux-demo"` lives on `options` until that merge.
 */
function registeredProvider(provider: NextAuthConfig["providers"][number]): {
  id: string;
  name: string;
  type: string;
} {
  if (typeof provider === "function") {
    throw new Error("auth config returned a provider factory");
  }
  const options = provider.options ?? {};
  const id = options.id;
  const name = options.name;
  return {
    id: typeof id === "string" ? id : provider.id,
    name: typeof name === "string" ? name : provider.name,
    type: provider.type,
  };
}

function snapshotDemoEnv(): Record<(typeof DEMO_ENV_KEYS)[number], string | undefined> {
  return {
    FLUX_DEMO_ENABLED: process.env.FLUX_DEMO_ENABLED,
    FLUX_DEMO_USER_ID: process.env.FLUX_DEMO_USER_ID,
    FLUX_DEMO_INTERNAL_KEY: process.env.FLUX_DEMO_INTERNAL_KEY,
  };
}

function restoreDemoEnv(
  prev: Record<(typeof DEMO_ENV_KEYS)[number], string | undefined>,
): void {
  for (const key of DEMO_ENV_KEYS) {
    const value = prev[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearDemoEnv(): void {
  for (const key of DEMO_ENV_KEYS) delete process.env[key];
}

test("auth providers omit flux-demo unless the demo is enabled", async () => {
  const prev = snapshotDemoEnv();
  try {
    clearDemoEnv();
    const { coreAuthConfig } = await import("./auth.ts");

    const disabled = coreAuthConfig();
    assert.deepEqual(
      disabled.providers.map(registeredProvider),
      [{ id: "github", name: "GitHub", type: "oauth" }],
    );

    process.env.FLUX_DEMO_ENABLED = "1";
    assert.deepEqual(
      coreAuthConfig().providers.map(registeredProvider),
      [{ id: "github", name: "GitHub", type: "oauth" }],
    );

    process.env.FLUX_DEMO_USER_ID = "demo-user";
    process.env.FLUX_DEMO_INTERNAL_KEY = "demo-internal-key";
    const enabled = coreAuthConfig();
    assert.deepEqual(enabled.providers.map(registeredProvider), [
      { id: "github", name: "GitHub", type: "oauth" },
      { id: "flux-demo", name: "Flux Demo", type: "credentials" },
    ]);

    const githubWhenDisabled = disabled.providers[0];
    const githubWhenEnabled = enabled.providers[0];
    assert.ok(githubWhenDisabled && typeof githubWhenDisabled !== "function");
    assert.ok(githubWhenEnabled && typeof githubWhenEnabled !== "function");
    assert.equal(githubWhenEnabled.id, "github");
    assert.deepEqual(githubWhenEnabled.options, githubWhenDisabled.options);
    assert.deepEqual(
      "authorization" in githubWhenEnabled
        ? githubWhenEnabled.authorization
        : undefined,
      "authorization" in githubWhenDisabled
        ? githubWhenDisabled.authorization
        : undefined,
    );
    assert.deepEqual(
      "token" in githubWhenEnabled ? githubWhenEnabled.token : undefined,
      "token" in githubWhenDisabled ? githubWhenDisabled.token : undefined,
    );
    assert.equal(
      "issuer" in githubWhenEnabled ? githubWhenEnabled.issuer : undefined,
      "issuer" in githubWhenDisabled ? githubWhenDisabled.issuer : undefined,
    );

    const demo = enabled.providers[1];
    assert.ok(demo && typeof demo !== "function");
    const authorize = demo.options?.authorize;
    assert.equal(typeof authorize, "function");
    clearDemoEnv();
    const user = await (
      authorize as (credentials: Record<string, string>) => Promise<unknown>
    )({ key: "demo-internal-key" });
    assert.equal(user, null);
  } finally {
    restoreDemoEnv(prev);
  }
});
