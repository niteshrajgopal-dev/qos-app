import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.join(process.cwd(), "src");
const NODE_MODULE = /["']node:[^"']+["']/;

const SERVER_PACKAGE = /^(pg|postgres|pg-native|drizzle-orm)(\/|$)/;
const SERVER_PATH = /(\/src\/db\/|\/lib\/payments-settings\/contract\.ts$|\/lib\/checkout\/checkout-payment-outcome\.ts$|\/lib\/checkout\/storefront-registration\.ts$|\/lib\/checkout\/payment-config\.ts$|\/lib\/payments-service\/)/;

const SKIP_PACKAGES = new Set(["react", "react-dom", "next", "zod"]);

function nonTestModules(): string[] {
  return readdirSync(DIR)
    .filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name))
    .sort();
}

function isTypeOnlyImport(keywordType: string | undefined, clause: string): boolean {
  if (keywordType) {
    return true;
  }
  const trimmed = clause.trim();
  if (trimmed.startsWith("type ") && !trimmed.startsWith("{")) {
    return true;
  }
  if (!trimmed.startsWith("{")) {
    return false;
  }
  const inner = trimmed.slice(1, trimmed.lastIndexOf("}"));
  return inner
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => part.startsWith("type "));
}

/** Value import specifiers (type-only imports are erased and ignored). */
export function valueImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const named = /(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(named)) {
    if (isTypeOnlyImport(match[1], match[2] ?? "")) {
      continue;
    }
    specs.push(match[3]!);
  }
  const sideEffect = /(?:^|\n)\s*(?:import|export)\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(sideEffect)) {
    specs.push(match[1]!);
  }
  const star = /export\s+\*\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(star)) {
    specs.push(match[1]!);
  }
  const dynamic = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(dynamic)) {
    specs.push(match[1]!);
  }
  return specs;
}

function resolveSpecifier(fromFile: string, spec: string): string | { kind: "package"; name: string } | { kind: "node"; name: string } {
  if (spec.startsWith("node:")) {
    return { kind: "node", name: spec };
  }
  if (SERVER_PACKAGE.test(spec)) {
    return { kind: "package", name: spec };
  }
  if (spec.startsWith("@/")) {
    return path.join(SRC_ROOT, spec.slice(2));
  }
  if (spec.startsWith(".")) {
    return path.resolve(path.dirname(fromFile), spec);
  }
  const pkg = spec.split("/")[0]!;
  if (SKIP_PACKAGES.has(pkg) || spec.startsWith("next/")) {
    return { kind: "package", name: spec };
  }
  return { kind: "package", name: spec };
}

function candidateFiles(resolved: string): string[] {
  if (resolved.endsWith(".json")) {
    return [resolved];
  }
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(resolved)) {
    return [resolved];
  }
  return [
    `${resolved}.ts`,
    `${resolved}.tsx`,
    `${resolved}.js`,
    path.join(resolved, "index.ts"),
    path.join(resolved, "index.tsx"),
  ];
}

export function findServerImportLeaks(entryFiles: string[]): string[] {
  const queue = [...entryFiles];
  const seen = new Set<string>();
  const leaks: string[] = [];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const source = readFileSync(file, "utf8");
    if (NODE_MODULE.test(source) && !file.endsWith(".test.ts")) {
      leaks.push(`${path.relative(process.cwd(), file)}: node: builtin`);
    }
    for (const spec of valueImportSpecifiers(source)) {
      const resolved = resolveSpecifier(file, spec);
      if (typeof resolved !== "string") {
        if (resolved.kind === "node" || SERVER_PACKAGE.test(resolved.name)) {
          leaks.push(`${path.relative(process.cwd(), file)} -> ${resolved.name}`);
        }
        continue;
      }
      if (resolved.endsWith(".json")) {
        continue;
      }
      const existing = candidateFiles(resolved).find((candidate) => {
        try {
          readFileSync(candidate);
          return true;
        } catch {
          return false;
        }
      });
      if (!existing) {
        continue;
      }
      if (SERVER_PATH.test(existing.replaceAll("\\", "/"))) {
        leaks.push(`${path.relative(process.cwd(), file)} -> ${path.relative(process.cwd(), existing)}`);
        continue;
      }
      if (existing.includes(`${path.sep}src${path.sep}`)) {
        queue.push(existing);
      }
    }
  }
  return leaks;
}

describe("payment-readiness bundle safety", () => {
  it("does not import node:fs, node:path or any node: module from the barrel or non-test modules", () => {
    const files = nonTestModules();
    expect(files).toContain("index.ts");
    expect(files).toContain("PaymentReadinessExample.tsx");
    expect(files).toContain("fixtures.ts");
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const name of files) {
      const source = readFileSync(path.join(DIR, name), "utf8");
      if (NODE_MODULE.test(source)) {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("treats a payments-settings/contract value import as a server leak (old copy.ts pattern)", () => {
    const oldCopy = `import { defaultCheckoutCopy } from "@/lib/payments-settings/contract";\n`;
    const typeOnly = `import type { TenantPaymentSettingsDocument } from "@/lib/payments-settings/contract";\n`;
    expect(valueImportSpecifiers(oldCopy)).toEqual(["@/lib/payments-settings/contract"]);
    expect(valueImportSpecifiers(typeOnly)).toEqual([]);
  });

  it("does not transitively import pg, postgres, node: builtins or the payment settings contract from the barrel, panel or example", () => {
    const entries = ["index.ts", "PaymentReadinessPanel.tsx", "PaymentReadinessExample.tsx"].map((name) =>
      path.join(DIR, name),
    );
    expect(findServerImportLeaks(entries)).toEqual([]);
  });
});
