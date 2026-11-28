import { getSettings } from './db';

/**
 * Minimal Vikunja client. Targets /api/v2 (Vikunja 2.4+, where create = POST and lists come wrapped
 * in {items, total, ...}). If a v2 route 404s/405s it retries the v1 equivalent (create = PUT, bare
 * arrays), so it keeps working on older instances and on any route v2 renamed.
 */

export interface VikunjaProject { id: number; title: string; archived?: boolean; parent_project_id?: number }
export interface VikunjaLabel { id: number; title: string; hex_color?: string }
export interface VikunjaTask {
  id: number; title: string; done: boolean; identifier?: string; index?: number; project_id: number;
  bucket_id?: number; labels?: VikunjaLabel[] | null;
  /** Only with ?expand=buckets: the task's bucket in each Kanban view. */
  buckets?: Array<{ id: number; title?: string }> | null;
}
export interface VikunjaView { id: number; title: string; view_kind: string | number; default_bucket_id?: number; done_bucket_id?: number }
export interface VikunjaBucket { id: number; title: string; position?: number }
export interface VikunjaComment {
  id: number;
  comment: string;
  created: string;
  author?: { id: number; username: string; name?: string };
}

class VikunjaError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function baseUrl(): string {
  const url = getSettings().vikunja_url.trim().replace(/\/+$/, '');
  if (!url) throw new Error('Vikunja URL is not configured');
  return url.replace(/\/api\/v[12]$/, '');
}

async function raw(method: string, path: string, body?: unknown): Promise<any> {
  const token = getSettings().vikunja_token.trim();
  if (!token) throw new Error('Vikunja API token is not configured');
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data?.detail || data?.message || data?.title || `HTTP ${res.status}`;
    // Name the route: a token missing one permission fails only on that route, with a generic "invalid token".
    throw new VikunjaError(res.status, `Vikunja ${res.status} on ${method} ${path.split('?')[0]}: ${msg}`);
  }
  return data;
}

type Verb = 'GET' | 'CREATE' | 'UPDATE' | 'DELETE';
const V2_METHOD: Record<Verb, string> = { GET: 'GET', CREATE: 'POST', UPDATE: 'PATCH', DELETE: 'DELETE' };
const V1_METHOD: Record<Verb, string> = { GET: 'GET', CREATE: 'PUT', UPDATE: 'POST', DELETE: 'DELETE' };

async function call(verb: Verb, path: string, body?: unknown): Promise<any> {
  return callVerbs(V2_METHOD[verb], V1_METHOD[verb], path, body);
}

/** For routes whose v1 verb doesn't follow the usual PUT-create pattern. */
async function callVerbs(v2Method: string, v1Method: string, path: string, body?: unknown): Promise<any> {
  try {
    return await raw(v2Method, `/api/v2${path}`, body);
  } catch (err) {
    if (err instanceof VikunjaError && (err.status === 404 || err.status === 405)) {
      return raw(v1Method, `/api/v1${path}`, body);
    }
    throw err;
  }
}

async function listAll<T>(path: string, max = 10): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= max; page++) {
    const data = await call('GET', `${path}${sep}page=${page}&per_page=50`);
    const items = unwrapList<T>(data);
    out.push(...items);
    const totalPages = data && !Array.isArray(data) ? data.total_pages : undefined;
    if (items.length < 50 || (totalPages && page >= totalPages)) break;
  }
  return out;
}

