import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const SRC = join(ROOT, "src");
const CORE = join(SRC, "core");
const MODULES = join(SRC, "modules");
const HOST = join(SRC, "host");

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Relative import targets of a file, resolved to absolute paths. */
function imports(file: string): string[] {
  const src = readFileSync(file, "utf8");
  const out: string[] = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"]*?from\s+["'](\.[^"']+)["']/g)) out.push(resolve(dirname(file), m[1]!));
  for (const m of src.matchAll(/import\(\s*["'](\.[^"']+)["']\s*\)/g)) out.push(resolve(dirname(file), m[1]!));
  return out;
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
/** "kitchen" for src/modules/kitchen/..., null for src/modules/index.ts or outside. */
const moduleOf = (p: string) => {
  if (!inside(p, MODULES)) return null;
  const [first, ...rest] = relative(MODULES, p).split(sep);
  return rest.length ? first! : null;
};

describe("module boundaries", () => {
  it("core never imports a module", () => {
    const bad = files(CORE).flatMap((f) => imports(f).filter((t) => inside(t, MODULES)).map((t) => `${relative(ROOT, f)} → ${relative(ROOT, t)}`));
    expect(bad).toEqual([]);
  });

  it("modules never import each other", () => {
    const bad = files(MODULES).flatMap((f) => {
      const own = moduleOf(f);
      if (!own) return [];
      return imports(f)
        .filter((t) => {
          const other = moduleOf(t);
          return (other !== null && other !== own) || (inside(t, MODULES) && other === null);
        })
        .map((t) => `${relative(ROOT, f)} → ${relative(ROOT, t)}`);
    });
    expect(bad).toEqual([]);
  });

  it("core and modules never import the host", () => {
    const bad = [...files(CORE), ...files(MODULES)].flatMap((f) => imports(f).filter((t) => inside(t, HOST)).map((t) => `${relative(ROOT, f)} → ${relative(ROOT, t)}`));
    expect(bad).toEqual([]);
  });

  it("all shared code lives in src/core and src/modules", () => {
    // Only the entry point, the multi-business host and the Mac backup tool sit outside.
    const allowed = new Set(["index.ts", "backup", "host"]);
    const extra = readdirSync(SRC).filter((f) => !allowed.has(f) && f !== "core" && f !== "modules");
    expect(extra).toEqual([]);
  });
});
