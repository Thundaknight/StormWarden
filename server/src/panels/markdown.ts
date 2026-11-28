/**
 * Markdown → Discord embeds for panels. Pure functions (no Discord client), so the web preview
 * and the real post use the exact same output.
 *
 * Layout rules:
 *  - A lone top heading (e.g. `# Bot: Commands`) is the first embed's title; text before the
 *    first section goes in that embed.
 *  - Each heading at the next level present (`##`, or `###` if there are no `##`) starts a new
 *    embed titled with the heading. Deeper headings stay in the text (`####`+ become bold).
 *  - Tables become bullet lists (Discord can't render tables).
 *  - Hard-wrapped paragraphs are re-joined (Discord shows every newline).
 *  - Relative links resolve against the source file's URL; images become links.
 */

export interface PanelEmbed {
  title?: string;
  url?: string;
  description?: string;
  color: number;
  footer?: { text: string };
  timestamp?: string;
}

export interface RenderOptions {
  name: string;
  color: number;
  footer: string;
  /** Human-facing URL of the source file (github.com/…/blob/…). Base for relative links, title link. */
  viewUrl?: string;
  /** ISO time the content last changed, shown as the embed timestamp. */
  updatedAt?: string;
}

export interface RenderResult {
  messages: PanelEmbed[][];
  warnings: string[];
  error?: string;
  chars: number;
}

export const LIMITS = { description: 4000, title: 256, footer: 2048, message: 6000, embedsPerMessage: 10, messages: 10 };

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_RE = /^\s*([-*+]|\d+[.)])\s+/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const HTML_TAG_RE = /<\/?(br|div|p|span|img|details|summary|table|tr|td|th|a|b|i|u|sup|sub|kbd|center|hr)\b[^>]*>/i;

/** Applies fn to the parts of a line that aren't inline code spans. */
function mapOutsideCode(line: string, fn: (s: string) => string): string {
  return line.split(/(`+[^`]*`+)/).map((part, i) => (i % 2 === 1 ? part : fn(part))).join('');
}

function resolveHref(href: string, base: string | undefined, w: Set<string>): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  if (!base) {
    w.add('Relative links can only be resolved for URL panels; use full https:// links in manual panels.');
    return href;
  }
  try { return new URL(href, base).toString(); } catch { return href; }
}

function rewriteLinks(line: string, base: string | undefined, w: Set<string>, counts: { images: number }): string {
  return mapOutsideCode(line, (s) => s
    .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_m, alt: string, href: string) => {
      counts.images++;
      return `[🖼️ ${alt.trim() || 'image'}](${resolveHref(href, base, w)})`;
    })
    .replace(/(?<!!)\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_m, text: string, href: string) =>
      `[${text}](${resolveHref(href, base, w)})`));
}

/** Splits a table row on unescaped pipes outside code spans. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * `| Command | Who | What it does |` rows → `- `/cmd` — what it does *(Who: Admin)*`.
 * First column leads, last column is the description, middle columns become labelled notes.
 */
function tableRowToBullet(cells: string[], headers: string[]): string {
  const [lead = '', ...rest] = cells;
  const leadFmt = !lead || /^(`|\*\*)/.test(lead) ? lead : `**${lead}**`;
  if (!rest.length) return `- ${leadFmt}`;
  const last = rest[rest.length - 1];
  const middle = rest.slice(0, -1)
    .map((c, j) => (c ? (headers[j + 1] ? `${headers[j + 1]}: ${c}` : c) : ''))
    .filter(Boolean);
  let out = `- ${leadFmt}`;
  if (last) out += ` — ${last}`;
  if (middle.length) {
    const note = middle.join(' · ');
    out += /[*_]/.test(note) ? ` (${note})` : ` *(${note})*`;
  }
  return out;
}

