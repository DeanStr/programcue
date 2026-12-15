import { fileURLToPath } from "node:url";
import { npmCommand, runSequence } from "./process-runner.mjs";

export function releaseSteps(environment) {
  const credentials = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
  const missing = credentials.filter((key) => !environment[key]?.trim());
  if (missing.length) {
    throw new Error(`Production release requires ${missing.join(" and ")}.`);
  }

  // Local builds and tests run third-party code and need no deployment authority.
  const local = { ...environment };
  for (const key of credentials) delete local[key];
  const npm = (script, env = local) => ({
    command: npmCommand,
    args: ["run", script],
    env,
  });
  return [
    {
      command: process.execPath,
      args: ["scripts/migration-manifest.mjs", "--release"],
      env: local,
    },
    npm("check"),
    npm("deploy:check"),
    npm("deploy:state"),
    npm("deploy:secrets", environment),
    npm("deploy:ledger", environment),
    npm("deploy:release", environment),
    npm("deploy:smoke"),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await runSequence(
      "production release",
      releaseSteps(process.env),
    );
    process.exitCode = result.code;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
