import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import ts from "typescript";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

import { repositoryRoot, resolveE2eRuntime } from "./e2e-runtime.mjs";

const { inspectorPort, port, statePath } = resolveE2eRuntime();
const origin = `http://localhost:${port}`;
const build = join(repositoryRoot, "build/server");
const profileName = "wrangler.demo.jsonc";
const parsed = ts.parseConfigFileTextToJson(
  profileName,
  await readFile(join(repositoryRoot, profileName), "utf8"),
);
if (parsed.error)
  throw new Error("Invalid browser test Worker configuration", {
    cause: parsed.error,
  });
const profile = parsed.config;
const privateDirectory = await mkdtemp(join(tmpdir(), "program-cue-e2e-"));
let runtime;
let finish;
const stopped = new Promise((resolve) => {
  finish = resolve;
});
process.once("SIGINT", finish);
process.once("SIGTERM", finish);
try {
  // Read only the checked-in demo profile. Keeping it outside the checkout
  // prevents Wrangler from automatically loading a contributor's .dev.vars.
  const config = {
    ...profile,
    main: join(build, "index.js"),
    assets: {
      ...profile.assets,
      directory: join(repositoryRoot, "build/client"),
    },
    vars: {
      ...profile.vars,
      BETTER_AUTH_URL: origin,
      CORS_ALLOWED_ORIGINS: `${origin},http://127.0.0.1:${port}`,
      PROGRAM_CUE_E2E_FIXTURES: "true",
      BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
      ANONYMOUS_ITINERARY_SECRET: randomBytes(48).toString("base64url"),
      ANTHROPIC_API_KEY: `e2e-${randomBytes(24).toString("base64url")}`,
      RESOURCE_EMBED_PROVIDERS: "youtube,vimeo,google_maps",
      GOOGLE_MAPS_EMBED_API_KEY: `e2e-${randomBytes(24).toString("base64url")}`,
    },
  };
  const configPath = join(privateDirectory, "wrangler.json");
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const { workerOptions, externalWorkers } =
    unstable_getMiniflareWorkerOptions(configPath);
  const assets = join(build, "assets");
  const modules = [{ type: "ESModule", path: config.main }];
  for (const name of await readdir(assets)) {
    if (!/\.(js|wasm|css)$/u.test(name)) continue;
    const type = name.endsWith(".wasm")
      ? "CompiledWasm"
      : name.endsWith(".css")
        ? "Text"
        : "ESModule";
    modules.push({ type, path: join(assets, name) });
  }
  // Serve the production bundle through Workerd directly. The interactive dev
  // proxy exits on a disconnected browser request and takes its whole shard down.
  runtime = new Miniflare({
    host: "127.0.0.1",
    port,
    inspectorPort,
    resourcePersistencePath: join(statePath, "v3"),
    workers: [
      { ...workerOptions, name: config.name, bindings: config.vars, modules },
      ...externalWorkers,
    ],
  });
  await runtime.ready;
  await stopped;
} finally {
  try {
    await runtime?.dispose();
  } finally {
    await rm(privateDirectory, { recursive: true, force: true });
  }
}
