// What the app actually renders, for tests that hold every mounted component to
// a rule: main.tsx and everything it imports, directly or not.
const sources = import.meta.glob<string>("/src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

function resolveImport(from: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("@/")) base = `/src/${specifier.slice(2)}`;
  else if (specifier.startsWith(".")) base = new URL(specifier, `file://${from}`).pathname;
  else return undefined;
  return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((ending) => base + ending)
    .find((path) => path in sources);
}

/** What a file imports or re-exports; `names` is null when it takes everything. */
function importsOf(source: string) {
  // `… from "x"`, `import "x"` and lazy `import("x")`.
  const pattern =
    /\b(?:import|export)\s+(?:type\s+)?(?:(\{[^}]*\})|[\w*][\w*,\s{}]*?)\s*from\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g;
  return [...source.matchAll(pattern)].map(([, braces, from, bare]) => ({
    specifier: from ?? bare,
    names: braces
      ? braces
          .slice(1, -1)
          .split(",")
          .map((name) => name.trim().split(/\s+as\s+/)[0])
          .filter(Boolean)
      : null,
  }));
}

/** An index file that only re-exports. */
const isBarrel = (source: string) =>
  source
    .replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "")
    .replace(/export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\s*["'][^"']+["'];?/g, "")
    .trim() === "";

/** Path ("/src/…") to source text, for every mounted file. */
export function mountedSources(): Record<string, string> {
  const mounted: Record<string, string> = {};

  function visit(path: string) {
    if (path in mounted) return;
    mounted[path] = sources[path];
    for (const { specifier, names } of importsOf(sources[path])) follow(path, specifier, names);
  }

  function follow(from: string, specifier: string, names: string[] | null) {
    const path = resolveImport(from, specifier);
    if (!path) return;
    // Through a barrel, only what was asked for counts as used.
    if (names && isBarrel(sources[path])) {
      for (const reExport of importsOf(sources[path])) {
        if (reExport.names?.some((name) => names.includes(name)) ?? true) {
          follow(path, reExport.specifier, reExport.names);
        }
      }
    } else {
      visit(path);
    }
  }

  visit("/src/main.tsx");
  return mounted;
}
