import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const NODE_MODULE = /["']node:[^"']+["']/;

function nonTestModules(): string[] {
  return readdirSync(DIR)
    .filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name))
    .sort();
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
});
