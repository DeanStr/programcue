import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig, searchForWorkspaceRoot } from "vite";

// Scalar emits an inline style for every example length. Keep the digit
// count as data so the stylesheet can size the gutter under the page CSP.
// Apply the same transform when Vite prebundles dependencies in development.
const scalarLineNumbers = {
  name: "program-cue-scalar-line-numbers",
  transform(code: string, id: string) {
    if (!id.endsWith("/@scalar/highlight/dist/compat/syntax-highlight.js"))
      return;
    const attribute = ` style="--line-count: \${count}; --line-digits: \${count.toString().length};"`;
    if (!code.includes(attribute))
      throw new Error(
        "Scalar line-number markup changed. Check its CSP integration.",
      );
    return code.replace(
      attribute,
      ` data-line-digits="\${count.toString().length}"`,
    );
  },
};

function resolvedDependencyRoot() {
  // Git worktrees often symlink node_modules at the main checkout. Vite will
  // not serve that resolved path unless it is allow-listed.
  const declared = fileURLToPath(new URL("./node_modules", import.meta.url));
  if (!existsSync(declared)) return null;
  const resolved = realpathSync(declared);
  return resolved === declared ? null : resolved;
}

export default defineConfig(({ command, mode, isPreview }) => {
  const localServe = command === "serve" && !isPreview;
  const e2eStatePath =
    process.env.PROGRAM_CUE_E2E_STATE?.trim() || ".wrangler/e2e-state";
  const configPath =
    localServe && mode === "development"
      ? "./wrangler.development.jsonc"
      : localServe && ["demo", "e2e"].includes(mode)
        ? "./wrangler.demo.jsonc"
        : "./wrangler.jsonc";
  const dependencyRoot = resolvedDependencyRoot();
  return {
    optimizeDeps: { rolldownOptions: { plugins: [scalarLineNumbers] } },
    plugins: [
      scalarLineNumbers,
      cloudflare({
        configPath,
        persistState: {
          path: mode === "e2e" ? e2eStatePath : ".wrangler/state",
        },
        viteEnvironment: { name: "ssr" },
      }),
      reactRouter(),
    ],
    resolve: {
      alias: { "~": fileURLToPath(new URL("./app", import.meta.url)) },
      tsconfigPaths: true,
    },
    server: {
      fs: {
        allow: [
          searchForWorkspaceRoot(process.cwd()),
          ...(dependencyRoot ? [dependencyRoot] : []),
        ],
      },
    },
  };
});
