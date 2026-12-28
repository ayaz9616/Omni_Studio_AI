import React, { useEffect, useMemo, useRef, useState } from "react";
import katex from "katex";
import { Download, FileText, Printer, ZoomIn, ZoomOut } from "lucide-react";

interface LatexPreviewProps {
  source: string;
  title?: string;
}

const NAMED_COLORS: Record<string, string> = {
  black: "#111827",
  white: "#ffffff",
  red: "#dc2626",
  green: "#15803d",
  blue: "#1d4ed8",
  cyan: "#0891b2",
  magenta: "#c026d3",
  yellow: "#ca8a04",
  orange: "#ea580c",
  violet: "#7c3aed",
  purple: "#7e22ce",
  brown: "#92400e",
  pink: "#db2777",
  olive: "#4d7c0f",
  lime: "#65a30d",
  teal: "#0f766e",
  gray: "#6b7280",
  grey: "#6b7280",
  darkgray: "#374151",
  lightgray: "#d1d5db",
  navy: "#1e3a8a",
  accent: "#3730a3",
  primary: "#1e3a8a",
  muted: "#64748b"
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return escapeHtml(trimmed);
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(trimmed)) return `mailto:${escapeHtml(trimmed)}`;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) return `https://${escapeHtml(trimmed)}`;
  return "#";
}

function cssLengthToPx(raw: string): number {
  const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*(pt|px|em|ex|cm|mm|in|bp)?$/i);
  if (!m) return 10;
  const val = parseFloat(m[1]);
  const unit = (m[2] || "pt").toLowerCase();
  const mult: Record<string, number> = {
    px: 1,
    pt: 1.333,
    bp: 1.333,
    em: 14,
    ex: 7,
    mm: 3.78,
    cm: 37.8,
    in: 96
  };
  return Math.max(0, Math.min(200, val * (mult[unit] || 1.333)));
}

/** Read a single brace-delimited argument starting at index `start` (pointing at `{`). */
function readBraceGroup(str: string, start: number): { value: string; end: number } | null {
  if (str[start] !== "{") return null;
  let depth = 0;
  let i = start;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { value: str.slice(start + 1, i), end: i + 1 };
      }
    }
    i++;
  }
  return null;
}

/** Read optional `[...]` argument starting at `start`. */
function readBracketGroup(str: string, start: number): { value: string; end: number } | null {
  if (str[start] !== "[") return null;
  let depth = 0;
  let i = start;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return { value: str.slice(start + 1, i), end: i + 1 };
      }
    }
    i++;
  }
  return null;
}

function skipWs(str: string, i: number): number {
  while (i < str.length && (str[i] === " " || str[i] === "\t" || str[i] === "\n" || str[i] === "\r")) i++;
  return i;
}

function stripLatexComments(src: string): string {
  return src
    .split(/\r?\n/)
    .map((line) => {
      let out = "";
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "\\" && i + 1 < line.length) {
          out += line[i] + line[i + 1];
          i++;
          continue;
        }
        if (line[i] === "%") break;
        out += line[i];
      }
      return out;
    })
    .join("\n");
}

function parseColorMap(preamble: string): Record<string, string> {
  const colors: Record<string, string> = { ...NAMED_COLORS };
  const re = /\\definecolor\{([^}]+)\}\{(HTML|html|RGB|rgb|gray)\}\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(preamble)) !== null) {
    const [, name, model, val] = m;
    const key = name.trim().toLowerCase();
    const ml = model.toLowerCase();
    if (ml === "html") {
      colors[key] = `#${val.trim().replace(/^#/, "")}`;
    } else if (ml === "rgb") {
      const parts = val.split(",").map((p) => parseFloat(p.trim()));
      if (parts.length === 3 && parts.every((n) => !Number.isNaN(n))) {
        const isFloat = model === "rgb" && parts.every((n) => n <= 1);
        const rgb = parts.map((n) => Math.round(isFloat ? n * 255 : Math.max(0, Math.min(255, n))));
        colors[key] = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
      }
    } else if (ml === "gray") {
      const g = Math.max(0, Math.min(1, parseFloat(val.trim()) || 0));
      const c = Math.round(g * 255);
      colors[key] = `rgb(${c}, ${c}, ${c})`;
    }
  }
  return colors;
}

function resolveColor(raw: string, colors: Record<string, string>): string {
  const cleaned = raw.trim().toLowerCase();
  if (colors[cleaned]) return colors[cleaned];
  if (/^#?[0-9a-f]{3,6}$/i.test(cleaned)) {
    return cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
  }
  const mix = cleaned.match(/^([a-z0-9_-]+)!(\d+)(?:!([a-z0-9_-]+))?$/);
  if (mix && colors[mix[1]]) return colors[mix[1]];
  return "#1f2937";
}