/** Cleans markdown into Discord-friendly lines (no splitting yet). */
export function normalize(md: string, base: string | undefined, warnings: Set<string>): string[] {
  let text = md.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  text = text.replace(/^---\n[\s\S]*?\n---\n/, ''); // YAML front matter
  const lines = text.split('\n');
  const out: string[] = [];
  const counts = { images: 0, tables: 0 };
  let fence: string | null = null;
  let inComment = false;
  let joinable = false; // can the next plain line be appended to the last output line?

  const pushBlank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); joinable = false; };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (fence) {
      out.push(line);
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }

    // HTML comments (may span lines)
    if (inComment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      line = line.slice(end + 3);
      inComment = false;
      if (!line.trim()) continue;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const open = line.indexOf('<!--');
    if (open >= 0) { inComment = true; line = line.slice(0, open); if (!line.trim()) continue; }

    const fm = line.match(FENCE_RE);
    if (fm) {
      out.push(line.trimStart());
      fence = fm[1][0].repeat(fm[1].length);
      joinable = false;
      continue;
    }

    if (!line.trim()) { pushBlank(); continue; }

    // Table: a row followed by a separator line.
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const headers = splitRow(line);
      pushBlank();
      i += 2;
      for (; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) {
        out.push(rewriteLinks(tableRowToBullet(splitRow(lines[i]), headers), base, warnings, counts));
      }
      i--;
      counts.tables++;
      pushBlank();
      continue;
    }

    if (HR_RE.test(line)) { pushBlank(); continue; }

    if (HTML_TAG_RE.test(mapOutsideCode(line, (s) => s.replace(/`/g, '')))) {
      warnings.add('HTML tags (like <br> or <details>) show as plain text in Discord.');
    }
    line = rewriteLinks(line, base, warnings, counts);

    const isHeading = HEADING_RE.test(line);
    const isList = LIST_RE.test(line);
    const isQuote = /^\s*>/.test(line);

    if (isHeading) { pushBlank(); out.push(line.trim()); out.push(''); continue; }

    // Trailing whitespace is kept until the end so a markdown hard break (two spaces or \) survives.
    if (!isList && !isQuote && joinable && out.length) {
      const prev = out[out.length - 1];
      if (/( {2,}|\\)$/.test(prev)) {
        out[out.length - 1] = prev.replace(/\s*\\?$/, '');
        out.push(line.trimStart());
      } else {
        out[out.length - 1] = `${prev.trimEnd()} ${line.trimStart()}`;
      }
      continue;
    }

    out.push(isList || isQuote ? line : line.trimStart());
    joinable = !isQuote;
  }
  let inFence = false;
  for (let j = 0; j < out.length; j++) {
    if (FENCE_RE.test(out[j])) inFence = !inFence;
    else if (!inFence) out[j] = out[j].replace(/( {2,}|\\)$/, '').trimEnd();
  }

  if (fence) out.push(fence); // close an unterminated fence so it doesn't swallow later embeds
  if (counts.tables) warnings.add(`${counts.tables} table${counts.tables === 1 ? '' : 's'} converted to bullet lists (Discord can't show tables).`);
  if (counts.images) warnings.add(`${counts.images} image${counts.images === 1 ? '' : 's'} shown as links (embed text can't show images).`);
  return out;
}

interface Section { title?: string; body: string[] }

function plainTitle(t: string): string {
  return t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').slice(0, LIMITS.title);
}

function toSections(lines: string[], name: string, warnings: Set<string>): Section[] {
  const headings: Array<{ idx: number; level: number }> = [];
  let fence = false;
  lines.forEach((l, idx) => {
    if (FENCE_RE.test(l)) fence = !fence;
    else if (!fence) {
      const m = l.match(HEADING_RE);
      if (m) headings.push({ idx, level: m[1].length });
    }
  });

  let docTitleIdx = -1;
  let sectionLevel = 0;
  if (headings.length) {
    const top = Math.min(...headings.map((h) => h.level));
    const tops = headings.filter((h) => h.level === top);
    if (tops.length === 1 && tops[0] === headings[0] && headings.length > 1) {
      docTitleIdx = headings[0].idx;
      sectionLevel = Math.min(...headings.slice(1).map((h) => h.level));
    } else {
      sectionLevel = top;
    }
  }

  const sections: Section[] = [{ title: undefined, body: [] }];
  let deep = false;
  lines.forEach((l, idx) => {
    const h = headings.find((x) => x.idx === idx);
    if (!h) { sections[sections.length - 1].body.push(l); return; }
    const text = l.match(HEADING_RE)![2];
    if (idx === docTitleIdx) { sections[0].title = plainTitle(text); return; }
    if (h.level === sectionLevel) { sections.push({ title: plainTitle(text), body: [] }); return; }
    // Deeper heading inside a section: keep if Discord can render it, else bold.
    if (h.level > 3) deep = true;
    sections[sections.length - 1].body.push(h.level <= 3 ? `${'#'.repeat(h.level)} ${text}` : `**${text}**`);
  });
  if (deep) warnings.add('Headings below ### are shown as bold text.');

  // Intro with no doc title gets the panel name; drop it if it's empty.
  const first = sections[0];
  if (!first.title && first.body.some((l) => l.trim())) first.title = plainTitle(name);
  return sections
    .map((s) => ({ title: s.title, body: trimBlank(s.body) }))
    .filter((s) => s.title || s.body.length);
}

function trimBlank(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) if (l.trim() || (out.length && out[out.length - 1].trim())) out.push(l.trimEnd());
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

/** Splits a section body into ≤ max chunks at paragraph/line breaks, never inside a code fence. */
export function chunkBody(lines: string[], max = LIMITS.description): string[] {
  // Blocks: fenced code blocks whole; otherwise blank-line separated groups.
  const blocks: Array<{ text: string; fence?: string }> = [];
  let cur: string[] = [];
  let fence: string | null = null;
  const flush = () => { if (cur.length) blocks.push({ text: cur.join('\n') }); cur = []; };
  for (const l of lines) {
    if (fence) {
      cur.push(l);
      if (l.trim().startsWith(fence)) { blocks.push({ text: cur.join('\n'), fence: cur[0] }); cur = []; fence = null; }
      continue;
    }
    const fm = l.match(FENCE_RE);
    if (fm) { flush(); cur = [l]; fence = fm[1]; continue; }
    if (!l.trim()) { flush(); continue; }
    cur.push(l);
  }
  if (fence && cur.length) blocks.push({ text: cur.join('\n'), fence: cur[0] });
  else flush();

  // Break oversized blocks into pieces that each fit.
  const pieces: string[] = [];
  for (const b of blocks) {
    if (b.text.length <= max) { pieces.push(b.text); continue; }
    const inner = b.fence ? b.text.split('\n').slice(1, -1) : b.text.split('\n');
    const wrap = (ls: string[]) => (b.fence ? [b.fence, ...ls, b.fence.trim().match(FENCE_RE)![1]].join('\n') : ls.join('\n'));
    const budget = max - (b.fence ? b.fence.length + 8 : 0);
    let acc: string[] = [];
    let len = 0;
    for (let line of inner) {
      while (line.length > budget) { // a single enormous line: hard cut
        if (acc.length) { pieces.push(wrap(acc)); acc = []; len = 0; }
        pieces.push(wrap([line.slice(0, budget)]));
        line = line.slice(budget);
      }
      if (len + line.length + 1 > budget && acc.length) { pieces.push(wrap(acc)); acc = []; len = 0; }
      acc.push(line);
      len += line.length + 1;
    }
    if (acc.length) pieces.push(wrap(acc));
  }

  // Pack pieces into chunks.
  const chunks: string[] = [];
  let chunk = '';
  for (const p of pieces) {
    if (!chunk) chunk = p;
    else if (chunk.length + 2 + p.length <= max) chunk += '\n\n' + p;
    else { chunks.push(chunk); chunk = p; }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function embedChars(e: PanelEmbed): number {
  return (e.title?.length || 0) + (e.description?.length || 0) + (e.footer?.text.length || 0);
}

/** Short "github.com/owner/repo/path" label for the default footer. */
function sourceLabel(viewUrl: string): string {
  try {
    const u = new URL(viewUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname === 'github.com' && parts.length >= 5 && parts[2] === 'blob') {
      return `${parts[0]}/${parts[1]} · ${parts.slice(4).join('/')}`;
    }
    return `${u.hostname}${u.pathname}`;
  } catch { return viewUrl; }
}

export function renderPanel(markdown: string, opts: RenderOptions): RenderResult {
  const warnings = new Set<string>();
  if (!markdown.trim()) return { messages: [], warnings: [], error: 'The panel has no content.', chars: 0 };

  const sections = toSections(normalize(markdown, opts.viewUrl, warnings), opts.name, warnings);
  const embeds: PanelEmbed[] = [];
  for (const s of sections) {
    const chunks = s.body.length ? chunkBody(s.body) : [''];
    chunks.forEach((c, i) => {
      const e: PanelEmbed = { color: opts.color };
      if (i === 0 && s.title) e.title = s.title;
      if (c) e.description = c;
      if (e.title || e.description) embeds.push(e);
    });
  }
  if (!embeds.length) return { messages: [], warnings: [...warnings], error: 'Nothing to post after cleanup.', chars: 0 };

  if (opts.viewUrl && embeds[0].title) embeds[0].url = opts.viewUrl;
  const last = embeds[embeds.length - 1];
  const footer = (opts.footer.trim() || (opts.viewUrl ? sourceLabel(opts.viewUrl) : '')).slice(0, LIMITS.footer);
  if (footer) last.footer = { text: footer };
  if (opts.updatedAt) last.timestamp = opts.updatedAt;

  const messages: PanelEmbed[][] = [];
  let msg: PanelEmbed[] = [];
  let size = 0;
  for (const e of embeds) {
    const n = embedChars(e);
    if (msg.length && (msg.length >= LIMITS.embedsPerMessage || size + n > LIMITS.message)) {
      messages.push(msg); msg = []; size = 0;
    }
    msg.push(e);
    size += n;
  }
  if (msg.length) messages.push(msg);

  const chars = embeds.reduce((n, e) => n + embedChars(e), 0);
  if (messages.length > LIMITS.messages) {
    return { messages, warnings: [...warnings], chars,
      error: `Too long: this needs ${messages.length} messages (max ${LIMITS.messages}). Split it into several panels.` };
  }
  return { messages, warnings: [...warnings], chars };
}
