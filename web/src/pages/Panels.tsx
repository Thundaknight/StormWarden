import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { fmtTime } from '../format';
import type { Panel } from '../types';
import { useGuildMeta } from '../useGuildMeta';

export function sourceLabel(p: Pick<Panel, 'source' | 'source_url'>): string {
  if (p.source !== 'url') return 'Manual';
  try {
    const u = new URL(p.source_url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname.endsWith('github.com') || u.hostname === 'raw.githubusercontent.com') {
      return `${parts[0]}/${parts[1]} · ${parts[parts.length - 1]}`;
    }
    return u.hostname + u.pathname;
  } catch { return p.source_url; }
}

export default function Panels() {
  const [panels, setPanels] = useState<Panel[]>([]);
  const [checkMinutes, setCheckMinutes] = useState(30);
  const [error, setError] = useState('');
  const { meta } = useGuildMeta();
  const nav = useNavigate();
  const channelName = (id: string) => meta.channels.find((c) => c.id === id)?.name;

  useEffect(() => {
    const load = () => api.listPanels().then((r) => { setPanels(r.panels); setCheckMinutes(r.checkMinutes); }).catch((e) => setError(e.message));
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Panels</h1>
          <span className="muted">Embed messages kept in sync with markdown. URL panels are checked every {checkMinutes} minutes.</span>
        </div>
        <div className="btn-row">
          <Link className="btn" to="/panels/help">Template &amp; help</Link>
          <Link className="btn btn-primary" to="/panels/new">+ New panel</Link>
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="card">
        {panels.length === 0 ? (
          <p className="muted empty-state">
            No panels yet. Point one at a bot's <span className="mono">COMMANDS.md</span> on GitHub and it stays up to date in Discord.
            {' '}<Link to="/panels/help">See the template</Link>.
          </p>
        ) : (
          <table className="table">
            <thead><tr><th>Panel</th><th>Channel</th><th>Source</th><th>Status</th><th>Content changed</th><th /></tr></thead>
            <tbody>
              {panels.map((p) => (
                <tr key={p.id} className="row-clickable" onClick={() => nav(`/panels/${p.id}`)}>
                  <td><strong>{p.name}</strong>{!p.enabled && <span className="muted"> (disabled)</span>}</td>
                  <td className="muted">#{channelName(p.channel_id) || p.channel_id}</td>
                  <td className={p.source === 'url' ? 'mono' : 'muted'}>{sourceLabel(p)}</td>
                  <td>
                    {p.last_error ? <span className="pill-bad" title={p.last_error}>⚠ error</span>
                      : !p.enabled ? <span className="muted">—</span>
                        : p.posted ? <span className="pill-ok">posted</span> : <span className="muted">not posted</span>}
                  </td>
                  <td className="muted">{fmtTime(p.content_updated_at)}</td>
                  <td className="table-actions">
                    {p.jump_url && <a className="btn btn-small" href={p.jump_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Open in Discord</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
