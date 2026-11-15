import { performance } from "node:perf_hooks";

import { repositoryRoot } from "./e2e-runtime.mjs";
import {
  formatDuration,
  npmCommand,
  runProcess,
  runSequence,
} from "./process-runner.mjs";

const mode = process.argv[2];
if (!["--core", "--full", "--quick"].includes(mode)) {
  throw new Error("Usage: node scripts/run-checks.mjs --core|--full|--quick");
}

const startedAt = performance.now();
const generatedTypes = await runProcess(npmCommand, ["run", "types:generate"], {
  cwd: repositoryRoot,
  label: "generated Worker and route types",
});
if (generatedTypes.code !== 0) process.exit(generatedTypes.code);

const coreRuns = await Promise.all([
  runProcess(npmCommand, ["run", "quality:ci"], {
    cwd: repositoryRoot,
    label: "Biome formatting and linting",
  }),
  runProcess(npmCommand, ["run", "typecheck:generated"], {
    cwd: repositoryRoot,
    label: "TypeScript",
  }),
  runProcess(npmCommand, ["test"], {
    cwd: repositoryRoot,
    label: "unit and Worker tests",
  }),
  runProcess(npmCommand, ["run", "build"], {
    cwd: repositoryRoot,
    label: "production build",
  }),
  runSequence(
    "configuration and repository contracts",
    [
      {
        command: npmCommand,
        args: ["run", "test:config"],
        label: "configuration tests",
      },
      {
        command: "node",
        args: ["scripts/check-css-hygiene.mjs"],
        label: "CSS hygiene",
      },
      {
        command: "node",
        args: ["scripts/check-design-system-adoption.mjs"],
        label: "design-system adoption",
      },
      {
        command: "node",
        args: ["scripts/check-module-boundaries.mjs"],
        label: "module boundaries",
      },
      {
        command: npmCommand,
        args: ["run", "test:scanner"],
        label: "scanner tests",
      },
      {
        command: "python3",
        args: ["scripts/validate-migration.py"],
        label: "migration validation",
      },
      {
        command: "node",
        args: ["scripts/validate-audit-contract.mjs"],
        label: "audit provenance contract",
      },
      {
        command: npmCommand,
        args: ["run", "recovery:drill"],
        label: "recovery drill",
      },
      {
        command: npmCommand,
        args: ["run", "openapi:check"],
        label: "OpenAPI validation",
      },
    ],
    { cwd: repositoryRoot },
  ),
]);

const coreFailures = coreRuns.filter((result) => result.code !== 0);
if (coreFailures.length > 0) {
  console.error(`\n${coreFailures.length} core validation lane(s) failed.`);
  process.exit(1);
}

console.log(
  `\nCore validation: ${formatDuration(performance.now() - startedAt)}`,
);
for (const result of coreRuns) {
  console.log(`- ${result.label}: ${formatDuration(result.duration)}`);
}

if (mode === "--full") {
  const dependencyAudit = await runProcess(
    npmCommand,
    ["run", "security:dependencies"],
    {
      cwd: repositoryRoot,
      label: "dependency vulnerability policy",
    },
  );
  if (dependencyAudit.code !== 0) process.exit(dependencyAudit.code);
}

if (mode !== "--core") {
  const quick = mode === "--quick";
  const e2eArguments = ["scripts/run-e2e.mjs"];
  if (quick) e2eArguments.push("--config=playwright.quick.config.ts");
  const e2eEnvironment = {
    ...process.env,
    PROGRAM_CUE_E2E_SKIP_BUILD: "1",
  };
  if (quick && !process.env.PROGRAM_CUE_E2E_SHARDS) {
    e2eEnvironment.PROGRAM_CUE_E2E_SHARDS = "2";
  }
  /* Each browser suite starts local Workerd and Chromium processes. Running
     them sequentially avoids cross-suite CPU and focus contention without
     reducing coverage. */
  const e2e = await runProcess("node", e2eArguments, {
    cwd: repositoryRoot,
    env: e2eEnvironment,
    label: quick ? "quick Chromium behavior gate" : "full browser gate",
  });
  if (e2e.code !== 0) process.exit(1);

  if (!quick) {
    const evaluationE2e = await runProcess(
      "node",
      ["scripts/run-evaluation-e2e.mjs"],
      {
        cwd: repositoryRoot,
        env: e2eEnvironment,
        label: "production-shaped evaluation browser gate",
      },
    );
    if (evaluationE2e.code !== 0) process.exit(1);
  }

  const siteE2e = await runProcess(npmCommand, ["run", "test:site:e2e"], {
    cwd: repositoryRoot,
    label: "public website browser gate",
  });
  if (siteE2e.code !== 0) process.exit(1);
}

console.log(`\nCheck total: ${formatDuration(performance.now() - startedAt)}`);
