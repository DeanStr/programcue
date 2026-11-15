/*
 * Ratchet runtime import cycles between domain modules (the first directory
 * below app/modules). `import type`/`export type` are erased; `import { type
 * X }` still loads X's module under verbatimModuleSyntax; `import()` counts.
 * Tests and `*.test-support.ts` helpers are not production code. Every module
 * edge on a cycle must be allow-listed: a new one fails, and so does a listed
 * edge that is no longer on a cycle, so the list only shrinks.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

import { repositoryRoot } from "./e2e-runtime.mjs";

export const ALLOW_LIST_FILE = "scripts/module-cycle-allowlist.json";
const NON_PRODUCTION = /\.(?:test|spec|test-support|d)\.tsx?$/;

function productionSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    const production = /\.tsx?$/.test(path) && !NON_PRODUCTION.test(path);
    return production ? [path] : [];
  });
}

export function runtimeSpecifiers(source, fileName = "source.ts") {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

function targetModule(file, specifier, modulesDirectory) {
  if (specifier.startsWith("~/modules/")) return specifier.split("/")[2];
  if (!specifier.startsWith(".")) return null;
  const path = relative(modulesDirectory, resolve(dirname(file), specifier));
  return path.startsWith("..") ? null : path.split(sep)[0];
}

/** Map of module -> imported module -> one example import, for messages. */
export function moduleGraph(root = repositoryRoot) {
  const modulesDirectory = join(root, "app", "modules");
  const graph = new Map();
  for (const file of productionSources(modulesDirectory)) {
    const from = relative(modulesDirectory, file).split(sep)[0];
    const source = readFileSync(file, "utf8");
    for (const specifier of runtimeSpecifiers(source, file)) {
      const to = targetModule(file, specifier, modulesDirectory);
      if (!to || to === from) continue;
      if (!graph.has(from)) graph.set(from, new Map());
      if (!graph.get(from).has(to)) {
        graph.get(from).set(to, `${relative(root, file)} imports ${specifier}`);
      }
    }
  }
  return graph;
}

/** Edges whose two modules share a strongly connected component. */
export function cyclicEdges(graph) {
  const index = new Map();
  const low = new Map();
  const component = new Map();
  const stack = [];
  const visit = (node) => {
    index.set(node, index.size);
    low.set(node, index.get(node));
    stack.push(node);
    for (const target of graph.get(node)?.keys() ?? []) {
      if (!index.has(target)) visit(target);
      if (!component.has(target)) {
        low.set(node, Math.min(low.get(node), low.get(target)));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    let member;
    do {
      member = stack.pop();
      component.set(member, node);
    } while (member !== node);
  };
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  const edges = new Map();
  for (const [from, targets] of graph) {
    for (const [to, example] of targets) {
      if (component.get(from) === component.get(to)) {
        edges.set(`${from} -> ${to}`, example);
      }
    }
  }
  return edges;
}

export function compareWithAllowList(edges, allowed) {
  const listed = new Set(allowed);
  return {
    added: [...edges]
      .filter(([edge]) => !listed.has(edge))
      .map(([edge, example]) => `${edge} (${example})`),
    stale: allowed.filter((edge) => !edges.has(edge)),
  };
}

if (import.meta.main) {
  const { cyclicEdges: allowed } = JSON.parse(
    readFileSync(join(repositoryRoot, ALLOW_LIST_FILE), "utf8"),
  );
  const edges = cyclicEdges(moduleGraph());
  const { added, stale } = compareWithAllowList(edges, allowed);
  for (const edge of added) {
    console.error(
      `New module cycle edge: ${edge}. Move the shared symbol to its owner or pass the dependency in.`,
    );
  }
  for (const edge of stale) {
    console.error(
      `${edge} is no longer on a cycle. Remove it from ${ALLOW_LIST_FILE}.`,
    );
  }
  if (added.length > 0 || stale.length > 0) process.exit(1);
  console.log(
    `Module boundaries: ${edges.size} allow-listed cycle edge(s), no new cycles.`,
  );
}