function unwrapList<T>(data: any): T[] {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Plain text → the HTML Vikunja's editor stores. */
export function textToHtml(s: string): string {
  return s.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
}

/** Vikunja's HTML → plain text suitable for a Discord message. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const vikunja = {
  isConfigured(): boolean {
    const s = getSettings();
    return !!(s.vikunja_url.trim() && s.vikunja_token.trim());
  },

  taskUrl(taskId: number): string {
    return `${baseUrl()}/tasks/${taskId}`;
  },

  async info(): Promise<{ version: string }> {
    const data = await call('GET', '/info');
    return { version: data?.version || 'unknown' };
  },

  async listProjects(): Promise<VikunjaProject[]> {
    const all = await listAll<VikunjaProject>('/projects', 20);
    return all.filter((p) => p.id > 0 && !p.archived);
  },

  /** The project's (first) Kanban view, or null if it has none. */
  async getKanbanView(projectId: number): Promise<VikunjaView | null> {
    const views = unwrapList<VikunjaView>(await call('GET', `/projects/${projectId}/views`));
    return views.find((v) => v.view_kind === 'kanban' || v.view_kind === 3) || null;
  },

  async listBuckets(projectId: number, viewId: number): Promise<VikunjaBucket[]> {
    const b = unwrapList<VikunjaBucket>(await call('GET', `/projects/${projectId}/views/${viewId}/buckets`));
    return b.sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
  },

  /**
   * Moves a task to a bucket and checks that it actually moved. If the v2 call is accepted but the task
   * stays put, the v1 route is tried directly; if it still hasn't moved, this throws instead of letting
   * StormWarden record a column the task isn't in.
   */
  async moveToBucket(projectId: number, viewId: number, bucketId: number, taskId: number): Promise<void> {
    const path = `/projects/${projectId}/views/${viewId}/buckets/${bucketId}/tasks`;
    const body = { task_id: taskId, bucket_id: bucketId, project_view_id: viewId };
    await callVerbs('POST', 'POST', path, body);
    if (await this.taskInBucket(taskId, bucketId) !== false) return;
    console.warn(`[vikunja] task ${taskId} didn't move to bucket ${bucketId} via v2; retrying on /api/v1`);
    await raw('POST', `/api/v1${path}`, body);
    if (await this.taskInBucket(taskId, bucketId) === false) {
      throw new Error(`Vikunja accepted the move but task ${taskId} is still not in column ${bucketId}`);
    }
  },

  /** true / false from the task's expanded bucket list; null when Vikunja doesn't return one (can't tell). */
  async taskInBucket(taskId: number, bucketId: number): Promise<boolean | null> {
    try {
      const t: VikunjaTask = await call('GET', `/tasks/${taskId}?expand=buckets`);
      return Array.isArray(t?.buckets) ? t.buckets.some((b) => b?.id === bucketId) : null;
    } catch {
      return null;
    }
  },

  /** Labels visible to the token's user (own labels + labels on tasks it can see). */
  async listLabels(): Promise<VikunjaLabel[]> {
    return (await listAll<VikunjaLabel>('/labels', 10)).sort((a, b) => a.title.localeCompare(b.title));
  },

  async addLabel(taskId: number, labelId: number): Promise<void> {
    await call('CREATE', `/tasks/${taskId}/labels`, { label_id: labelId });
  },

  async removeLabel(taskId: number, labelId: number): Promise<void> {
    await call('DELETE', `/tasks/${taskId}/labels/${labelId}`);
  },

  async createTask(projectId: number, title: string, descriptionHtml: string): Promise<VikunjaTask> {
    return call('CREATE', `/projects/${projectId}/tasks`, { title, description: descriptionHtml });
  },

  async getTask(taskId: number, expandBuckets = false): Promise<VikunjaTask> {
    return call('GET', `/tasks/${taskId}${expandBuckets ? '?expand=buckets' : ''}`);
  },

  /**
   * Sets a task's done flag. v1's update replaces the whole task, so the current task is sent back with
   * only `done` changed. `bucket_id` is dropped so the update never moves the task (an explicit
   * moveToBucket call does that).
   */
  async setTaskDone(taskId: number, done: boolean): Promise<void> {
    const task = await call('GET', `/tasks/${taskId}`);
    if (!!task?.done === done) return;
    const { bucket_id: _b, buckets: _bs, ...rest } = task || {};
    await call('UPDATE', `/tasks/${taskId}`, { ...rest, done });
  },

  /**
   * task id → bucket id for a Kanban view. The view's task listing returns buckets with their tasks
   * embedded; Vikunja caps tasks per bucket (per_page), so a task missing from the map means "unknown",
   * not "not in a bucket".
   */
  async taskBuckets(projectId: number, viewId: number): Promise<Map<number, number>> {
    const data = await call('GET', `/projects/${projectId}/views/${viewId}/tasks?per_page=50`);
    const map = new Map<number, number>();
    for (const b of unwrapList<any>(data)) {
      if (!b || typeof b.id !== 'number' || !Array.isArray(b.tasks)) continue;
      for (const t of b.tasks) if (typeof t?.id === 'number') map.set(t.id, b.id);
    }
    return map;
  },

  async listComments(taskId: number): Promise<VikunjaComment[]> {
    return unwrapList<VikunjaComment>(await call('GET', `/tasks/${taskId}/comments`));
  },

  async addComment(taskId: number, html: string): Promise<VikunjaComment> {
    return call('CREATE', `/tasks/${taskId}/comments`, { comment: html });
  },
};
