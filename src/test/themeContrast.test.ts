// Text has to stay readable on whatever is behind it (WCAG AA, 4.5:1). Colour
// values come from the stylesheet and Tailwind's palette, and the pairs from the
// components the app renders, so a later colour change cannot slip through.
import { compile } from "tailwindcss";
import tailwindCss from "tailwindcss/index.css?raw";
import { describe, expect, it } from "vitest";
import stylesheet from "@/styles/globals.css?raw";
import { mountedSources } from "./mountedSources";

type Theme = "light" | "dark";
type Rgb = number[];

const AA = 4.5;
const PAGE = "bg-background";

const declarations = (css: string) =>
  Object.fromEntries(
    [...css.matchAll(/--([\w-]+):\s*([^;{}]+);/g)].map(([, name, value]) => [name, value.trim()])
  );
const block = (selector: string) =>
  declarations(stylesheet.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? "");

const light = block(":root");
const variables: Record<Theme, Record<string, string>> = {
  light,
  dark: { ...light, ...block("\\.dark") },
};
/** The colours utilities resolve to: Tailwind's palette, then the app's names. */
const tokens = {
  ...declarations(tailwindCss),
  ...declarations(stylesheet.match(/@theme inline\s*\{([^}]*)\}/)?.[1] ?? ""),
};

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

function fromHsl(value: string): Rgb {
  const [h, s, l] = value.split(/\s+/).map(parseFloat);
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  return [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12;
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  });
}

function fromOklch(value: string): Rgb {
  const [lightness, chroma, hue] = value.slice("oklch(".length).split(/\s+/).map(parseFloat);
  const L = lightness / 100;
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => clamp(gamma(clamp(v))));
}

/** A utility such as "dark:bg-red-950/20" as a colour and an opacity. */
function paint(theme: Theme, utility: string) {
  const [, kind, name, opacity] = utility.match(/(text|bg)-([\w-]+)(?:\/(\d+))?$/) ?? [];
  // Tailwind looks up the text or background key first, then the colour key.
  const key = kind === "text" ? "text-color" : "background-color";
  const value = tokens[`${key}-${name}`] ?? tokens[`color-${name}`] ?? "";
  const variable = value.match(/^hsl\(var\(--([\w-]+)\)\)$/)?.[1];
  let rgb: Rgb;
  if (variable) rgb = fromHsl(variables[theme][variable]);
  else if (value.startsWith("oklch(")) rgb = fromOklch(value);
  else if (value === "#fff") rgb = [1, 1, 1];
  else if (value === "#000") rgb = [0, 0, 0];
  else throw new Error(`no colour for "${utility}"`);
  return { rgb, alpha: opacity ? Number(opacity) / 100 : 1 };
}

const over = (under: Rgb, { rgb, alpha }: ReturnType<typeof paint>): Rgb =>
  rgb.map((channel, i) => channel * alpha + under[i] * (1 - alpha));

