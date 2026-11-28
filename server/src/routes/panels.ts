import { Router } from 'express';
import { requireAuth } from '../auth';
import { audit, createPanel, deletePanel, getPanel, getSettings, listPanels, updatePanel, type PanelInput } from '../db';
import { panelSync, PANEL_CHECK_MINUTES, renderStoredPanel } from '../discord/panels';
import { fetchSource, MAX_SOURCE_BYTES, resolveSourceUrl } from '../panels/fetchSource';
import type { Panel } from '../types';
import { asyncRoute } from './helpers';

const router = Router();
router.use(requireAuth);

const DEFAULT_COLOR = 0x3aa8ff;

function parseColor(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffff) return v;
  const m = String(v ?? '').trim().match(/^#?([0-9a-f]{6})$/i);
  return m ? parseInt(m[1], 16) : DEFAULT_COLOR;
}

/** Validates the form. URL panels are fetched here so a bad link is rejected before saving. */
async function parse(body: any, existing?: Panel): Promise<{ input?: PanelInput & { etag?: string }; error?: string }> {
  const name = String(body?.name || '').trim().slice(0, 80);
  if (!name) return { error: 'Give the panel a name.' };
  const channel_id = String(body?.channel_id || '').trim();
  if (!/^\d{15,22}$/.test(channel_id)) return { error: 'Pick a channel.' };
  const source = body?.source === 'url' ? 'url' : 'manual';
  const base = {
    name, channel_id, source, color: parseColor(body?.color),
    footer: String(body?.footer || '').trim().slice(0, 200),
    enabled: body?.enabled === false || body?.enabled === 0 ? 0 : 1,
  } as const;

  if (source === 'manual') {
    const content = String(body?.content || '').replace(/\r\n/g, '\n');
    if (!content.trim()) return { error: 'Type some markdown for the panel.' };
    if (Buffer.byteLength(content) > MAX_SOURCE_BYTES) return { error: `Content is over ${MAX_SOURCE_BYTES / 1024} KB.` };
    return { input: { ...base, source_url: '', content, etag: '' } };
  }

  const source_url = String(body?.source_url || '').trim();
  let fetchUrl: string;
  try { fetchUrl = resolveSourceUrl(source_url).fetchUrl; } catch (err: any) { return { error: err.message }; }
  // Same URL as before: keep the stored copy; the sync fetches it again with the ETag.
  if (existing && existing.source === 'url' && existing.source_url === source_url && existing.content) {
    return { input: { ...base, source_url, content: existing.content } };
  }
  try {
    const r = await fetchSource(fetchUrl);
    if (r.status !== 'ok') return { error: 'Unexpected 304 from the source.' };
    if (!r.text.trim()) return { error: 'The file at that link is empty.' };
    return { input: { ...base, source_url, content: r.text, etag: r.etag } };
  } catch (err: any) {
    return { error: `Couldn't fetch the file: ${err?.message || err}` };
  }
}

function view(p: Panel, includeContent = false) {
  let ids: string[] = [];
  try { ids = JSON.parse(p.message_ids || '[]'); } catch { /* none */ }
  const guild = getSettings().discord_guild_id;
  let viewUrl = '';
  if (p.source === 'url') { try { viewUrl = resolveSourceUrl(p.source_url).viewUrl; } catch { /* invalid */ } }
  const { content, etag, posted_hash, message_ids, ...rest } = p;
  return {
    ...rest,
    ...(includeContent ? { content } : {}),
    view_url: viewUrl,
    message_count: ids.length,
    posted: !!posted_hash && ids.length > 0,
    jump_url: ids.length && guild && p.posted_channel_id ? `https://discord.com/channels/${guild}/${p.posted_channel_id}/${ids[0]}` : '',
  };
}

router.get('/', (_req, res) => {
  res.json({ panels: listPanels().map((p) => view(p)), checkMinutes: PANEL_CHECK_MINUTES });
});

router.get('/:id', (req, res) => {
  const p = getPanel(parseInt(req.params.id, 10));
  if (!p) return void res.status(404).json({ error: 'Not found' });
  res.json({ panel: view(p, true), render: renderStoredPanel(p) });
});

