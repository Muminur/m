// The three language files have to offer the same things, and no mounted
// component may carry text of its own past them.
import ts from "typescript";
import { describe, expect, it } from "vitest";
import de from "@/i18n/de.json";
import en from "@/i18n/en.json";
import nl from "@/i18n/nl.json";
import { mountedSources } from "./mountedSources";

/** "section.key" to text, for every entry of a language file. */
function flatten(tree: object, prefix = ""): Map<string, string> {
  return new Map(
    Object.entries(tree).flatMap(([key, value]) =>
      typeof value === "string"
        ? [[prefix + key, value] as [string, string]]
        : [...flatten(value as object, `${prefix}${key}.`)]
    )
  );
}

const english = flatten(en);
const placeholders = (text: string) =>
  [...text.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map(([, name]) => name).sort();

describe.each([
  ["Dutch", flatten(nl)],
  ["German", flatten(de)],
])("%s translations", (_, translated) => {
  it("have the keys English has, and no others", () => {
    expect([...english.keys()].filter((key) => !translated.has(key))).toEqual([]);
    expect([...translated.keys()].filter((key) => !english.has(key))).toEqual([]);
  });

  it("take the same placeholders as English", () => {
    const differing = [...english].filter(
      ([key, text]) =>
        translated.has(key) &&
        placeholders(text).join() !== placeholders(translated.get(key) as string).join()
    );
    expect(differing.map(([key]) => key)).toEqual([]);
  });

  it("leave nothing empty", () => {
    expect([...translated].filter(([, text]) => !text.trim())).toEqual([]);
  });
});

/** Names, units, formats and samples that read the same in every language. */
const UNTRANSLATABLE = new Set([
  // Products and services.
  ...["WhisperDesk", "DeepL", "Notion", "Obsidian", "Ollama", "Webhook", "YouTube"],
  ...["OpenAI", "Anthropic", "Groq", "Deepgram", "ElevenLabs", "whisper.cpp, React, Tauri"],
  // Units, and the "v" of a version and the "x" of a playback speed.
  ...["dB", "MB", "s", "v", "x"],
  "MP3, WAV, M4A, FLAC, OGG, OGA",
  // What a key or an address looks like.
  ...["sk-...", "sk-ant-...", "gsk_...", "ntn_..."],
  ...["https://youtube.com/watch?v=...", "https://example.com/webhook"],
]);
const TEXT_ATTRIBUTES =
  /^(title|alt|placeholder|label|aria-label|aria-description|aria-valuetext)$/;
const TEXT_PROPERTIES = /^(title|description|label|placeholder|message|hint|disabledReason)$/;

const sources = Object.entries(mountedSources()).map(
  ([path, source]) =>
    [
      path.replace("/src/", ""),
      ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true),
    ] as const
);

function eachNode(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  node.forEachChild((child) => eachNode(child, visit));
}

/** The text an expression can turn into, as far as literals in it go. */
function literalsOf(node: ts.Expression): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    const fixed = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
    return [fixed.join(" "), ...node.templateSpans.flatMap((span) => literalsOf(span.expression))];
  }
  if (ts.isParenthesizedExpression(node)) return literalsOf(node.expression);
  if (ts.isConditionalExpression(node)) {
    return [...literalsOf(node.whenTrue), ...literalsOf(node.whenFalse)];
  }
  if (ts.isBinaryExpression(node)) {
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return literalsOf(node.right);
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.QuestionQuestionToken:
      case ts.SyntaxKind.PlusToken:
        return [...literalsOf(node.left), ...literalsOf(node.right)];
    }
  }
  return [];
}

/** Literal text a node puts in front of the user. */
function shownBy(node: ts.Node): string[] {
  if (ts.isJsxText(node)) return [node.text];
  if (ts.isJsxExpression(node) && node.expression) {
    const child = ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent);
    return child ? literalsOf(node.expression) : [];
  }
  if (ts.isJsxAttribute(node) && TEXT_ATTRIBUTES.test(node.name.getText())) {
    const value = node.initializer;
    if (!value) return [];
    if (ts.isStringLiteral(value)) return [value.text];
    return ts.isJsxExpression(value) && value.expression ? literalsOf(value.expression) : [];
  }
  if (ts.isPropertyAssignment(node) && TEXT_PROPERTIES.test(node.name.getText())) {
    return literalsOf(node.initializer);
  }
  // Toasts, confirmations, and errors a component keeps for display.
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    const callee = node.expression.getText();
    const args = [...(node.arguments ?? [])];
    if (/^toast(\.\w+)?$/.test(callee)) return args.slice(0, 1).flatMap(literalsOf);
    if (/^set\w*(Error|Message)$/.test(callee)) return args.flatMap(literalsOf);
    // Its button labels come together, in an object.
    if (callee === "confirmDestructive") {
      return args.flatMap((arg) =>
        ts.isObjectLiteralExpression(arg)
          ? arg.properties.flatMap((property) =>
              ts.isPropertyAssignment(property) ? literalsOf(property.initializer) : []
            )
          : literalsOf(arg)
      );
    }
    if (callee === "Error" && node.getSourceFile().fileName.endsWith(".tsx")) {
      return args.slice(0, 1).flatMap(literalsOf);
    }
  }
  return [];
}

describe("mounted components", () => {
  it("are read", () => {
    expect(sources.map(([path]) => path)).toContain("components/library/TranscriptDetail.tsx");
  });

  it("keep no user-visible text of their own", () => {
    const found: string[] = [];
    for (const [path, file] of sources) {
      eachNode(file, (node) => {
        for (const text of shownBy(node).map((text) => text.trim())) {
          if (!/\p{L}/u.test(text) || UNTRANSLATABLE.has(text)) continue;
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          found.push(`${path}:${line + 1} ${text}`);
        }
      });
    }
    expect(found).toEqual([]);
  });

  // A misspelt or missing key would only show as the key itself, on screen.
  it("ask only for keys the English file has", () => {
    const missing: string[] = [];
    for (const [path, file] of sources) {
      eachNode(file, (node) => {
        if (!ts.isCallExpression(node) || !/^(i18n\.)?t$/.test(node.expression.getText())) return;
        const [key, fallback] = node.arguments;
        if (!key || !ts.isStringLiteralLike(key)) return;
        const text = english.get(key.text) ?? english.get(`${key.text}_other`);
        if (text === undefined) missing.push(`${path}: ${key.text}`);
        // A default written beside the key must not drift from the file.
        else if (fallback && ts.isStringLiteralLike(fallback) && fallback.text !== text) {
          missing.push(`${path}: ${key.text} defaults to "${fallback.text}", file says "${text}"`);
        }
      });
    }
    expect(missing).toEqual([]);
  });

  // Keys are also picked by a condition, from a list, or by <Trans>.
  it("name no key the English file lacks", () => {
    const sections = new Set(Object.keys(en));
    const missing: string[] = [];
    for (const [path, file] of sources) {
      eachNode(file, (node) => {
        if (!ts.isStringLiteralLike(node)) return;
        const [section, key, ...rest] = node.text.split(".");
        if (!sections.has(section) || !/^[a-z0-9_]+$/.test(key ?? "") || rest.length) return;
        if (!english.has(node.text) && !english.has(`${node.text}_other`)) {
          missing.push(`${path}: ${node.text}`);
        }
      });
    }
    expect(missing).toEqual([]);
  });
});
