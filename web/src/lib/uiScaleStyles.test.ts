import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Read stylesheets from disk rather than `*.css?raw` because Vitest stubs `.css?...`
// imports to `""` when `test.css` is disabled in vite.config.ts.
const stylesCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const homeCss = readFileSync(new URL("../routes/home.css", import.meta.url), "utf8");
const reportCss = readFileSync(new URL("../routes/report.css", import.meta.url), "utf8");

const MIN_FONT_REM = 11 / 16;

const SVG_USER_UNIT_SELECTORS = new Set([
  ".court .label",
  ".court .zone-label",
  ".court-player text",
]);

const HAIRLINE_BORDER_PROPS = new Set([
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-block",
  "border-bottom-width",
  "outline",
  "outline-offset",
]);

const ALLOWED_HAIRLINE_GEOMETRY = new Set([
  ".loupe::before|height",
  ".loupe::after|width",
  ".overview-playhead|width",
  ".playhead|width",
  ".snap-guide|width",
  ".overview-window|top",
  ".overview-window|bottom",
  ".overview-window|min-width",
  ".seg|min-width",
  ".ov-block|min-width",
  ".report-rate-tick|width",
  ".home-visually-hidden|width",
  ".home-visually-hidden|height",
  ".visually-hidden|width",
  ".visually-hidden|height",
  ".report-segment-label|width",
  ".report-segment-label|height",
]);

const EM_FONT_PARENTS: Record<string, string> = {
  ".report-versus": ".report-matchup h1",
  ".match-filter-field select, .match-filter-field input": "body",
};

const PX_TOKEN_RE = /(?<![a-zA-Z0-9_-])(-?(?:\d+(?:\.\d+)?|\.\d+))px\b/g;

interface CssDeclaration {
  selector: string;
  property: string;
  value: string;
  media: string | null;
}

