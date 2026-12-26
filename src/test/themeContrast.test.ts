// Text has to stay readable on whatever is behind it (WCAG AA, 4.5:1), in both
// themes. Colour values come from the stylesheet and Tailwind's palette, and the
// pairs from the components the app renders, so a later colour change cannot
// slip through. Every colour a component gives to text or to an icon is held to
// the same 4.5:1; nothing here is large enough to be allowed less.
import { compile } from "tailwindcss";
import toastCss from "sonner/dist/styles.css?raw";
import tailwindCss from "tailwindcss/index.css?raw";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import stylesheet from "@/styles/globals.css?raw";
import { mountedSources } from "./mountedSources";

type Theme = "light" | "dark";
type Rgb = number[];
/** Background utilities, listed from the opaque one upwards. */
type Surface = string[];

const THEMES: Theme[] = ["light", "dark"];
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

function ratio(one: Rgb, other: Rgb) {
  const [high, low] = [one, other].map(luminance).sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

/** Contrast of `text` on `backgrounds`, listed from the opaque one upwards. */
function contrast(theme: Theme, text: string, backgrounds: Surface) {
  const background = backgrounds.reduce((under, bg) => over(under, paint(theme, bg)), [0, 0, 0]);
  return ratio(over(background, paint(theme, text)), background);
}

describe("destructive and error text", () => {
  const surfaces = [
    [PAGE],
    [PAGE, "bg-muted"],
    [PAGE, "bg-accent"], // a selected row
    [PAGE, "bg-destructive/10"], // an error box
    [PAGE, "bg-accent", "bg-destructive/10"], // a hovered delete button in that row
  ];
  const cases = THEMES.flatMap((theme) =>
    surfaces.map((layers) => ({ theme, layers, on: layers.join(" + ") }))
  );

  it.each(cases)("reads on $on in the $theme theme", ({ theme, layers }) => {
    expect(contrast(theme, "text-destructive", layers)).toBeGreaterThanOrEqual(AA);
  });

  // The dark theme had 9.55 before the text colour was split off, and keeps it.
  it.each([
    ["light", AA],
    ["dark", 9.55],
  ] as const)("keeps text on destructive buttons readable in the %s theme", (theme, least) => {
    expect(
      contrast(theme, "text-destructive-foreground", ["bg-destructive"])
    ).toBeGreaterThanOrEqual(least);
  });
});

describe.each(THEMES)("secondary text and links in the %s theme", (theme) => {
  it.each([
    ["text-muted-foreground", [PAGE]],
    ["text-muted-foreground", [PAGE, "bg-muted"]],
    ["text-muted-foreground", [PAGE, "bg-accent"]],
    ["text-muted-foreground", ["bg-sidebar-bg"]],
    ["text-primary", [PAGE]],
    ["text-primary/70", [PAGE, "bg-muted"]],
  ])("%s reads on %j", (text, layers) => {
    expect(contrast(theme, text, layers)).toBeGreaterThanOrEqual(AA);
  });
});

const TEXT = /^text-(white|black|[a-z]+-\d{2,3}|[a-z-]*foreground|primary|destructive)(\/\d+)?$/;
const BACKGROUND = /^bg-(white|black|[a-z-]+?(-\d{2,3})?)(\/\d+)?$/;
/** bg-card has no token, so Tailwind writes no rule for it. */
const PAINTS_NOTHING = /bg-(transparent|card)$/;
/** Components that another file puts on a surface other than the page. */
const PUT_ON: Record<string, string> = {
  "components/common/Sidebar.tsx": "bg-sidebar-bg", // Layout.tsx: the <aside>
};

/** The class that wins in `theme`, at rest or hovered. */
function winner(theme: Theme, state: "" | "hover:", classes: string[], pattern: RegExp) {
  const prefixes = theme === "dark" ? [`dark:${state}`, state, "dark:", ""] : [state, ""];
  return prefixes
    .map((prefix) =>
      classes.find((c) => c.startsWith(prefix) && pattern.test(c.slice(prefix.length)))
    )
    .find(Boolean);
}

function background(theme: Theme, state: "" | "hover:", classes: string[]) {
  const found = winner(theme, state, classes, BACKGROUND);
  return found && !PAINTS_NOTHING.test(found) ? found : undefined;
}

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** Every string written inside an element's className, each as a class list. */
function classLists(node: ts.Node, found: string[][] = []): string[][] {
  if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) found.push(words(node.text));
  else ts.forEachChild(node, (child) => void classLists(child, found));
  return found;
}

/** `bg` laid over what is around it; an opaque one hides all of that. */
const onto = (around: Surface[], bg: string): Surface[] =>
  bg.includes("/") ? around.map((under) => [...under, bg]) : [[PAGE, bg]];

const distinct = (surfaces: Surface[]) => [
  ...new Map(surfaces.map((layers) => [layers.join(" "), layers])).values(),
];

/**
 * Colour pairs in use in `theme`: a text colour with the background of its own
 * element or, failing that, of the elements around it.
 */
