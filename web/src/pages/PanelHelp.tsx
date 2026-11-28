import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PANEL_TEMPLATE } from '../panelTemplate';

export default function PanelHelp() {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(PANEL_TEMPLATE).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([PANEL_TEMPLATE], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'COMMANDS.md'; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <Link className="back-link" to="/panels">← Panels</Link>
      <div className="page-head">
        <div>
          <h1>Panel template &amp; help</h1>
          <span className="muted">Write one <span className="mono">COMMANDS.md</span> per bot, commit it to its repo, and point a panel at it.</span>
        </div>
      </div>

      <div className="two-col">
        <div className="card">
          <div className="card-head-row">
            <h2 style={{ margin: 0 }}>Template: COMMANDS.md</h2>
            <div className="btn-row">
              <button className="btn btn-small" onClick={copy}>{copied ? 'Copied ✓' : 'Copy'}</button>
              <button className="btn btn-small" onClick={download}>Download</button>
              <Link className="btn btn-small btn-primary" to="/panels/new?template=1">Use in a manual panel</Link>
            </div>
          </div>
          <pre className="console console-tall" style={{ whiteSpace: 'pre-wrap' }}>{PANEL_TEMPLATE}</pre>
          <p className="hint">Based on the Arctic Academy Role Manager's command reference.</p>
        </div>

        <div className="card">
          <h2>How a file becomes embeds</h2>
          <ul className="help-list">
            <li><strong>The first <span className="mono">#</span> heading</strong> is the first embed's title (it links to the file). The text under it, before the first section, goes in that embed.</li>
            <li><strong>Each section heading</strong> (<span className="mono">##</span>, or <span className="mono">###</span> if you don't use <span className="mono">##</span>) starts a new embed with that heading as its title. Smaller headings stay inside the embed; <span className="mono">####</span> and below become bold text.</li>
            <li><strong>Tables become bullet lists</strong>, because Discord can't show tables. The first column leads, the last column is the description, and middle columns (like <em>Who</em>) are added in brackets: <span className="mono">- `/cmd` — What it does (Who: Admin)</span>.</li>
            <li><strong>Line breaks inside a paragraph are joined</strong>, so hard-wrapped text reads normally. End a line with two spaces to force a break.</li>
            <li><strong>Relative links</strong> (like <span className="mono">BOT_GUIDE.md#permissions</span>) point to the file next to it on GitHub. Images become links. HTML and comments are removed or shown as text.</li>
            <li><strong>Mentions never ping.</strong> <span className="mono">@everyone</span> or role mentions in a file are shown but never notify anyone.</li>
          </ul>

          <h2>Size limits</h2>
          <ul className="help-list">
            <li>One embed holds about 4,000 characters; a longer section continues in an untitled embed below it, split at a paragraph or list item, never inside a code block.</li>
            <li>A message holds up to 10 embeds and 6,000 characters, so long files use several messages (max 10). Keep each section under ~4,000 characters for the tidiest result.</li>
          </ul>

          <h2>Updating</h2>
          <ul className="help-list">
            <li>URL panels are checked every 30 minutes and the messages are edited only when the file changed. <strong>Refresh now</strong> on the panel checks right away.</li>
            <li>GitHub caches raw files for about 5 minutes after a push.</li>
            <li>If a check fails, the last good version stays posted. After 3 failures in a row the log channel gets one ping.</li>
            <li>If someone deletes a panel message, it's posted again at the next check.</li>
            <li>Private repo? Use a manual panel and paste the file in. <strong>Detach</strong> turns a URL panel into a manual one.</li>
          </ul>

          <h2>Writing tips</h2>
          <ul className="help-list">
            <li>Wrap command names and options in backticks: <span className="mono">`/guild add game name [role]`</span>.</li>
            <li>Mark optional options with <span className="mono">[brackets]</span> and say so once near the top.</li>
            <li>Keep a <span className="mono">_Last updated: YYYY-MM-DD_</span> line, and update the file in the same commit as the code change.</li>
            <li>Use full <span className="mono">https://</span> links in manual panels; relative links only work for URL panels.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