function skipCommentOrString(css: string, index: number, end: number): number {
  if (css.startsWith("/*", index)) {
    const close = css.indexOf("*/", index + 2);
    return close === -1 || close + 2 > end ? end : close + 2;
  }
  const ch = css[index];
  if (ch === '"' || ch === "'") {
    let i = index + 1;
    while (i < end) {
      if (css[i] === "\\") {
        i += 2;
        continue;
      }
      if (css[i] === ch) return i + 1;
      i += 1;
    }
    return end;
  }
  return index;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizeWhitespace(text: string): string {
  return stripComments(text).replace(/\s+/g, " ").trim();
}

function findMatchingBrace(css: string, openIndex: number, end: number): number {
  let depth = 1;
  let i = openIndex + 1;
  while (i < end && depth > 0) {
    const next = skipCommentOrString(css, i, end);
    if (next !== i) {
      i = next;
      continue;
    }
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error(`Unmatched '{' at offset ${openIndex}`);
}

function parseRuleDeclarations(
  css: string,
  bodyStart: number,
  bodyEnd: number,
  selector: string,
  media: string | null,
  out: CssDeclaration[],
): void {
  let i = bodyStart;
  while (i < bodyEnd) {
    while (i < bodyEnd) {
      if (/\s/.test(css[i] ?? "")) {
        i += 1;
      } else if (css.startsWith("/*", i)) {
        i = skipCommentOrString(css, i, bodyEnd);
      } else {
        break;
      }
    }
    if (i >= bodyEnd) break;

    const declStart = i;
    let colonIndex = -1;
    let parenDepth = 0;
    while (i < bodyEnd) {
      const next = skipCommentOrString(css, i, bodyEnd);
      if (next !== i) {
        i = next;
        continue;
      }
      const ch = css[i];
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === ":" && parenDepth === 0 && colonIndex === -1) colonIndex = i;
      else if (ch === ";" && parenDepth === 0) break;
      i += 1;
    }

    const declEnd = i;
    if (i < bodyEnd && css[i] === ";") i += 1;
    if (colonIndex === -1) continue;

    const property = normalizeWhitespace(css.slice(declStart, colonIndex)).toLowerCase();
    const value = normalizeWhitespace(css.slice(colonIndex + 1, declEnd));
    if (!property || !value) continue;

    out.push({ selector, property, value, media });
  }
}

function parseDeclarations(css: string): CssDeclaration[] {
  const out: CssDeclaration[] = [];

  function walk(start: number, end: number, media: string | null): void {
    let i = start;
    while (i < end) {
      while (i < end) {
        if (/\s/.test(css[i] ?? "")) {
          i += 1;
        } else if (css.startsWith("/*", i)) {
          i = skipCommentOrString(css, i, end);
        } else {
          break;
        }
      }
      if (i >= end) break;

      const headerStart = i;
      let braceIndex = -1;
      let semiIndex = -1;
      while (i < end) {
        const next = skipCommentOrString(css, i, end);
        if (next !== i) {
          i = next;
          continue;
        }
        if (css[i] === "{") {
          braceIndex = i;
          break;
        }
        if (css[i] === ";") {
          semiIndex = i;
          break;
        }
        i += 1;
      }

      if (semiIndex !== -1) {
        i = semiIndex + 1;
        continue;
      }
      if (braceIndex === -1) break;

      const closeIndex = findMatchingBrace(css, braceIndex, end);
      const header = normalizeWhitespace(css.slice(headerStart, braceIndex));
      if (header.startsWith("@")) {
        if (
          header.startsWith("@media") ||
          header.startsWith("@supports") ||
          header.startsWith("@layer") ||
          header.startsWith("@container")
        ) {
          walk(braceIndex + 1, closeIndex, header.startsWith("@media") ? header : media);
        }
      } else {
        parseRuleDeclarations(css, braceIndex + 1, closeIndex, header, media, out);
      }
      i = closeIndex + 1;
    }
  }

  walk(0, css.length, null);
  return out;
}

function extractPxValues(value: string): number[] {
  return Array.from(value.matchAll(PX_TOKEN_RE), (match) => Number(match[1]));
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function resolveDirectMinRem(decl: CssDeclaration): number | null {
  if (decl.property === "font-size") {
    const remMatch = /^(\d+(?:\.\d+)?|\.\d+)rem$/.exec(decl.value);
    if (remMatch) return Number(remMatch[1]);

    const clampMatch = /^clamp\((.+)\)$/.exec(decl.value);
    if (clampMatch?.[1]) {
      const args = splitTopLevelCommas(clampMatch[1]);
      const minMatch = /^(\d+(?:\.\d+)?|\.\d+)rem$/.exec(args[0] ?? "");
      const maxMatch = /^(\d+(?:\.\d+)?|\.\d+)rem$/.exec(args[2] ?? "");
      if (args.length === 3 && minMatch && maxMatch) {
        return Math.min(Number(minMatch[1]), Number(maxMatch[1]));
      }
    }
    return null;
  }

  const shorthandRem = /(?:^|\s)(\d+(?:\.\d+)?|\.\d+)rem(?:\s*\/\s*[^\s]+)?(?=\s)/.exec(decl.value);
  return shorthandRem ? Number(shorthandRem[1]) : null;
}

function resolveParentMinRem(
  parentSelector: string,
  allDeclarations: readonly CssDeclaration[],
): number | null {
  const parentDecls = allDeclarations.filter(
    (d) =>
      d.selector === parentSelector &&
      d.media === null &&
      (d.property === "font-size" || d.property === "font"),
  );
  let resolved: number | null = null;
  for (const decl of parentDecls) {
    const minRem = resolveDirectMinRem(decl);
    if (minRem !== null) resolved = minRem;
  }
  return resolved;
}

function findFontViolations(
  declarations: CssDeclaration[],
  allDeclarations: readonly CssDeclaration[] = declarations,
): string[] {
  const violations: string[] = [];

  for (const decl of declarations) {
    if (decl.property !== "font" && decl.property !== "font-size") continue;
    if (SVG_USER_UNIT_SELECTORS.has(decl.selector)) continue;
    if (decl.value === "inherit") continue;

    if (extractPxValues(decl.value).length > 0) {
      violations.push(`${decl.selector} -> ${decl.property}: ${decl.value} (uses px)`);
      continue;
    }

    const directMinRem = resolveDirectMinRem(decl);
    if (directMinRem !== null) {
      if (directMinRem < MIN_FONT_REM) {
        violations.push(
          `${decl.selector} -> ${decl.property}: ${decl.value} (< ${MIN_FONT_REM}rem floor)`,
        );
      }
      continue;
    }

    const parentSelector = EM_FONT_PARENTS[decl.selector];
    const emMatch =
      decl.property === "font-size"
        ? /^(\d+(?:\.\d+)?|\.\d+)em$/.exec(decl.value)
        : /(?:^|\s)(\d+(?:\.\d+)?|\.\d+)em(?:\s*\/\s*[^\s]+)?(?=\s)/.exec(decl.value);
    if (emMatch && parentSelector) {
      const parentMinRem = resolveParentMinRem(parentSelector, allDeclarations);
      if (parentMinRem !== null && Number(emMatch[1]) * parentMinRem >= MIN_FONT_REM) {
        continue;
      }
    }

    violations.push(
      `${decl.selector} -> ${decl.property}: ${decl.value} (expected rem >= ${MIN_FONT_REM}rem)`,
    );
  }

  return violations;
}

function findPxViolations(declarations: CssDeclaration[]): string[] {
  const violations: string[] = [];

  for (const decl of declarations) {
    const pxValues = extractPxValues(decl.value);
    if (pxValues.length === 0) continue;

    if (
      SVG_USER_UNIT_SELECTORS.has(decl.selector) &&
      (decl.property === "font" || decl.property === "font-size")
    ) {
      continue;
    }

    const allHairline = pxValues.every((value) => Math.abs(value) <= 2);

    if (HAIRLINE_BORDER_PROPS.has(decl.property) && allHairline) continue;
    if (decl.property === "box-shadow" && allHairline) continue;
    if (ALLOWED_HAIRLINE_GEOMETRY.has(`${decl.selector}|${decl.property}`) && allHairline) continue;

    const context = decl.media ? `${decl.media} -> ${decl.selector}` : decl.selector;
    violations.push(`${context} -> ${decl.property}: ${decl.value}`);
  }

  return violations;
}

const STYLESHEETS = [
  ["styles.css", stylesCss],
  ["home.css", homeCss],
  ["report.css", reportCss],
] as const;

describe("UI scale stylesheet invariants", () => {
  it("parses multiline declarations cleanly", () => {
    const stylesDecls = parseDeclarations(stylesCss);
    const sample = parseDeclarations(`.sample {
      font:
        1rem / 1 system-ui,
        sans-serif;
    }`);
    expect(sample[0]?.value).toBe("1rem / 1 system-ui, sans-serif");
    expect(
      stylesDecls.find(
        (d) => d.selector === ".new-match-tournament" && d.property === "grid-template-columns",
      )?.value,
    ).toContain("8.125rem");
  });

  const allDeclarations = STYLESHEETS.flatMap(([, css]) => parseDeclarations(css));

  it.each(STYLESHEETS)(
    "%s keeps every UI font size in rem (or allowed large-parent em) >= 0.6875rem",
    (_name, css) => {
      const decls = parseDeclarations(css);
      expect(decls.length).toBeGreaterThan(0);
      expect(findFontViolations(decls, allDeclarations)).toEqual([]);
    },
  );

  it.each(STYLESHEETS)(
    "%s keeps px only for <= 2px hairlines, clip boxes, and SVG viewBox text",
    (_name, css) => {
      const decls = parseDeclarations(css);
      expect(findPxViolations(decls)).toEqual([]);
    },
  );

  it("keeps .court SVG viewBox text rules in SVG user units (px)", () => {
    const decls = parseDeclarations(stylesCss);
    for (const selector of SVG_USER_UNIT_SELECTORS) {
      const fontDecl = decls.find((d) => d.selector === selector && d.property === "font");
      expect(fontDecl, `missing ${selector} font rule`).toBeDefined();
      expect(extractPxValues(fontDecl?.value ?? "").length).toBeGreaterThan(0);
    }
  });

  it("guards workspace grid tracks against crushing panes at 150% scale", () => {
    const decls = parseDeclarations(stylesCss);
    const find = (selector: string, property: string) =>
      decls.find((d) => d.selector === selector && d.property === property)?.value;

    expect(find(".workspace", "grid-template-columns")).toBe(
      "min(var(--w-rallies), 45%) 0.25rem minmax(0, 1fr)",
    );
    expect(find(".workspace", "grid-template-rows")).toBe(
      "minmax(0, 1fr) 0.25rem min(var(--h-bottom), 55%)",
    );
    expect(find(".workspace-top", "grid-template-columns")).toBe(
      "minmax(0, 1fr) 0.25rem min(var(--w-side), 55%)",
    );
    expect(find(".workspace-top", "grid-template-rows")).toBe(
      "minmax(min(15rem, 50%), 52%) 0.25rem minmax(0, 1fr)",
    );
  });

  it("rejects regressions like 10px fonts, sub-floor rem fonts, or px padding", () => {
    const badCss = `
      .tiny-px { font-size: 10px; }
      .tiny-rem { font-size: 0.625rem; }
      .tiny-em { font-size: 0.9em; }
      .tiny-shorthand { font: 600 0.625rem/1 var(--ui); }
      .px-box { padding: 12px; }
      .px-shadow { box-shadow: 0 4px 12px var(--shadow); }
      .px-triangle { border-top: 6px solid transparent; }
      @media (max-width: 640px) {
        .px-in-media { margin-top: 8px; }
      }
    `;
    const decls = parseDeclarations(badCss);

    expect(findFontViolations(decls)).toHaveLength(4);
    expect(findPxViolations(decls)).toEqual([
      ".tiny-px -> font-size: 10px",
      ".px-box -> padding: 12px",
      ".px-shadow -> box-shadow: 0 4px 12px var(--shadow)",
      ".px-triangle -> border-top: 6px solid transparent",
      "@media (max-width: 640px) -> .px-in-media -> margin-top: 8px",
    ]);
  });
});