function parseSimpleMacros(preamble: string): Array<{ name: string; body: string }> {
  const macros: Array<{ name: string; body: string }> = [];
  const re = /\\(?:newcommand|renewcommand)\*?\{\\([a-zA-Z]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(preamble)) !== null) {
    const name = m[1];
    let pos = skipWs(preamble, m.index + m[0].length);
    // Skip zero-arg macros only (ignore macros taking [n] args to keep expansion safe)
    if (preamble[pos] === "[") continue;
    const grp = readBraceGroup(preamble, pos);
    if (grp) {
      macros.push({ name, body: grp.value });
    }
  }
  return macros;
}

function extractMeta(preamble: string, cmd: string): string {
  const idx = preamble.indexOf(`\\${cmd}`);
  if (idx === -1) return "";
  let pos = skipWs(preamble, idx + cmd.length + 1);
  if (preamble[pos] === "*") pos = skipWs(preamble, pos + 1);
  const br = readBracketGroup(preamble, pos);
  if (br) pos = skipWs(preamble, br.end);
  const grp = readBraceGroup(preamble, pos);
  return grp ? grp.value : "";
}

function renderKatexSafe(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
      output: "html"
    });
  } catch {
    return `<code class="tex-err">${escapeHtml(tex)}</code>`;
  }
}

function formatToday(): string {
  return new Date().toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric"
  });
}

