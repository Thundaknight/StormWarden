import type { PanelEmbed } from '../types';

/**
 * Approximate Discord rendering of panel embeds. The text is HTML-escaped first, then a small
 * subset of Discord markdown is turned into tags, so nothing from a fetched file can inject HTML.
 */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(raw: string): string {
  const codes: string[] = [];
  let s = raw.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _t, code: string) => {
    codes.push(`<code>${esc(code.trim())}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, t, u) => `<a href="${u}" target="_blank" rel="noreferrer">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?![_\w])/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => codes[Number(i)]);
}

export function discordMarkdown(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})(\S*)/);
    if (fence) {
      closeList();
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      out.push(`<pre class="dc-pre"><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) { closeList(); out.push(`<div class="dc-h dc-h${h[1].length}">${inline(h[2])}</div>`); continue; }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      const kind = /\d/.test(li[2]) ? 'ol' : 'ul';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li${li[1].length >= 2 ? ' class="dc-nested"' : ''}>${inline(li[3])}</li>`);
      continue;
    }
    closeList();
    const q = line.match(/^>\s?(.*)$/);
    if (q) { out.push(`<div class="dc-quote">${inline(q[1])}</div>`); continue; }
    out.push(line.trim() ? `<div>${inline(line)}</div>` : '<div class="dc-gap"></div>');
  }
  closeList();
  return out.join('');
}

const hex = (n: number) => '#' + n.toString(16).padStart(6, '0');

export default function EmbedPreview({ messages }: { messages: PanelEmbed[][] }) {
  return (
    <div className="dc-preview">
      {messages.map((m, mi) => (
        <div key={mi} className="dc-message">
          <div className="dc-msg-head">
            <img className="dc-avatar" src="/favicon.svg" alt="" />
            <span className="dc-author">StormWarden</span><span className="dc-bot">APP</span>
            <span className="muted dc-msg-num">message {mi + 1} of {messages.length}</span>
          </div>
          {m.map((e, ei) => (
            <div key={ei} className="dc-embed" style={{ borderLeftColor: hex(e.color) }}>
              {e.title && (
                <div className="dc-title">
                  {e.url
                    ? <a href={e.url} target="_blank" rel="noreferrer" dangerouslySetInnerHTML={{ __html: inline(e.title) }} />
                    : <span dangerouslySetInnerHTML={{ __html: inline(e.title) }} />}
                </div>
              )}
              {e.description && <div className="dc-desc" dangerouslySetInnerHTML={{ __html: discordMarkdown(e.description) }} />}
              {(e.footer || e.timestamp) && (
                <div className="dc-footer">
                  {e.footer?.text}{e.footer && e.timestamp ? ' • ' : ''}{e.timestamp ? new Date(e.timestamp).toLocaleString() : ''}
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
