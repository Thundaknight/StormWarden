import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import EmbedPreview from '../components/EmbedPreview';
import { fmtTime } from '../format';
import { PANEL_TEMPLATE } from '../panelTemplate';
import type { Panel, PanelRender, PanelSyncResult } from '../types';
import { useGuildMeta } from '../useGuildMeta';

const hex = (n: number) => '#' + n.toString(16).padStart(6, '0');

interface Form {
  name: string; channel_id: string; source: 'manual' | 'url'; source_url: string; content: string;
  color: string; footer: string; enabled: boolean;
}

export default function PanelEditor() {
  const { id } = useParams();
  const isNew = id === 'new';
  const panelId = isNew ? 0 : parseInt(id || '0', 10);
  const nav = useNavigate();
  const [params] = useSearchParams();
  const { meta } = useGuildMeta();
  const channels = meta.channels.filter((c) => c.type !== 'forum');

  const [form, setForm] = useState<Form>({
    name: '', channel_id: '', source: 'url', source_url: '', content: params.get('template') ? PANEL_TEMPLATE : '',
    color: '#3aa8ff', footer: '', enabled: true,
  });
  const [panel, setPanel] = useState<Panel | null>(null);
  const [render, setRender] = useState<PanelRender | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (params.get('template')) setForm((f) => ({ ...f, source: 'manual' }));
    if (isNew) return;
    api.getPanel(panelId).then((r) => {
      const p = r.panel;
      setPanel(p);
      setRender(r.render);
      setForm({
        name: p.name, channel_id: p.channel_id, source: p.source, source_url: p.source_url, content: p.content || '',
        color: hex(p.color), footer: p.footer, enabled: !!p.enabled,
      });
    }).catch((e) => setError(e.message));
  }, [isNew, panelId]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const payload = () => ({ ...form, color: parseInt(form.color.slice(1), 16), enabled: form.enabled ? 1 : 0 });

  // Manual panels: live preview (debounced). URL panels: preview on demand (it fetches the file).
  useEffect(() => {
    if (form.source !== 'manual') return;
    if (!form.content.trim()) { setRender(null); return; }
    const t = setTimeout(() => { void preview(); }, 500);
    return () => clearTimeout(t);
  }, [form.source, form.content, form.name, form.color, form.footer]); // eslint-disable-line react-hooks/exhaustive-deps

  const preview = async () => {
    setPreviewError('');
    if (form.source === 'url' && !form.source_url.trim()) return setPreviewError('Paste a link first.');
    setPreviewing(true);
    try {
      const r = await api.previewPanel(payload() as any);
      setRender(r.render);
    } catch (e: any) {
      setPreviewError(e.message);
    } finally {
      setPreviewing(false);
    }
  };

  const describeSync = (s: PanelSyncResult, p: Panel) =>
    !p.enabled ? 'Saved. The panel is disabled, so it isn\'t in Discord.'
      : s.error ? '' : s.posted ? 'Saved and updated in Discord.' : 'Saved. Discord was already up to date.';

  const apply = (r: { panel: Panel; sync: PanelSyncResult }, okText?: string) => {
    setPanel(r.panel);
    if (r.panel.content !== undefined) setForm((f) => ({ ...f, content: r.panel.content || '', source: r.panel.source, source_url: r.panel.source_url }));
    setError(r.sync.error ? `Saved, but: ${r.sync.error}` : '');
    setNotice(r.sync.error ? '' : okText || describeSync(r.sync, r.panel));
    api.getPanel(r.panel.id).then((x) => setRender(x.render)).catch(() => {});
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setError(''); setNotice(''); setBusy(label);
    try { await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(''); }
  };

  const save = () => run('save', async () => {
    const r = isNew ? await api.createPanel(payload() as any) : await api.updatePanel(panelId, payload() as any);
    apply(r);
    if (isNew) nav(`/panels/${r.panel.id}`, { replace: true });
  });
  const refresh = () => run('refresh', async () => {
    const r = await api.refreshPanel(panelId);
    apply(r, r.sync.posted ? 'Fetched — Discord updated.' : 'Fetched — no changes.');
  });
  const repost = () => run('repost', async () => apply(await api.repostPanel(panelId), 'Reposted.'));
  const detach = () => {
    if (!confirm('Turn this into a manual panel? It keeps the current content and stops checking the link.')) return;
    run('detach', async () => apply(await api.detachPanel(panelId), 'Detached — this is now a manual panel.'));
  };
  const remove = async () => {
    if (!confirm(`Delete "${form.name}"? Its messages are removed from Discord.`)) return;
    await api.deletePanel(panelId);
    nav('/panels');
  };

  const dirty = panel && (
    panel.name !== form.name || panel.channel_id !== form.channel_id || panel.source !== form.source
    || panel.source_url !== form.source_url || panel.footer !== form.footer || hex(panel.color) !== form.color
    || !!panel.enabled !== form.enabled || (form.source === 'manual' && (panel.content || '') !== form.content));

  return (
    <div>
      <Link className="back-link" to="/panels">← Panels</Link>
      <div className="page-head">
        <h1>{isNew ? 'New panel' : form.name || 'Panel'}</h1>
        <div className="btn-row">
          {!isNew && <button className="btn btn-danger-outline" onClick={remove} disabled={!!busy}>Delete</button>}
          <button className="btn btn-primary" onClick={save} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-ok">{notice}</div>}

      <div className="two-col panel-cols">
        <div>
          <div className="card">
            <div className="form-grid">
              <label>Name
                <input value={form.name} maxLength={80} placeholder="Frostgate commands" onChange={(e) => set('name', e.target.value)} />
                <span className="hint">Used as the first embed's title if the file has no <span className="mono"># heading</span>.</span>
              </label>
              <label>Channel
                <select value={form.channel_id} onChange={(e) => set('channel_id', e.target.value)}>
                  <option value="">{channels.length ? 'Pick a channel…' : 'Start the Discord bot first'}</option>
                  {channels.map((c) => <option key={c.id} value={c.id}>#{c.name}</option>)}
                </select>
                <span className="hint">A channel only StormWarden posts in works best: if a panel grows, new messages are added at the bottom.</span>
              </label>
              <div className="span-2">
                <span className="picker-label">Content</span>
                <div className="chip-list" style={{ margin: '6px 0 10px' }}>
                  <button type="button" className={`chip${form.source === 'url' ? ' chip-on' : ''}`} onClick={() => set('source', 'url')}>From a link (auto-updates)</button>
                  <button type="button" className={`chip${form.source === 'manual' ? ' chip-on' : ''}`} onClick={() => set('source', 'manual')}>Type it in</button>
                </div>
              </div>
              {form.source === 'url' ? (
                <label className="span-2">Markdown file on GitHub
                  <div className="grant-add-row">
                    <input className="mono" value={form.source_url} placeholder="https://github.com/Thundaknight/communityrolemanager/blob/main/COMMANDS.md"
                      onChange={(e) => set('source_url', e.target.value)} />
                    <button type="button" className="btn" onClick={preview} disabled={previewing}>{previewing ? 'Fetching…' : 'Fetch preview'}</button>
                  </div>
                  <span className="hint">
                    Public files only: a <span className="mono">github.com/…/blob/…</span> link or its Raw link. Checked every 30 minutes;
                    GitHub caches raw files for about 5 minutes, so a fresh push can take a little longer to show.
                    For a private repo, use <em>Type it in</em>.
                  </span>
                </label>
              ) : (
                <label className="span-2">Markdown
                  <textarea className="code-editor" rows={18} spellCheck={false} value={form.content}
                    placeholder="# My Bot: Commands" onChange={(e) => set('content', e.target.value)} />
                  <span className="hint">Need a starting point? <Link to="/panels/help">Template &amp; help</Link>.</span>
                </label>
              )}
              <label>Embed colour
                <input type="color" value={form.color} onChange={(e) => set('color', e.target.value)} style={{ height: 40, padding: 4 }} />
              </label>
              <label>Footer (optional)
                <input value={form.footer} maxLength={200} placeholder={form.source === 'url' ? 'Default: repo · file name' : ''}
                  onChange={(e) => set('footer', e.target.value)} />
              </label>
              <label className="checkbox-label span-2">
                <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Enabled (posted in Discord; unticking removes the messages)
              </label>
            </div>
          </div>

          {panel && (
            <div className="card">
              <div className="card-head-row">
                <h2 style={{ margin: 0 }}>In Discord</h2>
                <div className="btn-row">
                  {panel.source === 'url' && <button className="btn btn-small" onClick={refresh} disabled={!!busy || !!dirty}>{busy === 'refresh' ? 'Checking…' : 'Refresh now'}</button>}
                  <button className="btn btn-small" onClick={repost} disabled={!!busy || !!dirty || !panel.enabled}>{busy === 'repost' ? 'Reposting…' : 'Repost'}</button>
                  {panel.source === 'url' && <button className="btn btn-small" onClick={detach} disabled={!!busy || !!dirty}>Detach</button>}
                </div>
              </div>
              {dirty && <p className="hint" style={{ marginTop: 0 }}>Save your changes to use these.</p>}
              {panel.last_error && <div className="alert alert-error">{panel.last_error}{panel.fail_count > 1 ? ` (${panel.fail_count} checks in a row)` : ''}</div>}
              <table className="table">
                <tbody>
                  <tr><td className="muted">Status</td><td>
                    {!panel.enabled ? 'Disabled' : panel.posted ? <>Posted as {panel.message_count} message{panel.message_count === 1 ? '' : 's'}{panel.jump_url && <> · <a href={panel.jump_url} target="_blank" rel="noreferrer">open in Discord</a></>}</> : 'Not posted yet'}
                  </td></tr>
                  {panel.source === 'url' && <tr><td className="muted">Source</td><td><a className="mono break-all" href={panel.view_url} target="_blank" rel="noreferrer">{panel.view_url}</a></td></tr>}
                  <tr><td className="muted">Content last changed</td><td>{fmtTime(panel.content_updated_at)}</td></tr>
                  <tr><td className="muted">Last checked</td><td>{fmtTime(panel.last_checked_at)}</td></tr>
                  <tr><td className="muted">Last posted/edited</td><td>{fmtTime(panel.last_posted_at)}</td></tr>
                </tbody>
              </table>
              <p className="hint">
                <strong>Repost</strong> deletes and re-sends the messages (e.g. to move the panel to the bottom).
                {panel.source === 'url' && <> <strong>Detach</strong> turns this into a manual panel with the current content.</>}
              </p>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-head-row">
            <h2 style={{ margin: 0 }}>Preview</h2>
            {render && !render.error && (
              <span className="muted">{render.messages.length} message{render.messages.length === 1 ? '' : 's'} · {render.messages.flat().length} embeds · {render.chars.toLocaleString()} chars</span>
            )}
          </div>
          {previewError && <div className="alert alert-error">{previewError}</div>}
          {render?.error && <div className="alert alert-error">{render.error}</div>}
          {render?.warnings.map((w) => <div key={w} className="alert alert-warn">{w}</div>)}
          {render && render.messages.length > 0
            ? <EmbedPreview messages={render.messages} />
            : <p className="muted">{form.source === 'url' ? 'Paste a link and click Fetch preview.' : 'Start typing to see the preview.'}</p>}
          {form.source === 'url' && panel && dirty && <p className="hint">This preview may be out of date; click Fetch preview.</p>}
        </div>
      </div>
    </div>
  );
}