/** Renders unsaved form values. For URL panels this fetches the file fresh. */
router.post('/preview', asyncRoute(async (req, res) => {
  const b = req.body || {};
  const source = b.source === 'url' ? 'url' : 'manual';
  let content = String(b.content || '');
  if (source === 'url') {
    try {
      const r = await fetchSource(resolveSourceUrl(String(b.source_url || '')).fetchUrl);
      content = r.status === 'ok' ? r.text : '';
    } catch (err: any) {
      return void res.status(400).json({ error: `Couldn't fetch the file: ${err?.message || err}` });
    }
  }
  const render = renderStoredPanel({
    name: String(b.name || 'Panel'), source, source_url: String(b.source_url || ''), content,
    color: parseColor(b.color), footer: String(b.footer || ''), content_updated_at: null,
  });
  res.json({ render, ...(source === 'url' ? { content } : {}) });
}));

/** Save, then (if enabled) post/edit in Discord right away so the editor can show the result. */
async function saveAndSync(id: number, wasEnabled: boolean) {
  const p = getPanel(id)!;
  if (p.enabled) return panelSync.sync(id, { fetch: false });
  if (wasEnabled) await panelSync.removeMessages(id);
  return { ok: true, posted: false, error: '' };
}

router.post('/', asyncRoute(async (req, res) => {
  const { input, error } = await parse(req.body);
  if (!input) return void res.status(400).json({ error });
  const check = renderStoredPanel({ ...input, content_updated_at: null });
  if (check.error) return void res.status(400).json({ error: check.error });
  const p = createPanel(input);
  audit(req.user!.username, 'web', 'panel.create', p.name, p.source === 'url' ? p.source_url : 'manual');
  const sync = await saveAndSync(p.id, false);
  res.json({ panel: view(getPanel(p.id)!, true), sync });
}));

router.put('/:id', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const prev = getPanel(id);
  if (!prev) return void res.status(404).json({ error: 'Not found' });
  const { input, error } = await parse(req.body, prev);
  if (!input) return void res.status(400).json({ error });
  const check = renderStoredPanel({ ...input, content_updated_at: null });
  if (check.error) return void res.status(400).json({ error: check.error });
  updatePanel(id, input);
  const changes = [
    prev.content !== input.content && 'content',
    prev.source !== input.source && `source → ${input.source}`,
    prev.source_url !== input.source_url && input.source_url && `url → ${input.source_url}`,
    prev.channel_id !== input.channel_id && 'channel',
    prev.enabled !== input.enabled && (input.enabled ? 'enabled' : 'disabled'),
  ].filter(Boolean).join(', ');
  audit(req.user!.username, 'web', 'panel.update', input.name, changes);
  const sync = await saveAndSync(id, !!prev.enabled);
  res.json({ panel: view(getPanel(id)!, true), sync });
}));

/** Fetch the source now (URL panels) and update Discord if anything changed. */
router.post('/:id/refresh', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = getPanel(id);
  if (!p) return void res.status(404).json({ error: 'Not found' });
  audit(req.user!.username, 'web', 'panel.refresh', p.name);
  const sync = await panelSync.sync(id);
  res.json({ panel: view(getPanel(id)!, true), sync });
}));

/** Delete the Discord messages and post them again (e.g. to move the panel to the bottom). */
router.post('/:id/repost', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = getPanel(id);
  if (!p) return void res.status(404).json({ error: 'Not found' });
  if (!p.enabled) return void res.status(400).json({ error: 'Enable the panel first.' });
  audit(req.user!.username, 'web', 'panel.repost', p.name);
  const sync = await panelSync.sync(id, { repost: true, fetch: false });
  res.json({ panel: view(getPanel(id)!, true), sync });
}));

/** URL panel → manual panel, keeping the current content. */
router.post('/:id/detach', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = getPanel(id);
  if (!p) return void res.status(404).json({ error: 'Not found' });
  if (p.source !== 'url') return void res.status(400).json({ error: 'This panel is already manual.' });
  updatePanel(id, { name: p.name, channel_id: p.channel_id, source: 'manual', source_url: '', content: p.content,
    color: p.color, footer: p.footer, enabled: p.enabled, etag: '' });
  audit(req.user!.username, 'web', 'panel.detach', p.name, p.source_url);
  const sync = await saveAndSync(id, !!p.enabled);
  res.json({ panel: view(getPanel(id)!, true), sync });
}));

router.delete('/:id', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = getPanel(id);
  if (!p) return void res.status(404).json({ error: 'Not found' });
  await panelSync.removeMessages(id).catch(() => {});
  deletePanel(id);
  audit(req.user!.username, 'web', 'panel.delete', p.name);
  res.json({ ok: true });
}));

export default router;