function pairsInUse(theme: Theme) {
  const pairs = new Map<string, { where: string; text: string; layers: Surface; on: string }>();

  for (const [path, source] of Object.entries(mountedSources())) {
    if (!path.endsWith(".tsx")) continue;
    const where = path.replace("/src/", "");
    const base: Surface[] = [[PUT_ON[where] ?? PAGE]];

    /** What one class list shows, at rest and hovered, inside `around`. */
    function check(classes: string[], around: Surface[]) {
      const hovers = classes.some((c) => /^(dark:)?hover:(bg|text)-/.test(c));
      for (const state of hovers ? (["", "hover:"] as const) : ([""] as const)) {
        const text = winner(theme, state, classes, TEXT);
        if (!text) continue;
        const bg = background(theme, state, classes);
        for (const layers of bg ? onto(around, bg) : around) {
          const on = layers.join(" + ");
          pairs.set(`${where} ${text} ${on}`, { where, text, layers, on });
        }
      }
    }

    function walk(node: ts.Node, around: Surface[]) {
      // A class list kept outside the markup, such as a table of badge styles.
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
        check(words(node.text), base);
      }
      const element = ts.isJsxElement(node)
        ? node.openingElement
        : ts.isJsxSelfClosingElement(node)
          ? node
          : undefined;
      if (!element) {
        ts.forEachChild(node, (child) => walk(child, around));
        return;
      }

      const attributes = element.attributes.properties;
      const className = attributes.find(
        (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "className"
      );
      const lists = className ? classLists(className) : [];
      const backgrounds = (classes: string[]) =>
        (["", "hover:"] as const).flatMap((state) => background(theme, state, classes) ?? []);
      const laid = (bgs: string[]) =>
        distinct([...around, ...bgs.flatMap((bg) => onto(around, bg))]);
      // A colour can be written apart from the background it sits on, as in
      // `text-x ${on ? "bg-y" : ""}`.
      const shared = lists
        .filter((classes) => !winner(theme, "", classes, TEXT))
        .flatMap(backgrounds);
      for (const classes of lists) {
        check(classes, backgrounds(classes).length > 0 ? around : laid(shared));
      }

      // A plain background replaces what is around; conditional ones add to it.
      const own = lists.flatMap(backgrounds);
      const replaces = lists.length === 1 && !!background(theme, "", lists[0]);
      const inside = replaces ? distinct(own.flatMap((bg) => onto(around, bg))) : laid(own);

      for (const attribute of attributes) {
        if (attribute !== className) walk(attribute, inside);
      }
      if (ts.isJsxElement(node)) node.children.forEach((child) => walk(child, inside));
    }

    walk(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), base);
  }
  return [...pairs.values()];
}

describe.each(THEMES)("colours set by components, in the %s theme", (theme) => {
  const pairs = pairsInUse(theme);

  it("looks at the mounted components only", () => {
    const files = Object.keys(mountedSources());
    expect(files).toContain("/src/components/transcription/ModelManager.tsx");
    expect(files).toContain("/src/components/batch/StatusBadge.tsx");
    expect(files).toContain("/src/components/common/ConfirmDialog.tsx");
    expect(files).toContain("/src/components/recording/FloatingRecorder.tsx");
    expect(files).not.toContain("/src/components/recording/CloudTranscription.tsx");
    // Behind the same barrel as mounted editors, but nothing asks for it.
    expect(files).not.toContain("/src/components/editor/SegmentEditor.tsx");
    expect(pairs.length).toBeGreaterThan(30);
  });

  it("sees text that takes its background from an element around it", () => {
    const seen = (file: string, text: string, ...layers: Surface) =>
      expect(pairs).toContainEqual(
        expect.objectContaining({ where: `components/${file}`, text, layers })
      );

    seen("common/Sidebar.tsx", "text-muted-foreground", "bg-sidebar-bg");
    // The confirming button and the question above it.
    seen("common/ConfirmDialog.tsx", "text-destructive-foreground", PAGE, "bg-destructive");
    seen("common/ConfirmDialog.tsx", "text-muted-foreground", PAGE, "bg-background");
    // The row of the open transcript.
    seen("library/LibraryList.tsx", "text-muted-foreground", PAGE, "bg-accent");
    // The floating recorder's pill, over a transparent window.
    seen("recording/FloatingRecorder.tsx", "text-red-300", PAGE, "bg-neutral-900/80");
  });

  it.each(pairs)("$where: $text reads on $on", ({ text, layers }) => {
    expect(contrast(theme, text, layers)).toBeGreaterThanOrEqual(AA);
  });
});

// Toasts are drawn by sonner, with colour variables and a stylesheet of its own.
// globals.css overrides those that are too faint.
describe.each(THEMES)("toast text in the %s theme", (theme) => {
  const inBlock = (css: string, selector: RegExp) => declarations(css.match(selector)?.[1] ?? "");
  const colours: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(declarations(toastCss)).filter(([name]) => name.startsWith("gray"))
    ),
    ...inBlock(
      toastCss,
      new RegExp(`\\[data-sonner-toaster\\]\\[data-theme='${theme}'\\]\\s*\\{([^}]*)\\}`)
    ),
    ...inBlock(
      stylesheet,
      new RegExp(`:root \\[data-sonner-toaster\\]\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`)
    ),
  };

  function colour(name: string): Rgb {
    const value = colours[name] ?? "";
    const reference = value.match(/^var\(--([\w-]+)\)$/)?.[1];
    if (reference) return colour(reference);
    if (value === "#fff") return [1, 1, 1];
    if (value === "#000") return [0, 0, 0];
    const hsl = value.match(/^hsl\(([^)]*)\)$/)?.[1];
    if (!hsl) throw new Error(`no colour for "--${name}"`);
    return fromHsl(hsl.replace(/,/g, " "));
  }

  // "normal" is a toast of no particular kind.
  it.each(["normal", "success", "info", "warning", "error"])("reads on a %s toast", (kind) => {
    expect(ratio(colour(`${kind}-text`), colour(`${kind}-bg`))).toBeGreaterThanOrEqual(AA);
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