function splitTopLevelTabular(block: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    if (ch === "\\" && i + 1 < block.length) {
      if (sep === "\\\\" && block[i + 1] === "\\") {
        parts.push(buf);
        buf = "";
        i++;
        continue;
      }
      buf += ch + block[i + 1];
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    if (sep === "&" && ch === "&" && depth === 0) {
      parts.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts;
}

function renderLatexToHtml(rawSource: string): {
  html: string;
  title: string;
  author: string;
  date: string;
  fontFamily: "sans" | "serif";
  isLetter: boolean;
  hasDocument: boolean;
  paper: "a4" | "letter";
} {
  const cleaned = stripLatexComments(rawSource || "");
  const docBegin = cleaned.indexOf("\\begin{document}");
  const docEnd = cleaned.lastIndexOf("\\end{document}");
  const hasDocument = docBegin !== -1;

  const preamble = hasDocument ? cleaned.slice(0, docBegin) : "";
  let body = hasDocument
    ? cleaned.slice(docBegin + "\\begin{document}".length, docEnd !== -1 ? docEnd : undefined)
    : cleaned;

  const colors = parseColorMap(preamble);
  const macros = parseSimpleMacros(preamble);
  for (const mac of macros) {
    body = body.replace(new RegExp(`\\\\${mac.name}(?![a-zA-Z])`, "g"), mac.body);
  }

  const metaTitle = extractMeta(preamble, "title");
  const metaAuthor = extractMeta(preamble, "author");
  const metaDate = extractMeta(preamble, "date");
  const isLetter = /\\documentclass[^}]*\{letter\}/.test(preamble);
  const paper: "a4" | "letter" = /letterpaper/i.test(preamble) ? "letter" : "a4";
  const wantsSans =
    /\\setmainfont\{[^}]*(inter|sans|roboto|open sans|lato|helvetica|arial|noto sans|dejavu sans)/i.test(preamble) ||
    /\\renewcommand\{\\familydefault\}\{\\sfdefault\}/.test(preamble);

  // Extract math blocks into placeholders so inner braces/escapes aren't altered
  const mathSlots: string[] = [];
  const stashMath = (tex: string, display: boolean) => {
    const idx = mathSlots.length;
    mathSlots.push(renderKatexSafe(tex, display));
    return `@@OMNI_MATH_${idx}@@`;
  };

  // Stash rendered block HTML so renderInline never double-escapes generated tags
  const blockSlots: string[] = [];
  const stashBlock = (renderedHtml: string): string => {
    const idx = blockSlots.length;
    blockSlots.push(renderedHtml);
    return `\n\n@@OMNI_BLOCK_${idx}@@\n\n`;
  };

  // Preserve verbatim blocks too
  const verbSlots: string[] = [];
  body = body.replace(/\\begin\{verbatim\}([\s\S]*?)\\end\{verbatim\}/g, (_, code: string) => {
    const idx = verbSlots.length;
    verbSlots.push(`<pre class="tex-verbatim">${escapeHtml(code.replace(/^\n|\n$/g, ""))}</pre>`);
    return `\n\n@@OMNI_VERB_${idx}@@\n\n`;
  });

  // Display math environments
  body = body.replace(
    /\\begin\{(equation|align|gather|multline|flalign)\*?\}([\s\S]*?)\\end\{\1\*?\}/g,
    (_, env: string, expr: string) => {
      const wrapped =
        env === "align" || env === "flalign"
          ? `\\begin{aligned}${expr.replace(/\\nonumber|\\notag|\\label\{[^}]*\}/g, "")}\\end{aligned}`
          : expr.replace(/\\nonumber|\\notag|\\label\{[^}]*\}/g, "");
      return stashMath(wrapped, true);
    }
  );
  body = body.replace(/\\\[([\s\S]*?)\\\]/g, (_, expr: string) => stashMath(expr, true));
  body = body.replace(/\$\$([\s\S]*?)\$\$/g, (_, expr: string) => stashMath(expr, true));

  // Inline math
  body = body.replace(/\\\(([\s\S]*?)\\\)/g, (_, expr: string) => stashMath(expr, false));
  body = body.replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, (_, expr: string) => stashMath(expr, false));

  // Brace-balanced parser for \begin{tabular}[pos]{@{}l@{}} ... \end{tabular}
  const replaceTabularEnvs = (input: string): string => {
    let out = "";
    let cursor = 0;
    const startRe = /\\begin\{(tabular\*?)\}/g;
    startRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = startRe.exec(input)) !== null) {
      if (m.index < cursor) continue;
      const envName = m[1];
      out += input.slice(cursor, m.index);
      let pos = skipWs(input, m.index + m[0].length);
      if (envName === "tabular*") {
        const wGrp = readBraceGroup(input, pos);
        if (wGrp) pos = skipWs(input, wGrp.end);
      }
      const optPos = readBracketGroup(input, pos);
      if (optPos) pos = skipWs(input, optPos.end);
      let colSpec = "";
      const specGrp = readBraceGroup(input, pos);
      if (specGrp) {
        colSpec = specGrp.value;
        pos = specGrp.end;
      }
      const endToken = `\\end{${envName}}`;
      const endIdx = input.indexOf(endToken, pos);
      if (endIdx === -1) {
        out += input.slice(m.index);
        cursor = input.length;
        break;
      }
      const rawContent = input.slice(pos, endIdx);
      const hasRules = /\|/.test(colSpec) || /\\(?:hline|toprule|midrule|bottomrule)/.test(rawContent);
      const cleanedTab = rawContent
        .replace(/\\(?:hline|toprule|midrule|bottomrule|cline\{[^}]*\}|cmidrule(?:\([^)]*\))?\{[^}]*\})/g, "");
      const rawRows = splitTopLevelTabular(cleanedTab, "\\\\");
      const rows: Array<{ gapPx: number; cells: string[] }> = [];
      let pendingGap = 0;
      for (let ri = 0; ri < rawRows.length; ri++) {
        let rowStr = rawRows[ri].trim();
        let nextGap = 0;
        // Trailing optional height `[0.6em]` after `\\` lands at the start of the next segment
        if (ri > 0) {
          const optH = rowStr.match(/^(\[\s*-?[\d.]+\s*(?:pt|px|em|ex|cm|mm|in|bp)\s*\])/i);
          if (optH) {
            pendingGap = cssLengthToPx(optH[1].slice(1, -1));
            rowStr = rowStr.slice(optH[0].length).trim();
          }
        }
        if (!rowStr) continue;
        rows.push({
          gapPx: pendingGap,
          cells: splitTopLevelTabular(rowStr, "&").map((c) => c.trim())
        });
        pendingGap = nextGap;
      }
      const rowsHtml = rows
        .map((row, ri) => {
          const tag = hasRules && ri === 0 ? "th" : "td";
          const style = row.gapPx > 0 ? ` style="padding-top:${Math.round(row.gapPx)}px"` : "";
          return `<tr>${row.cells.map((c) => `<${tag}${style}>${renderInline(c)}</${tag}>`).join("")}</tr>`;
        })
        .join("");
      const cls = hasRules ? "tex-table" : "tex-table tex-table-plain";
      out += stashBlock(`<div class="tex-table-wrap"><table class="${cls}">${rowsHtml}</table></div>`);
      cursor = endIdx + endToken.length;
      startRe.lastIndex = cursor;
    }
    out += input.slice(cursor);
    return out;
  };

  // Convert environments recursively via a clean helper
  const renderFragment = (input: string): string => {
    let s = input;

    // Handle tabular environments with nested braces in colspec (e.g. {@{}l@{}})
    s = replaceTabularEnvs(s);

    // Handle itemize & enumerate (supports nesting inside-out via loop)
    let guard = 0;
    while (guard++ < 10) {
      const next = s.replace(
        /\\begin\{(itemize|enumerate)\}(?:\[[^\]]*\])?([\s\S]*?)\\end\{\1\}/,
        (_, env: string, inner: string) => {
          const items = inner
            .split(/\\item(?:\[[^\]]*\])?(?=\s|$)/)
            .slice(1)
            .map((it) => `<li>${renderFragment(it.trim())}</li>`)
            .join("");
          const tag = env === "enumerate" ? "ol" : "ul";
          return stashBlock(`<${tag} class="tex-list">${items}</${tag}>`);
        }
      );
      if (next === s) break;
      s = next;
    }

    // Center / alignment / quote / abstract / letter / minipage environments
    const alignEnvs = [
      { re: /\\begin\{center\}([\s\S]*?)\\end\{center\}/g, cls: "tex-center" },
      { re: /\\begin\{flushleft\}([\s\S]*?)\\end\{flushleft\}/g, cls: "tex-left" },
      { re: /\\begin\{flushright\}([\s\S]*?)\\end\{flushright\}/g, cls: "tex-right" },
      { re: /\\begin\{quote\}([\s\S]*?)\\end\{quote\}/g, cls: "tex-quote" },
      { re: /\\begin\{quotation\}([\s\S]*?)\\end\{quotation\}/g, cls: "tex-quote" },
      { re: /\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g, cls: "tex-abstract" },
      { re: /\\begin\{minipage\}(?:\[[^\]]*\])*\{([^}]*)\}([\s\S]*?)\\end\{minipage\}/g, cls: "tex-minipage" },
      { re: /\\begin\{letter\}\{([^}]*)\}([\s\S]*?)\\end\{letter\}/g, cls: "tex-letter" }
    ];
    for (const env of alignEnvs) {
      s = s.replace(env.re, (...args: string[]) => {
        if (env.cls === "tex-abstract") {
          return stashBlock(`<div class="tex-abstract"><div class="tex-abstract-title">Abstract</div>${renderFragment(args[1])}</div>`);
        }
        if (env.cls === "tex-minipage") {
          return stashBlock(`<div class="tex-minipage">${renderFragment(args[2])}</div>`);
        }
        if (env.cls === "tex-letter") {
          return stashBlock(`<div class="tex-letter"><div class="tex-addr">${renderInline(args[1])}</div>${renderFragment(args[2])}</div>`);
        }
        return stashBlock(`<div class="${env.cls}">${renderFragment(args[1])}</div>`);
      });
    }

    // Split into paragraphs by blank lines or \par
    const paras = s
      .replace(/\\par(?![a-zA-Z])/g, "\n\n")
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter(Boolean);

    return paras
      .map((para) => {
        if (/^@@OMNI_(?:BLOCK|VERB)_\d+@@$/.test(para)) return para;
        const rendered = renderInline(para);
        if (!rendered.trim()) return "";
        if (/^(?:@@OMNI_(?:BLOCK|VERB)_\d+@@|<(?:h[1-4]|div|ul|ol|table|hr|pre)\b)/i.test(rendered.trim())) {
          return rendered;
        }
        return `<p class="tex-p">${rendered}</p>`;
      })
      .filter(Boolean)
      .join("\n");
  };

  const renderInline = (input: string): string => {
    let out = "";
    let i = 0;

    const sizeStyles: Record<string, string> = {
      tiny: "font-size:0.7em",
      scriptsize: "font-size:0.78em",
      footnotesize: "font-size:0.84em",
      small: "font-size:0.9em",
      normalsize: "font-size:1em",
      large: "font-size:1.15em",
      Large: "font-size:1.32em",
      LARGE: "font-size:1.52em",
      huge: "font-size:1.78em",
      Huge: "font-size:2.1em"
    };

    while (i < input.length) {
      const ch = input[i];

      // Handle grouped styling like {\Large\bfseries Hello} or {\color{accent} Foo}
      if (ch === "{") {
        const grp = readBraceGroup(input, i);
        if (grp) {
          const inner = grp.value;
          const styleParts: string[] = [];
          let trimmed = inner;
          let matched = true;
          while (matched) {
            matched = false;
            trimmed = trimmed.trimStart();
            const sizeM = trimmed.match(/^\\(tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)(?![a-zA-Z])/);
            if (sizeM) {
              styleParts.push(sizeStyles[sizeM[1]]);
              trimmed = trimmed.slice(sizeM[0].length);
              matched = true;
              continue;
            }
            const swM = trimmed.match(/^\\(bfseries|itshape|scshape|ttfamily|sffamily|rmfamily|mdseries|upshape)(?![a-zA-Z])/);
            if (swM) {
              if (swM[1] === "bfseries") styleParts.push("font-weight:700");
              if (swM[1] === "itshape") styleParts.push("font-style:italic");
              if (swM[1] === "scshape") styleParts.push("font-variant:small-caps");
              if (swM[1] === "ttfamily") styleParts.push("font-family:'JetBrains Mono',monospace;font-size:0.9em");
              if (swM[1] === "sffamily") styleParts.push("font-family:Inter,system-ui,sans-serif");
              if (swM[1] === "rmfamily") styleParts.push("font-family:Georgia,serif");
              trimmed = trimmed.slice(swM[0].length);
              matched = true;
              continue;
            }
            if (trimmed.startsWith("\\color")) {
              const p = skipWs(trimmed, 6);
              const cg = readBraceGroup(trimmed, p);
              if (cg) {
                styleParts.push(`color:${resolveColor(cg.value, colors)}`);
                trimmed = trimmed.slice(cg.end);
                matched = true;
                continue;
              }
            }
          }
          if (styleParts.length > 0) {
            out += `<span style="${styleParts.join(";")}">${renderInline(trimmed)}</span>`;
          } else {
            out += renderInline(inner);
          }
          i = grp.end;
          continue;
        }
      }

      if (ch === "\\") {
        const next = input[i + 1];
        // Line break \\ or \\[len]
        if (next === "\\") {
          let pos = i + 2;
          if (input[pos] === "*") pos++;
          const opt = readBracketGroup(input, skipWs(input, pos));
          if (opt) {
            const px = cssLengthToPx(opt.value);
            out += `<br/><span style="display:block;height:${px}px"></span>`;
            i = opt.end;
          } else {
            out += "<br/>";
            i = pos;
          }
          continue;
        }
        // Escaped literal characters
        if (next && "%$&#_{}|".includes(next)) {
          out += escapeHtml(next);
          i += 2;
          continue;
        }
        if (next === " " || next === "," || next === ";" || next === "!") {
          out += next === "!" ? "" : "&nbsp;";
          i += 2;
          continue;
        }
        if (next === "'" || next === "`" || next === "^" || next === '"') {
          i += 2;
          continue;
        }

        // Control word
        const wordM = input.slice(i + 1).match(/^([a-zA-Z]+)\*?/);
        if (wordM) {
          const cmd = wordM[1];
          let pos = skipWs(input, i + 1 + wordM[0].length);

          if (cmd === "maketitle") {
            const titleHtml = metaTitle ? `<h1 class="tex-doc-title">${renderInline(metaTitle)}</h1>` : "";
            const authorHtml = metaAuthor ? `<div class="tex-doc-author">${renderInline(metaAuthor)}</div>` : "";
            const dateHtml = metaDate
              ? `<div class="tex-doc-date">${renderInline(metaDate)}</div>`
              : `<div class="tex-doc-date">${formatToday()}</div>`;
            out += `<div class="tex-maketitle">${titleHtml}${authorHtml}${dateHtml}</div>`;
            i = pos;
            continue;
          }
          if (cmd === "today") {
            out += formatToday();
            i = pos;
            continue;
          }
          if (cmd === "noindent" || cmd === "centering" || cmd === "raggedright" || cmd === "raggedleft" || cmd === "thispagestyle" || cmd === "pagestyle" || cmd === "label" || cmd === "ref") {
            const opt = cmd.includes("pagestyle") || cmd === "label" || cmd === "ref" ? readBraceGroup(input, pos) : null;
            if (cmd === "ref" && opt) out += `<span class="tex-ref">[${escapeHtml(opt.value)}]</span>`;
            i = opt ? opt.end : pos;
            continue;
          }
          if (cmd === "section" || cmd === "subsection" || cmd === "subsubsection" || cmd === "paragraph") {
            const opt = readBracketGroup(input, pos);
            if (opt) pos = skipWs(input, opt.end);
            const grp = readBraceGroup(input, pos);
            if (grp) {
              const tag = cmd === "section" ? "h2" : cmd === "subsection" ? "h3" : "h4";
              out += `<${tag} class="tex-${cmd}">${renderInline(grp.value)}</${tag}>`;
              i = grp.end;
              continue;
            }
          }
          if (["textbf", "textit", "emph", "underline", "texttt", "textsc", "textrm", "textsf", "textnormal", "mbox", "textup"].includes(cmd)) {
            const grp = readBraceGroup(input, pos);
            if (grp) {
              const inner = renderInline(grp.value);
              if (cmd === "textbf") out += `<strong>${inner}</strong>`;
              else if (cmd === "textit" || cmd === "emph") out += `<em>${inner}</em>`;
              else if (cmd === "underline") out += `<u>${inner}</u>`;
              else if (cmd === "texttt") out += `<code class="tex-tt">${inner}</code>`;
              else if (cmd === "textsc") out += `<span style="font-variant:small-caps">${inner}</span>`;
              else if (cmd === "textsf") out += `<span style="font-family:Inter,system-ui,sans-serif">${inner}</span>`;
              else if (cmd === "textrm") out += `<span style="font-family:Georgia,serif">${inner}</span>`;
              else out += inner;
              i = grp.end;
              continue;
            }
          }
          if (cmd === "href") {
            const u = readBraceGroup(input, pos);
            if (u) {
              const lbl = readBraceGroup(input, skipWs(input, u.end));
              if (lbl) {
                out += `<a class="tex-link" href="${safeUrl(u.value)}" target="_blank" rel="noopener noreferrer">${renderInline(lbl.value)}</a>`;
                i = lbl.end;
                continue;
              }
            }
          }
          if (cmd === "url") {
            const u = readBraceGroup(input, pos);
            if (u) {
              out += `<a class="tex-link" href="${safeUrl(u.value)}" target="_blank" rel="noopener noreferrer">${escapeHtml(u.value)}</a>`;
              i = u.end;
              continue;
            }
          }
          if (cmd === "textcolor") {
            const c = readBraceGroup(input, pos);
            if (c) {
              const t = readBraceGroup(input, skipWs(input, c.end));
              if (t) {
                out += `<span style="color:${resolveColor(c.value, colors)}">${renderInline(t.value)}</span>`;
                i = t.end;
                continue;
              }
            }
          }
          if (cmd === "colorbox") {
            const c = readBraceGroup(input, pos);
            if (c) {
              const t = readBraceGroup(input, skipWs(input, c.end));
              if (t) {
                out += `<span style="background:${resolveColor(c.value, colors)};padding:1px 4px;border-radius:3px">${renderInline(t.value)}</span>`;
                i = t.end;
                continue;
              }
            }
          }
          if (cmd === "color") {
            const c = readBraceGroup(input, pos);
            if (c) {
              out += "";
              i = c.end;
              continue;
            }
          }
          if (cmd === "vspace") {
            if (input[pos] === "*") pos = skipWs(input, pos + 1);
            const g = readBraceGroup(input, pos);
            if (g) {
              const px = cssLengthToPx(g.value);
              out += `<span style="display:block;height:${px}px"></span>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "hspace") {
            if (input[pos] === "*") pos = skipWs(input, pos + 1);
            const g = readBraceGroup(input, pos);
            if (g) {
              const px = cssLengthToPx(g.value);
              out += `<span style="display:inline-block;width:${px}px"></span>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "rule") {
            const lift = readBracketGroup(input, pos);
            if (lift) pos = skipWs(input, lift.end);
            const w = readBraceGroup(input, pos);
            if (w) {
              const h = readBraceGroup(input, skipWs(input, w.end));
              if (h) {
                const heightPx = Math.max(1, Math.min(8, cssLengthToPx(h.value)));
                out += `<hr class="tex-rule" style="height:${heightPx}px" />`;
                i = h.end;
                continue;
              }
            }
          }
          if (cmd === "hrule" || cmd === "hrulefill") {
            out += `<hr class="tex-rule" />`;
            i = pos;
            continue;
          }
          if (cmd === "newpage" || cmd === "clearpage" || cmd === "pagebreak") {
            out += `<div class="tex-page-break"><span>Page Break</span></div>`;
            i = pos;
            continue;
          }
          if (cmd === "hfill") {
            out += `<span class="tex-hfill"></span>`;
            i = pos;
            continue;
          }
          if (cmd === "newline" || cmd === "linebreak") {
            out += "<br/>";
            i = pos;
            continue;
          }
          if (cmd === "quad") {
            out += "&emsp;";
            i = pos;
            continue;
          }
          if (cmd === "qquad") {
            out += "&emsp;&emsp;";
            i = pos;
            continue;
          }
          if (cmd === "LaTeX") {
            out += `<span style="font-variant:small-caps">LaTeX</span>`;
            i = pos;
            continue;
          }
          if (cmd === "TeX") {
            out += `<span style="font-variant:small-caps">TeX</span>`;
            i = pos;
            continue;
          }
          if (cmd === "textbullet") {
            out += "&bull;";
            i = pos;
            continue;
          }
          if (cmd === "textbar") {
            out += "|";
            i = pos;
            continue;
          }
          if (cmd === "textasciitilde") {
            out += "~";
            i = pos;
            continue;
          }
          if (cmd === "textbackslash") {
            out += "\\";
            i = pos;
            continue;
          }
          if (cmd === "opening") {
            const g = readBraceGroup(input, pos);
            if (g) {
              out += `<p class="tex-p">${renderInline(g.value)}</p>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "closing") {
            const g = readBraceGroup(input, pos);
            if (g) {
              out += `<p class="tex-p" style="margin-top:20px">${renderInline(g.value)}</p>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "signature") {
            const g = readBraceGroup(input, pos);
            if (g) {
              out += `<div class="tex-p" style="margin-top:24px;font-weight:600">${renderInline(g.value)}</div>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "cite") {
            const g = readBraceGroup(input, pos);
            if (g) {
              out += `<span class="tex-ref">[${escapeHtml(g.value)}]</span>`;
              i = g.end;
              continue;
            }
          }
          if (cmd === "setstretch" || cmd === "linespread" || cmd === "setlength" || cmd === "addtolength" || cmd === "titleformat" || cmd === "titlespacing" || cmd === "setlist" || cmd === "hypersetup" || cmd === "geometry" || cmd === "usepackage" || cmd === "documentclass") {
            // Skip known layout macros with up to 3 brace/bracket args
            let p = pos;
            for (let k = 0; k < 3; k++) {
              p = skipWs(input, p);
              const br = readBracketGroup(input, p);
              if (br) {
                p = br.end;
                continue;
              }
              const bg = readBraceGroup(input, p);
              if (bg) {
                p = bg.end;
                continue;
              }
              break;
            }
            i = p;
            continue;
          }
          // Unknown switch / zero-arg macro: skip cleanly without dumping raw backslash
          i = pos;
          continue;
        }
      }

      if (ch === "~") {
        out += "&nbsp;";
        i++;
        continue;
      }
      if (ch === "-" && input.slice(i, i + 3) === "---") {
        out += "&mdash;";
        i += 3;
        continue;
      }
      if (ch === "-" && input.slice(i, i + 2) === "--") {
        out += "&ndash;";
        i += 2;
        continue;
      }
      if (ch === "`" && input[i + 1] === "`") {
        out += "&ldquo;";
        i += 2;
        continue;
      }
      if (ch === "'" && input[i + 1] === "'") {
        out += "&rdquo;";
        i += 2;
        continue;
      }

      out += escapeHtml(ch);
      i++;
    }
    return out;
  };

  let html = renderFragment(body);

  // Restore nested block slots, then math and verbatim slots
  let restoreGuard = 0;
  while (/@@OMNI_BLOCK_\d+@@/.test(html) && restoreGuard++ < 15) {
    html = html.replace(/@@OMNI_BLOCK_(\d+)@@/g, (_, idx: string) => blockSlots[Number(idx)] ?? "");
  }
  html = html.replace(/@@OMNI_MATH_(\d+)@@/g, (_, idx: string) => mathSlots[Number(idx)] ?? "");
  html = html.replace(/@@OMNI_VERB_(\d+)@@/g, (_, idx: string) => verbSlots[Number(idx)] ?? "");

  return {
    html,
    title: metaTitle,
    author: metaAuthor,
    date: metaDate,
    fontFamily: wantsSans ? "sans" : "serif",
    isLetter,
    hasDocument,
    paper
  };
}

const SHEET_CSS = `
  .tex-paper {
    background: #ffffff;
    color: #18181b;
    width: 100%;
    max-width: 794px;
    min-height: 920px;
    padding: 58px 64px;
    margin: 0 auto;
    box-shadow: 0 20px 55px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.12);
    border-radius: 4px;
    font-size: 13.5px;
    line-height: 1.58;
    box-sizing: border-box;
    word-wrap: break-word;
  }
  .tex-paper.tex-sans { font-family: Inter, "Segoe UI", system-ui, -apple-system, sans-serif; }
  .tex-paper.tex-serif { font-family: "Georgia", "Cambria", "Times New Roman", serif; }
  .tex-paper .tex-maketitle { text-align: center; margin-bottom: 28px; }
  .tex-paper .tex-doc-title { font-size: 1.8em; font-weight: 700; margin: 0 0 8px; line-height: 1.2; color: #09090b; }
  .tex-paper .tex-doc-author { font-size: 1.05em; margin-bottom: 4px; color: #27272a; }
  .tex-paper .tex-doc-date { font-size: 0.92em; color: #52525b; }
  .tex-paper .tex-section { font-size: 1.2em; font-weight: 700; margin: 22px 0 8px; padding-bottom: 3px; border-bottom: 1px solid #d4d4d8; color: #0f172a; }
  .tex-paper .tex-subsection { font-size: 1.05em; font-weight: 700; margin: 16px 0 6px; color: #1e293b; }
  .tex-paper .tex-subsubsection, .tex-paper .tex-paragraph { font-size: 0.98em; font-weight: 700; margin: 12px 0 4px; color: #334155; }
  .tex-paper .tex-p { margin: 0 0 10px; }
  .tex-paper .tex-list { margin: 8px 0 12px; padding-left: 22px; }
  .tex-paper .tex-list li { margin-bottom: 5px; }
  .tex-paper .tex-center { text-align: center; }
  .tex-paper .tex-left { text-align: left; }
  .tex-paper .tex-right { text-align: right; }
  .tex-paper .tex-quote { margin: 10px 26px; padding-left: 12px; border-left: 2px solid #cbd5e1; color: #334155; }
  .tex-paper .tex-abstract { margin: 14px 28px 20px; font-size: 0.93em; }
  .tex-paper .tex-abstract-title { text-align: center; font-weight: 700; margin-bottom: 6px; }
  .tex-paper .tex-rule { border: 0; height: 1px; background: #cbd5e1; margin: 12px 0; width: 100%; }
  .tex-paper .tex-link { color: #1d4ed8; text-decoration: none; }
  .tex-paper .tex-link:hover { text-decoration: underline; }
  .tex-paper .tex-tt { font-family: "JetBrains Mono", Consolas, monospace; font-size: 0.88em; background: #f4f4f5; padding: 1px 4px; border-radius: 3px; }
  .tex-paper .tex-verbatim { font-family: "JetBrains Mono", Consolas, monospace; font-size: 0.86em; background: #f4f4f5; border: 1px solid #e4e4e7; padding: 10px 12px; border-radius: 4px; overflow-x: auto; white-space: pre; }
  .tex-paper .tex-table-wrap { overflow-x: auto; margin: 12px 0; }
  .tex-paper .tex-table { border-collapse: collapse; width: 100%; font-size: 0.92em; }
  .tex-paper .tex-table th, .tex-paper .tex-table td { border-top: 1px solid #d4d4d8; border-bottom: 1px solid #d4d4d8; padding: 6px 10px; text-align: left; }
  .tex-paper .tex-table th { font-weight: 700; border-top: 2px solid #18181b; border-bottom: 1.5px solid #18181b; }
  .tex-paper .tex-table.tex-table-plain { width: auto; font-size: 1em; }
  .tex-paper .tex-table.tex-table-plain td { border: 0 !important; padding: 1px 0; vertical-align: top; }
  .tex-paper .tex-table.tex-table-plain td + td { padding-left: 16px; }
  .tex-paper .tex-left { text-align: left; margin-bottom: 12px; }
  .tex-paper .tex-ref { color: #3730a3; font-size: 0.9em; }
  .tex-paper .tex-page-break { display: flex; align-items: center; gap: 10px; margin: 22px 0; color: #94a3b8; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; }
  .tex-paper .tex-page-break::before, .tex-paper .tex-page-break::after { content: ""; flex: 1; height: 1px; border-top: 1px dashed #cbd5e1; }
  .tex-paper .tex-hfill { display: inline-block; width: 18px; }
  .tex-paper .katex-display { overflow-x: auto; overflow-y: hidden; padding: 6px 0; }
  .tex-paper .tex-err { color: #b91c1c; font-family: monospace; font-size: 0.9em; }
  @media print {
    body { margin: 0; background: #fff; }
    .tex-paper { box-shadow: none !important; max-width: none !important; margin: 0 !important; padding: 0.7in !important; border-radius: 0 !important; }
  }
`;

export const LatexPreview: React.FC<LatexPreviewProps> = ({ source, title = "document" }) => {
  const [zoom, setZoom] = useState(0.7);
  const [manualZoom, setManualZoom] = useState(false);
  const paperRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (manualZoom) return;
    const el = viewportRef.current;
    if (!el) return;
    const compute = () => {
      const avail = el.clientWidth - 40;
      if (avail > 100) {
        const fit = Math.max(0.45, Math.min(1.0, Number((avail / 794).toFixed(2))));
        setZoom(fit);
      }
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [manualZoom]);

  const rendered = useMemo(() => renderLatexToHtml(source), [source]);

  const handleDownloadTex = () => {
    const safeName = (title || "document").replace(/[^\w.-]+/g, "_").replace(/\.tex$/i, "");
    const blob = new Blob([source], { type: "application/x-tex;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName}.tex`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handlePrintPdf = () => {
    const win = window.open("", "_blank", "width=900,height=1000");
    if (!win) return;
    const katexStyles = Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))
      .map((el) => el.outerHTML)
      .join("\n");
    win.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  ${katexStyles}
  <style>${SHEET_CSS}</style>
</head>
<body style="background:#fff;margin:0;padding:0;">
  <div class="tex-paper ${rendered.fontFamily === "sans" ? "tex-sans" : "tex-serif"}">
    ${rendered.html}
  </div>
  <script>setTimeout(() => { window.print(); }, 250);</script>
</body>
</html>`);
    win.document.close();
  };

  return (
    <div className="h-full flex flex-col bg-[#16171d]">
      <style>{SHEET_CSS}</style>
      {/* Toolbar */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-white/[0.08] bg-[var(--bg-surface)] text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-medium text-[11px] whitespace-nowrap shrink-0">
            <FileText className="w-3 h-3 shrink-0" />
            <span>LaTeX Preview</span>
          </span>
          <span className="text-[11px] text-[var(--text-muted)] uppercase hidden sm:inline">
            {rendered.paper} · {rendered.fontFamily}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => {
              setManualZoom(true);
              setZoom((z) => Math.max(0.45, Number((z - 0.1).toFixed(2))));
            }}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            title="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono text-[var(--text-secondary)] w-10 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => {
              setManualZoom(true);
              setZoom((z) => Math.min(1.5, Number((z + 0.1).toFixed(2))));
            }}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            title="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleDownloadTex}
            className="ml-1 inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] font-medium text-[var(--text-primary)] hover:border-indigo-500/40"
            title="Download .tex source"
          >
            <Download className="w-3 h-3" />
            <span>.tex</span>
          </button>
          <button
            type="button"
            onClick={handlePrintPdf}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium"
            title="Print or Save as PDF"
          >
            <Printer className="w-3 h-3" />
            <span>PDF</span>
          </button>
        </div>
      </div>

      {/* Scrollable paper viewport */}
      <div ref={viewportRef} className="flex-1 overflow-auto p-4 sm:p-5">
        <div
          style={{
            width: `${Math.round(794 * zoom)}px`,
            margin: "0 auto"
          }}
        >
          <div
            ref={paperRef}
            className={`tex-paper ${rendered.fontFamily === "sans" ? "tex-sans" : "tex-serif"}`}
            style={{
              width: "794px",
              transform: `scale(${zoom})`,
              transformOrigin: "top left"
            }}
            dangerouslySetInnerHTML={{ __html: rendered.html }}
          />
        </div>
      </div>

      {/* Subtle footer note */}
      <div className="shrink-0 px-3 py-1.5 border-t border-white/[0.06] bg-[var(--bg-surface)]/90 text-[10px] text-[var(--text-muted)] text-center">
        Client-side typeset preview (KaTeX + LaTeX layout) — no local <code className="font-mono">pdflatex</code> detected. Use <strong>PDF</strong> to print/save or <strong>.tex</strong> to compile in Overleaf/TeX Live.
      </div>
    </div>
  );
};
