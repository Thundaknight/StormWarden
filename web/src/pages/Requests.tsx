import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import GrantEditor from '../components/GrantEditor';
import Modal from '../components/Modal';
import type {
  FeatureRequest, KanbanInfo, ManagedContainer, ProjectMap, RequestStatus, Settings, SubjectRef, VikunjaLabel, VikunjaProject,
} from '../types';
import { useGuildMeta } from '../useGuildMeta';
import { fmtTime } from '../format';

const STATUSES: Array<{ key: RequestStatus; label: string; emoji: string; match: RegExp }> = [
  { key: 'todo', label: 'To do', emoji: '📋', match: /^to[\s-]?do$|^backlog$|^open$/i },
  { key: 'doing', label: 'Doing', emoji: '🔨', match: /^doing$|in[\s-]?progress|^working/i },
  { key: 'done', label: 'Done', emoji: '✅', match: /^done$|^complete/i },
  { key: 'not_possible', label: 'Not Possible', emoji: '❌', match: /not[\s-]?possible|won'?t|rejected|declined/i },
];

/** Fills unset statuses from column names (and the view's default / done columns), never reusing a column. */
function prefillStatusBuckets(current: ProjectMap['status_buckets'], k: KanbanInfo): ProjectMap['status_buckets'] {
  const out = { ...current };
  const used = new Set(Object.values(out));
  for (const s of STATUSES) {
    if (out[s.key]) continue;
    let id = k.buckets.find((b) => s.match.test(b.title.trim()) && !used.has(b.id))?.id;
    if (!id && s.key === 'todo' && k.view?.default_bucket_id && !used.has(k.view.default_bucket_id)) id = k.view.default_bucket_id;
    if (!id && s.key === 'done' && k.view?.done_bucket_id && !used.has(k.view.done_bucket_id)) id = k.view.done_bucket_id;
    if (id) { out[s.key] = id; used.add(id); }
  }
  return out;
}

export default function Requests() {
  const { meta } = useGuildMeta();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [sync, setSync] = useState(true);
  const [maps, setMaps] = useState<ProjectMap[]>([]);
  const [vprojects, setVprojects] = useState<VikunjaProject[]>([]);
  const [requests, setRequests] = useState<FeatureRequest[]>([]);
  const [containers, setContainers] = useState<ManagedContainer[]>([]);
  const [labels, setLabels] = useState<VikunjaLabel[]>([]);
  const [editing, setEditing] = useState<Partial<ProjectMap> | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(() => {
    api.getSettings().then((r) => { setSettings(r.settings); setUrl(r.settings.vikunja_url); setSync(r.settings.vikunja_sync_enabled); });
    api.listProjectMaps().then((r) => setMaps(r.projects));
    api.listRequests().then((r) => setRequests(r.requests));
    api.vikunjaProjects().then((r) => setVprojects(r.projects)).catch(() => setVprojects([]));
    api.vikunjaLabels().then((r) => setLabels(r.labels)).catch(() => setLabels([]));
    api.listContainers().then((r) => setContainers(r.containers)).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const saveConn = async () => {
    setMsg(null);
    try {
      await api.saveSettings({ vikunja_url: url, vikunja_token: token, vikunja_sync_enabled: sync });
      setToken('');
      const t = await api.testVikunja();
      setMsg({ kind: 'ok', text: `Connected — ${t.projectCount} projects visible.` });
      load();
    } catch (e: any) { setMsg({ kind: 'error', text: e.message }); }
  };

  const syncNow = async () => {
    try {
      const r = await api.syncRequests();
      setMsg({ kind: 'ok', text: `Checked ${r.checked} open requests: ${r.posted} comments posted to Discord, ${r.closed} closed, ${r.reopened} reopened.` });
      load();
    } catch (e: any) { setMsg({ kind: 'error', text: e.message }); }
  };

  const channelName = (id: string) => meta.channels.find((c) => c.id === id)?.name;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Requests</h1>
          <span className="muted"><span className="mono">/request &lt;project&gt;</span> logs a task in Vikunja and opens a Discord thread that syncs both ways.</span>
        </div>
        <button className="btn" onClick={syncNow}>Sync now</button>
      </div>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}

      <div className="card">
        <h2>Vikunja connection</h2>
        <div className="form-grid">
          <label>Vikunja URL<input value={url} placeholder="https://projects.stormconnect.ca" onChange={(e) => setUrl(e.target.value)} /></label>
          <label>API token
            <input type="password" value={token} placeholder={settings?.vikunja_token_set ? '•••••• (saved — leave blank to keep)' : 'tk_…'} onChange={(e) => setToken(e.target.value)} />
            <span className="hint">Vikunja → Settings → API Tokens. See the README for the permission list (Tasks update and Project buckets update are needed for status buttons).</span>
          </label>
        </div>
        <label className="checkbox-label"><input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} /> Two-way thread ↔ comment sync (requires the bot's Message Content intent)</label>
        <button className="btn btn-primary" onClick={saveConn}>Save &amp; test</button>
      </div>

      <div className="card">
        <div className="card-head-row">
          <h2 style={{ margin: 0 }}>Request projects</h2>
          <button className="btn btn-primary btn-small" onClick={() => setEditing({ key: '', display_name: '', vikunja_project_id: 0, channel_id: '', enabled: 1, grants: [], container_id: null, label_ids: [], status_buckets: {} })}>+ Add project</button>
        </div>
        {maps.length === 0 ? <p className="muted">No projects yet. Give each container its own request project, linked to a Vikunja project.</p> : (
          <table className="table">
            <thead><tr><th>Name</th><th>Container</th><th>Vikunja project</th><th>Thread channel</th><th>Who can request</th><th /></tr></thead>
            <tbody>
              {maps.map((p) => (
                <tr key={p.id}>
                  <td><strong>{p.display_name}</strong> <span className="muted mono">[{p.key}]</span>{!p.enabled && <span className="muted"> (disabled)</span>}</td>
                  <td>{containers.find((c) => c.id === p.container_id)?.display_name || <span className="muted">—</span>}</td>
                  <td>{vprojects.find((v) => v.id === p.vikunja_project_id)?.title || `#${p.vikunja_project_id}`}</td>
                  <td>{p.channel_id ? `#${channelName(p.channel_id) || p.channel_id}` : <span className="muted">where /request is used</span>}</td>
                  <td>{p.grants.length ? p.grants.map((g) => (g.subject_type === 'role' ? '@' : '👤') + (g.subject_name || g.subject_id)).join(', ') : <span className="muted">admins only</span>}</td>
                  <td className="table-actions"><button className="btn btn-small" onClick={() => setEditing(p)}>Edit</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Recent requests</h2>
        {requests.length === 0 ? <p className="muted">None yet.</p> : (
          <table className="table">
            <thead><tr><th>Title</th><th>Project</th><th>By</th><th>Status</th><th>When</th></tr></thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>{r.task_url ? <a href={r.task_url} target="_blank" rel="noreferrer">{r.title}</a> : r.title}</td>
                  <td>{r.project_name}</td>
                  <td>{r.requester_name}</td>
                  <td>{(() => {
                    const st = STATUSES.find((x) => x.key === r.status);
                    const label = st ? `${st.emoji} ${st.label}` : r.done ? 'closed' : 'open';
                    return r.done ? <span className={r.status === 'not_possible' ? '' : 'pill-ok'}>{label}</span>
                      : `${label} · ${r.thread_id ? 'syncing' : 'no thread'}`;
                  })()}</td>
                  <td className="muted">{fmtTime(r.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {editing && (
        <ProjectModal
          initial={editing} vprojects={vprojects} meta={meta} containers={containers} labels={labels}
          takenContainers={maps.filter((m) => m.id !== editing.id && m.container_id).map((m) => m.container_id!)}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }}
        />
      )}
    </div>
  );
}

function ProjectModal({ initial, vprojects, meta, containers, labels, takenContainers, onClose, onSaved }: {
  initial: Partial<ProjectMap>; vprojects: VikunjaProject[]; meta: ReturnType<typeof useGuildMeta>['meta'];
  containers: ManagedContainer[]; labels: VikunjaLabel[]; takenContainers: number[];
  onClose: () => void; onSaved: () => void;
}) {
  const [p, setP] = useState({ ...initial });
  const [grants, setGrants] = useState<SubjectRef[]>(initial.grants || []);
  const [error, setError] = useState('');
  const [kanban, setKanban] = useState<KanbanInfo | null>(null);
  const set = (k: keyof ProjectMap, v: unknown) => setP((x) => ({ ...x, [k]: v }));

  // Load the chosen Vikunja project's Kanban columns and pre-fill any unmapped status from their names.
  useEffect(() => {
    setKanban(null);
    if (!p.vikunja_project_id) return;
    let live = true;
    api.vikunjaBuckets(p.vikunja_project_id).then((k) => {
      if (!live) return;
      setKanban(k);
      setP((x) => ({ ...x, status_buckets: prefillStatusBuckets(x.status_buckets || {}, k) }));
    }).catch(() => live && setKanban({ view: null, buckets: [] }));
    return () => { live = false; };
  }, [p.vikunja_project_id]);

  const save = async () => {
    try {
      const r = p.id ? await api.updateProjectMap(p.id, p) : await api.createProjectMap(p);
      await api.setProjectGrants(r.project.id, grants);
      onSaved();
    } catch (e: any) { setError(e.message); }
  };
  const remove = async () => {
    if (!p.id || !confirm(`Delete ${p.display_name}? Existing Vikunja tasks are kept.`)) return;
    await api.deleteProjectMap(p.id);
    onSaved();
  };

  return (
    <Modal title={p.id ? `Edit ${p.display_name}` : 'Add request project'} onClose={onClose} wide>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="form-grid">
        <label className="span-2">Container
          <select value={p.container_id || ''} onChange={(e) => {
            const c = containers.find((x) => x.id === parseInt(e.target.value, 10));
            set('container_id', c?.id || null);
            if (c) {
              set('display_name', c.display_name);
              set('key', c.container_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24));
            }
          }}>
            <option value="">— not tied to a container —</option>
            {containers.filter((c) => !takenContainers.includes(c.id)).map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.container_name})</option>)}
          </select>
          <span className="hint">Each container gets its own request project; members pick it by name in <span className="mono">/request</span>.</span>
        </label>
        <label>Vikunja project
          <select value={p.vikunja_project_id || ''} onChange={(e) => {
            const v = vprojects.find((x) => x.id === parseInt(e.target.value, 10));
            set('vikunja_project_id', v?.id || 0);
            set('status_buckets', {}); // columns belong to the old project
            if (v && !p.display_name) {
              set('display_name', v.title);
              if (!p.key) set('key', v.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24));
            }
          }}>
            <option value="">{vprojects.length ? 'Pick a project…' : 'Connect Vikunja first'}</option>
            {vprojects.map((v) => <option key={v.id} value={v.id}>{v.title}</option>)}
          </select>
        </label>
        <label>Name shown in Discord<input value={p.display_name || ''} onChange={(e) => set('display_name', e.target.value)} placeholder="Frostgate" /></label>
        <label>Short key (thread prefix)<input className="mono" value={p.key || ''} onChange={(e) => set('key', e.target.value.toLowerCase())} placeholder="frostgate" /></label>
        <label>Thread channel
          <select value={p.channel_id || ''} onChange={(e) => set('channel_id', e.target.value)}>
            <option value="">Same channel /request is used in</option>
            {meta.channels.map((c) => <option key={c.id} value={c.id}>{c.type === 'forum' ? '🗂️ ' : '#'}{c.name}</option>)}
          </select>
          <span className="hint">Forum channels get one post per request; text channels get a message with a thread.</span>
        </label>
      </div>
      <label className="checkbox-label"><input type="checkbox" checked={!!p.enabled} onChange={(e) => set('enabled', e.target.checked ? 1 : 0)} /> Enabled</label>
      <h2>Status buttons</h2>
      <p className="hint" style={{ marginTop: -6, marginBottom: 10 }}>
        The Kanban column each triage button moves the task to. Done and Not Possible close the thread (with an optional note);
        only Done marks the task done in Vikunja. A status with no column has no button.
      </p>
      {!p.vikunja_project_id ? <p className="muted">Pick a Vikunja project first.</p>
        : !kanban ? <p className="muted">Loading columns…</p>
        : !kanban.view ? <p className="muted">This Vikunja project has no Kanban view.</p> : (
          <div className="form-grid" style={{ marginBottom: 14 }}>
            {STATUSES.map((s) => {
              const val = p.status_buckets?.[s.key] || 0;
              const takenBy = (id: number) => STATUSES.find((o) => o.key !== s.key && p.status_buckets?.[o.key] === id);
              return (
                <label key={s.key}>{s.emoji} {s.label}
                  <select value={val || ''} onChange={(e) => {
                    const next = { ...(p.status_buckets || {}) };
                    const id = parseInt(e.target.value, 10);
                    if (id) next[s.key] = id; else delete next[s.key];
                    set('status_buckets', next);
                  }}>
                    <option value="">— no button —</option>
                    {kanban.buckets.map((b) => (
                      <option key={b.id} value={b.id} disabled={!!takenBy(b.id)}>
                        {b.title}{takenBy(b.id) ? ` (used by ${takenBy(b.id)!.label})` : ''}
                      </option>
                    ))}
                  </select>
                  {val > 0 && !kanban.buckets.some((b) => b.id === val) && <span className="hint">That column no longer exists in Vikunja.</span>}
                </label>
              );
            })}
          </div>
        )}
      <h2>Triage labels</h2>
      <p className="hint" style={{ marginTop: -6, marginBottom: 10 }}>
        Labels offered in the thread's triage dropdown (max 25). None selected = all labels the StormWarden Vikunja user can see (first 25).
      </p>
      <div className="chip-list" style={{ marginBottom: 14 }}>
        {labels.length === 0 && <span className="muted">No labels visible to the API user.</span>}
        {labels.map((l) => {
          const on = (p.label_ids || []).includes(l.id);
          return (
            <button key={l.id} className={`chip${on ? ' chip-on' : ''}`}
              onClick={() => set('label_ids', on ? (p.label_ids || []).filter((x) => x !== l.id) : [...(p.label_ids || []), l.id])}>
              {l.title}
            </button>
          );
        })}
      </div>
      <h2>Who can request</h2>
      <p className="hint" style={{ marginTop: -6, marginBottom: 10 }}>Pick the roles (or people) allowed to file requests for this project. Empty = Warden admins only.</p>
      <GrantEditor grants={grants as any} onChange={(g) => setGrants(g as any)} meta={meta} />
      <hr className="divider" />
      <div className="btn-row" style={{ justifyContent: 'space-between' }}>
        {p.id ? <button className="btn btn-danger-outline" onClick={remove}>Delete</button> : <span />}
        <div className="btn-row">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