function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((v) => linear(clamp(v)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast of `text` on `backgrounds`, listed from the opaque one upwards. */
function contrast(theme: Theme, text: string, backgrounds: string[]) {
  const background = backgrounds.reduce((under, bg) => over(under, paint(theme, bg)), [0, 0, 0]);
  const [high, low] = [over(background, paint(theme, text)), background]
    .map(luminance)
    .sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

describe("destructive and error text", () => {
  const surfaces = [
    [PAGE],
    [PAGE, "bg-muted"],
    [PAGE, "bg-accent"], // a selected row
    [PAGE, "bg-destructive/10"], // an error box
    [PAGE, "bg-accent", "bg-destructive/10"], // a hovered delete button in that row
  ];
  const cases = (["light", "dark"] as const).flatMap((theme) =>
    surfaces.map((layers) => ({ theme, layers, on: layers.join(" + ") }))
  );

  it.each(cases)("reads on $on in the $theme theme", ({ theme, layers }) => {
    expect(contrast(theme, "text-destructive", layers)).toBeGreaterThanOrEqual(AA);
  });

  // The ratios these buttons had before the text colour was split off.
  it("leaves text on destructive buttons as readable as it was", () => {
    const onButton = (theme: Theme) =>
      contrast(theme, "text-destructive-foreground", ["bg-destructive"]);
    expect(onButton("light")).toBeGreaterThanOrEqual(3.58);
    expect(onButton("dark")).toBeGreaterThanOrEqual(9.55);
  });
});

describe("muted text and links in the dark theme", () => {
  it.each([
    ["text-muted-foreground", [PAGE]],
    ["text-muted-foreground", [PAGE, "bg-muted"]],
    ["text-muted-foreground", [PAGE, "bg-accent"]],
    ["text-muted-foreground", ["bg-sidebar-bg"]],
    ["text-primary", [PAGE]],
    ["text-primary/70", [PAGE, "bg-muted"]],
  ])("%s reads on %j", (text, layers) => {
    expect(contrast("dark", text, layers)).toBeGreaterThanOrEqual(AA);
  });
});

/** Colour pairs as the components set them: one class list, one element. */
function pairsInUse() {
  const text = /^text-(white|black|[a-z]+-\d{2,3}|[a-z-]*foreground|primary|destructive)(\/\d+)?$/;
  const background = /^bg-(white|black|[a-z-]+?(-\d{2,3})?)(\/\d+)?$/;
  const pairs = new Map<string, { where: string; text: string; layers: string[] }>();

  for (const [path, source] of Object.entries(mountedSources())) {
    if (!path.endsWith(".tsx")) continue;
    for (const [, list] of source.matchAll(/["'`]([^"'`\n]*)["'`]/g)) {
      const classes = list.split(/\s+/);
      const hovers = classes.some((c) => /^(dark:)?hover:bg-/.test(c));
      for (const state of hovers ? ["", "hover:"] : [""]) {
        // The class that wins in the dark theme, at rest or hovered.
        const winner = (pattern: RegExp) =>
          [`dark:${state}`, state, "dark:", ""]
            .map((prefix) =>
              classes.find((c) => c.startsWith(prefix) && pattern.test(c.slice(prefix.length)))
            )
            .find(Boolean);
        const fg = winner(text);
        const bg = winner(background);
        // Without its own background, palette text sits on the page. (Theme
        // tokens on their surfaces are covered above.)
        if (!fg || (!bg && !/-\d{2,3}/.test(fg))) continue;
        const where = path.replace("/src/", "");
        const layers = bg ? [PAGE, bg] : [PAGE];
        pairs.set(`${where} ${fg} ${bg}`, { where, text: fg, layers });
      }
    }
  }
  return [...pairs.values()].map((pair) => ({ ...pair, on: pair.layers.at(-1) }));
}

describe("colours set by components, in the dark theme", () => {
  const pairs = pairsInUse();

  it("looks at the mounted components only", () => {
    const files = Object.keys(mountedSources());
    expect(files).toContain("/src/components/transcription/ModelManager.tsx");
    expect(files).toContain("/src/components/batch/StatusBadge.tsx");
    expect(files).toContain("/src/components/recording/FloatingRecorder.tsx");
    expect(files).not.toContain("/src/components/recording/CloudTranscription.tsx");
    // Behind the same barrel as mounted editors, but nothing asks for it.
    expect(files).not.toContain("/src/components/editor/SegmentEditor.tsx");
    expect(pairs.length).toBeGreaterThan(30);
  });

  it.each(pairs)("$where: $text reads on $on", ({ text, layers }) => {
    expect(contrast("dark", text, layers)).toBeGreaterThanOrEqual(AA);
  });
});

describe("the stylesheet Tailwind builds", () => {
  async function build(classes: string[]) {
    const compiler = await compile(stylesheet, {
      base: "/",
      loadStylesheet: async () => ({ path: "tailwindcss", base: "/", content: tailwindCss }),
    });
    return compiler.build(classes);
  }

  it("ties dark: styles to the app theme, not to the system's", async () => {
    const css = await build(["dark:text-red-400"]);

    expect(css).toContain(":where(.dark, .dark *)");
    expect(css).not.toContain("prefers-color-scheme");
  });

  it("colours destructive text apart from destructive backgrounds", async () => {
    const css = await build(["text-destructive", "bg-destructive"]);

    expect(css).toMatch(/\.text-destructive \{\s*color: hsl\(var\(--destructive-text\)\)/);
    expect(css).toMatch(/\.bg-destructive \{\s*background-color: hsl\(var\(--destructive\)\)/);
  });
});
