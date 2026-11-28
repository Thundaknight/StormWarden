import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder, StringSelectMenuBuilder, ForumChannel,
  GuildMember, Message, NewsChannel, TextChannel, ThreadChannel,
} from 'discord.js';
import { config } from '../config';
import {
  audit, createRequest, getProjectMap, getRequest, getRequestByThread, getSettings, isCommentSynced, listSyncedRequests,
  markCommentSynced, setRequestDone, setRequestThread, setRequestTriage,
} from '../db';
import { REQUEST_STATUSES, type FeatureRequest, type RequestStatus, type VikunjaProjectMap } from '../types';
import { htmlToText, textToHtml, escapeHtml, vikunja, type VikunjaBucket, type VikunjaView } from '../vikunja';

const COLOR_REQUEST = 0x3aa8ff;
const COLOR_VIKUNJA = 0x8f6bff;
const COLOR_DONE = 0x3fc97c;
const COLOR_NOT_POSSIBLE = 0xe5484d;
const COLOR_REOPEN = 0xffd23f;

export const STATUS_META: Record<RequestStatus, { label: string; emoji: string }> = {
  todo: { label: 'To do', emoji: '📋' },
  doing: { label: 'Doing', emoji: '🔨' },
  done: { label: 'Done', emoji: '✅' },
  not_possible: { label: 'Not Possible', emoji: '❌' },
};
const STATUS_EMOJIS = REQUEST_STATUSES.map((s) => STATUS_META[s].emoji);
const isClosing = (s: RequestStatus | '') => s === 'done' || s === 'not_possible';

export function isRequestStatus(v: unknown): v is RequestStatus {
  return typeof v === 'string' && (REQUEST_STATUSES as string[]).includes(v);
}

type BucketMap = Partial<Record<RequestStatus, number>>;

/** Column-name guesses for statuses the web UI hasn't mapped (same patterns as the web UI's pre-fill). */
const STATUS_NAME_MATCH: Record<RequestStatus, RegExp> = {
  todo: /^to[\s-]?do$|^backlog$|^open$/i,
  doing: /^doing$|in[\s-]?progress|^working/i,
  done: /^done$|^complete/i,
  not_possible: /not[\s-]?possible|won'?t|rejected|declined/i,
};

/**
 * The project's status → bucket mapping: the saved mapping first, then column names, then the view's
 * default (To do) and done (Done) buckets. A bucket is never used for two statuses.
 */
function resolveBuckets(project: VikunjaProjectMap, view: VikunjaView | null, buckets: VikunjaBucket[] = []): BucketMap {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(project.status_buckets || '{}') || {}; } catch { /* none */ }
  const out: BucketMap = {};
  for (const s of REQUEST_STATUSES) {
    const id = Number(raw[s]);
    if (id > 0) out[s] = id;
  }
  const used = new Set(Object.values(out));
  for (const s of REQUEST_STATUSES) {
    if (out[s]) continue;
    const b = buckets.find((x) => STATUS_NAME_MATCH[s].test(x.title.trim()) && !used.has(x.id));
    if (b) { out[s] = b.id; used.add(b.id); }
  }
  if (!out.todo && view?.default_bucket_id && !used.has(view.default_bucket_id)) out.todo = view.default_bucket_id;
  if (!out.done && view?.done_bucket_id && !used.has(view.done_bucket_id)) out.done = view.done_bucket_id;
  return out;
}

async function loadBoard(project: VikunjaProjectMap): Promise<{ view: VikunjaView | null; buckets: VikunjaBucket[]; map: BucketMap }> {
  const view = await vikunja.getKanbanView(project.vikunja_project_id);
  const buckets = view ? await vikunja.listBuckets(project.vikunja_project_id, view.id) : [];
  return { view, buckets, map: resolveBuckets(project, view, buckets) };
}

function statusForBucket(map: BucketMap, bucketId: number): RequestStatus | '' {
  return REQUEST_STATUSES.find((s) => map[s] === bucketId) || '';
}

/**
 * /request → Vikunja task + Discord thread, with two-way comment mirroring and status tracking.
 *
 *  Discord → Vikunja: every non-bot message in a request thread becomes a task comment
 *    (needs the Message Content intent). The new comment's id is recorded so polling never echoes it back.
 *  Vikunja → Discord: a poll (default 60s) lists comments on each open request's task and posts any
 *    comment id we haven't seen, and reads which Kanban column each task is in.
 *  Status: the triage panel's To do / Doing / Done / Not Possible buttons move the task to the mapped column.
 *    The request's starter post carries a matching reaction. Done / Not Possible close and archive the thread;
 *    Reopen (or moving the task back to To do / Doing in Vikunja) opens it again.
 */
class RequestSync {
  private client: Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** Requests a button is changing right now; the poll leaves them alone. */
  private busy = new Set<number>();

  isConfigured(): boolean {
    return vikunja.isConfigured();
  }

  start(client: Client): void {
    this.client = client;
    this.stop();
    if (!getSettings().vikunja_sync_enabled) return;
    this.timer = setInterval(() => this.poll().catch((e) => console.error('[requests] poll failed:', e?.message || e)), config.vikunjaPollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async createRequest(opts: {
    project: VikunjaProjectMap; member: GuildMember; title: string; description: string; fallbackChannelId: string;
  }): Promise<{ request: FeatureRequest; taskLabel: string; threadUrl: string }> {
    const { project, member, title, description } = opts;
    const who = `${member.displayName} (@${member.user.username})`;
    const html = (description ? textToHtml(description) : '')
      + `<p><em>Requested by ${escapeHtml(who)} via Discord (StormWarden).</em></p>`;
    const task = await vikunja.createTask(project.vikunja_project_id, title, html);
    // identifier is already "#2" on projects without a prefix; the embed adds its own "#".
    const taskLabel = (task.identifier || String(task.index ?? task.id)).replace(/^#/, '');

    const request = createRequest({
      project_map_id: project.id, vikunja_task_id: task.id, thread_id: '',
      requester_id: member.id, requester_name: member.user.username, title,
    });
    audit(member.user.username, 'discord', 'request.create', project.display_name, `task ${task.id}: ${title}`);

    let threadUrl = '';
    let threadId = '';
    try {
      const thread = await this.openThread(project, member, title, description, task.id, taskLabel, opts.fallbackChannelId);
      if (thread) {
        setRequestThread(request.id, thread.id);
        threadId = thread.id;
        threadUrl = thread.url;
        await this.postTriage(request.id, thread).catch((err) =>
          console.warn('[requests] triage message failed:', err?.message || err));
      }
    } catch (err: any) {
      console.warn('[requests] could not open thread:', err?.message || err);
    }
    return { request: { ...request, thread_id: threadId }, taskLabel, threadUrl };
  }

  private async openThread(
    project: VikunjaProjectMap, member: GuildMember, title: string, description: string,
    taskId: number, taskLabel: string, fallbackChannelId: string,
  ): Promise<ThreadChannel | null> {
    if (!this.client) return null;
    const channelId = project.channel_id || fallbackChannelId;
    const ch = channelId ? await this.client.channels.fetch(channelId).catch(() => null) : null;
    if (!ch) return null;

    const embed = new EmbedBuilder()
      .setColor(COLOR_REQUEST)
      .setTitle(`📝 ${title}`.slice(0, 256))
      .setURL(vikunja.taskUrl(taskId))
      .setDescription(description ? description.slice(0, 4000) : '*No details given.*')
      .addFields(
        { name: 'Project', value: project.display_name, inline: true },
        { name: 'Requested by', value: `${member}`, inline: true },
        { name: 'Vikunja task', value: `[#${taskLabel}](${vikunja.taskUrl(taskId)})`, inline: true },
      )
      .setFooter({ text: 'Replies in this thread are copied to Vikunja, and Vikunja comments are posted here.' });
    const name = `[${project.key}] ${title}`.slice(0, 100);

    let thread: ThreadChannel;
    if (ch.type === ChannelType.GuildForum) {
      thread = await (ch as ForumChannel).threads.create({ name, message: { embeds: [embed] } });
    } else if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
      const starter = await (ch as TextChannel | NewsChannel).send({ embeds: [embed] });
      thread = await starter.startThread({ name });
    } else {
      return null; // e.g. /request was used inside a thread and no channel is configured
    }
    await thread.members.add(member.id).catch(() => {});
    return thread;
  }

  // ---------------------------------------------------------------- triage (status, Kanban bucket, labels)

  /** Posts the admin-only triage panel into a new request thread and sets the first status reaction. */
  private async postTriage(requestId: number, thread: ThreadChannel): Promise<void> {
    const req = getRequest(requestId)!;
    const project = getProjectMap(req.project_map_id)!;
    const { view, map } = await loadBoard(project).catch(() => ({ view: null, map: {} as BucketMap }));
    if (view?.default_bucket_id) {
      const status = statusForBucket(map, view.default_bucket_id);
      setRequestTriage(requestId, { bucket_id: view.default_bucket_id, status });
      await this.setReaction(thread, status);
    }
    const panel = await this.renderTriage(requestId);
    const msg = await thread.send(panel);
    setRequestTriage(requestId, { triage_message_id: msg.id });
  }

  /** Builds the triage panel from live Vikunja state (bucket list, labels, the task's current labels). */
  async renderTriage(requestId: number): Promise<{
    embeds: EmbedBuilder[]; components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
  }> {
    const req = getRequest(requestId);
    if (!req) throw new Error('Request not found');
    const project = getProjectMap(req.project_map_id);
    if (!project) throw new Error('Request project was deleted');

    // Each Vikunja read is optional: a failure (usually a missing token permission) shrinks the panel instead of
    // stopping it from being posted, and the failing route is shown in the footer.
    const failed: string[] = [];
    const soft = <T>(p: Promise<T>, fallback: T) => p.catch((err) => {
      console.warn('[requests] triage read failed:', err?.message || err);
      failed.push(String(err?.message || err).replace(/^Vikunja \d+ on /, '').split(':')[0]);
      return fallback;
    });
    const [view, task, allLabels] = await Promise.all([
      soft(vikunja.getKanbanView(project.vikunja_project_id), null),
      soft(vikunja.getTask(req.vikunja_task_id), null),
      soft(vikunja.listLabels(), []),
    ]);
    const buckets = view ? await soft(vikunja.listBuckets(project.vikunja_project_id, view.id), []) : [];
    let allowed: number[] = [];
    try { allowed = JSON.parse(project.label_ids || '[]'); } catch { /* all */ }
    const labels = (allowed.length ? allLabels.filter((l) => allowed.includes(l.id)) : allLabels).slice(0, 25);
    const taskLabels = task?.labels || [];
    const current = new Set(taskLabels.map((l) => l.id));
    const bucketId = req.bucket_id || view?.default_bucket_id || 0;
    const map = resolveBuckets(project, view, buckets);
    const status = req.status;

    const embed = new EmbedBuilder()
      .setColor(req.done ? (status === 'not_possible' ? COLOR_NOT_POSSIBLE : COLOR_DONE) : 0xffd23f)
      .setTitle('🗂️ Triage')
      .setDescription(req.done
        ? 'This request is closed. StormWarden admins can reopen it.'
        : 'StormWarden admins: set the status, Kanban column and labels. Changes apply to the Vikunja task immediately.')
      .addFields(
        { name: 'Status', value: status ? `${STATUS_META[status].emoji} ${STATUS_META[status].label}` : '—', inline: true },
        { name: 'Column', value: buckets.find((b) => b.id === bucketId)?.title || '—', inline: true },
        { name: 'Labels', value: taskLabels.map((l) => l.title).join(', ') || '—', inline: true },
      );
    if (failed.length) {
      embed.setFooter({ text: `⚠️ Vikunja refused: ${[...new Set(failed)].join(', ')} — check the API token's permissions.`.slice(0, 2048) });
    }

    const rows: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> = [];
    if (req.done) {
      rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`sw:tr:${req.id}`).setLabel('Reopen').setEmoji('🔄').setStyle(ButtonStyle.Success),
      ));
      return { embeds: [embed], components: rows };
    }

    // A status button only shows when its column is mapped and still exists in Vikunja.
    const exists = (id?: number) => !!id && buckets.some((b) => b.id === id);
    const buttons = REQUEST_STATUSES.filter((s) => exists(map[s])).map((s) =>
      new ButtonBuilder().setCustomId(`sw:ts:${req.id}:${s}`).setLabel(STATUS_META[s].label).setEmoji(STATUS_META[s].emoji)
        .setStyle(s === status ? ButtonStyle.Primary : s === 'not_possible' ? ButtonStyle.Danger : ButtonStyle.Secondary)
        .setDisabled(s === status));
    if (buttons.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));

    if (buckets.length) {
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder().setCustomId(`sw:tb:${req.id}`).setPlaceholder('Kanban column…')
          .addOptions(buckets.slice(0, 25).map((b) => ({ label: b.title.slice(0, 100), value: String(b.id), default: b.id === bucketId }))),
      ));
    } else if (!failed.length) {
      embed.setFooter({ text: 'This project has no Kanban view, so there are no columns to pick.' });
    }
    if (labels.length) {
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder().setCustomId(`sw:tl:${req.id}`).setPlaceholder('Labels…')
          .setMinValues(0).setMaxValues(labels.length)
          .addOptions(labels.map((l) => ({ label: l.title.slice(0, 100), value: String(l.id), default: current.has(l.id) }))),
      ));
    }
    return { embeds: [embed], components: rows };
  }

  /** Applies a triage selection to Vikunja, then returns the refreshed panel. */
  async applyTriage(requestId: number, change: { bucketId?: number; labelIds?: number[] }, actor: string) {
    const req = getRequest(requestId);
    if (!req) throw new Error('Request not found');
    const project = getProjectMap(req.project_map_id);
    if (!project) throw new Error('Request project was deleted');

    if (change.bucketId) {
      // Picking a column mapped to a status behaves like that status button (Done / Not Possible close the thread).
      const { view, map } = await loadBoard(project);
      if (!view) throw new Error('Project has no Kanban view');
      const status = statusForBucket(map, change.bucketId);
      if (status) {
        await this.setStatus(requestId, status, actor);
        return null; // setStatus already refreshed the panel
      }
      await this.withLock(requestId, async () => {
        const task = await vikunja.getTask(req.vikunja_task_id);
        if (task.done) await vikunja.setTaskDone(req.vikunja_task_id, false);
        await vikunja.moveToBucket(project.vikunja_project_id, view.id, change.bucketId!, req.vikunja_task_id);
        setRequestTriage(requestId, { bucket_id: change.bucketId, status: '' });
        const thread = await this.fetchThread(req);
        if (thread) await this.setReaction(thread, '');
      });
      audit(actor, 'discord', 'request.triage.column', req.title, `bucket ${change.bucketId}`);
    }
    if (change.labelIds) {
      const task = await vikunja.getTask(req.vikunja_task_id);
      const have = new Set((task.labels || []).map((l) => l.id));
      const want = new Set(change.labelIds);
      // Only touch labels this panel offers, so labels added in Vikunja outside that list survive.
      let offered: number[] = [];
      try { offered = JSON.parse(project.label_ids || '[]'); } catch { /* all */ }
      const inScope = (id: number) => !offered.length || offered.includes(id);
      for (const id of want) if (!have.has(id)) await vikunja.addLabel(req.vikunja_task_id, id);
      for (const id of have) if (!want.has(id) && inScope(id)) await vikunja.removeLabel(req.vikunja_task_id, id);
      audit(actor, 'discord', 'request.triage.labels', req.title, [...want].join(','));
    }
    return this.renderTriage(requestId);
  }

  isBusy(requestId: number): boolean {
    return this.busy.has(requestId);
  }

  private async withLock<T>(requestId: number, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(requestId)) throw new Error('This request is already being updated — try again in a moment.');
    this.busy.add(requestId);
    try { return await fn(); } finally { this.busy.delete(requestId); }
  }

  /**
   * Status button / modal / Reopen: moves the Vikunja task to the status's column, fixes its done flag
   * (only Done marks it done), then updates the reaction, panel and thread. Used from Discord only.
   */
  async setStatus(requestId: number, status: RequestStatus, actor: string, note = ''): Promise<void> {
    await this.withLock(requestId, async () => {
      const req = getRequest(requestId);
      if (!req) throw new Error('Request not found');
      const project = getProjectMap(req.project_map_id);
      if (!project) throw new Error('Request project was deleted');
      const { view, map } = await loadBoard(project);
      const bucketId = map[status];
      if (!view || !bucketId) throw new Error(`No Vikunja column is mapped to "${STATUS_META[status].label}" for this project.`);

      // Un-done first: un-marking a task can move it to the default column, so the explicit move comes after.
      if (status !== 'done') await vikunja.setTaskDone(req.vikunja_task_id, false);
      await vikunja.moveToBucket(project.vikunja_project_id, view.id, bucketId, req.vikunja_task_id);
      if (status === 'done') await vikunja.setTaskDone(req.vikunja_task_id, true);

      setRequestTriage(requestId, { bucket_id: bucketId });
      audit(actor, 'discord', 'request.status', req.title, status + (note ? `: ${note.slice(0, 200)}` : ''));
      await this.applyStatus(req, project, status, { actor, note, fromVikunja: false });
    });
  }

  /** Discord-side effects of a status change: reaction, closing / reopening the thread, panel refresh. */
  private async applyStatus(
    req: FeatureRequest, project: VikunjaProjectMap, status: RequestStatus | '',
    opts: { actor: string; note?: string; fromVikunja: boolean },
  ): Promise<void> {
    setRequestTriage(req.id, { status });
    const thread = await this.fetchThread(req);
    if (!thread) return;
    const closing = isClosing(status);
    const reopening = !!req.done && !closing;

    if (reopening) setRequestDone(req.id, false);
    if (thread.archived && !closing) await thread.setArchived(false).catch(() => {});
    await this.setReaction(thread, status);

    if (closing && !req.done) {
      setRequestDone(req.id, true);
      const note = (opts.note || '').trim();
      if (note && !opts.fromVikunja) {
        // Record the note on the task too, so it isn't only in Discord. Marked synced so it never echoes back.
        const html = `<p><strong>${escapeHtml(opts.actor)}</strong> (Discord) marked this <strong>${STATUS_META[status as RequestStatus].label}</strong>:</p>`
          + textToHtml(note);
        await vikunja.addComment(req.vikunja_task_id, html)
          .then((c) => markCommentSynced(c.id, req.id, '', 'to_vikunja'))
          .catch((err) => console.warn('[requests] closing note → Vikunja failed:', err?.message || err));
      }
      await this.refreshPanel(req.id, thread);
      const notPossible = status === 'not_possible';
      const by = opts.fromVikunja ? 'in Vikunja' : `by ${opts.actor}`;
      const embed = new EmbedBuilder()
        .setColor(notPossible ? COLOR_NOT_POSSIBLE : COLOR_DONE)
        .setDescription(notPossible
          ? `❌ Marked **Not Possible** ${by} (${project.display_name}). Sorry <@${req.requester_id}>.`
          : `✅ Marked **Done** ${by} (${project.display_name}). Thanks <@${req.requester_id}>!`);
      if (note) embed.addFields({ name: notPossible ? 'Reason' : 'Note', value: note.slice(0, 1024) });
      await thread.send({ embeds: [embed], allowedMentions: { users: [req.requester_id] } }).catch(() => {});
      await thread.setArchived(true).catch(() => {});
      return;
    }

    if (reopening) {
      const where = status ? ` (${STATUS_META[status].label})` : '';
      await thread.send({
        embeds: [new EmbedBuilder().setColor(COLOR_REOPEN)
          .setDescription(`🔄 Reopened ${opts.fromVikunja ? 'in Vikunja' : `by ${opts.actor}`}${where}.`)],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
    await this.refreshPanel(req.id, thread);
  }

  private async fetchThread(req: FeatureRequest): Promise<ThreadChannel | null> {
    if (!this.client || !req.thread_id) return null;
    const ch = await this.client.channels.fetch(req.thread_id).catch((err) => {
      if (err?.code === 10003) setRequestThread(req.id, ''); // thread deleted; stop tracking it
      return null;
    });
    return ch && ch.isThread() ? ch : null;
  }

  /** Re-renders the triage panel message in place (no-op if it was deleted). */
  private async refreshPanel(requestId: number, thread: ThreadChannel): Promise<void> {
    const req = getRequest(requestId);
    if (!req?.triage_message_id) return;
    const msg = await thread.messages.fetch(req.triage_message_id).catch(() => null);
    if (!msg) return;
    await msg.edit(await this.renderTriage(requestId)).catch((err) =>
      console.warn('[requests] triage panel refresh failed:', err?.message || err));
  }

  /** Puts exactly one status reaction (or none) on the request's starter post; other people's reactions stay. */
  private async setReaction(thread: ThreadChannel, status: RequestStatus | ''): Promise<void> {
    const starter = await thread.fetchStarterMessage().catch(() => null);
    if (!starter) return;
    const want = status ? STATUS_META[status].emoji : '';
    for (const emoji of STATUS_EMOJIS) {
      if (emoji === want) continue;
      const r = starter.reactions.cache.get(emoji);
      if (r?.me) await r.users.remove(this.client!.user!.id).catch(() => {});
    }
    if (want && !starter.reactions.cache.get(want)?.me) await starter.react(want).catch(() => {});
  }

  /** Discord → Vikunja. */
  async onThreadMessage(m: Message): Promise<void> {
    if (m.author.bot || m.system || !m.channel.isThread()) return;
    if (!getSettings().vikunja_sync_enabled || !vikunja.isConfigured()) return;
    const req = getRequestByThread(m.channel.id);
    if (!req || req.done) return;

    const name = m.member?.displayName || m.author.username;
    let html = `<p><strong>${escapeHtml(name)}</strong> (Discord):</p>`;
    if (m.content) html += textToHtml(m.content);
    for (const a of m.attachments.values()) {
      html += `<p>📎 <a href="${escapeHtml(a.url)}">${escapeHtml(a.name || 'attachment')}</a></p>`;
    }
    if (!m.content && !m.attachments.size) return;
    try {
      const comment = await vikunja.addComment(req.vikunja_task_id, html);
      markCommentSynced(comment.id, req.id, m.id, 'to_vikunja');
      await m.react('📨').catch(() => {});
    } catch (err: any) {
      console.warn('[requests] comment → Vikunja failed:', err?.message || err);
      await m.react('⚠️').catch(() => {});
    }
  }

  /**
   * Vikunja → Discord. Exposed so the web UI can trigger a sync on demand.
   *  Open requests: new comments, the current column (→ status), done flag (→ close).
   *  Closed requests: only the column, so moving a task back to To do / Doing in Vikunja reopens it.
   */
  async poll(): Promise<{ checked: number; posted: number; closed: number; reopened: number }> {
    const stats = { checked: 0, posted: 0, closed: 0, reopened: 0 };
    if (this.polling || !this.client?.isReady() || !vikunja.isConfigured()) return stats;
    this.polling = true;
    try {
      // One Kanban lookup per project per poll.
      const boards = new Map<number, { map: BucketMap; viewBuckets: Set<number>; taskBuckets: Map<number, number> } | null>();
      const board = async (project: VikunjaProjectMap) => {
        if (!boards.has(project.id)) {
          try {
            const { view, map } = await loadBoard(project);
            boards.set(project.id, view
              ? { map, viewBuckets: new Set((await vikunja.listBuckets(project.vikunja_project_id, view.id)).map((x) => x.id)),
                taskBuckets: await vikunja.taskBuckets(project.vikunja_project_id, view.id) }
              : null);
          } catch (err: any) {
            console.warn(`[requests] reading Kanban for ${project.display_name} failed:`, err?.message || err);
            boards.set(project.id, null);
          }
        }
        return boards.get(project.id)!;
      };

      for (const req of listSyncedRequests()) {
        if (this.busy.has(req.id)) continue;
        const project = getProjectMap(req.project_map_id);
        if (!project) continue;
        const b = await board(project);
        let bucketId = b?.taskBuckets.get(req.vikunja_task_id);

        if (req.done) {
          if (bucketId === undefined || !b) continue;
          const status = statusForBucket(b.map, bucketId);
          if (status !== 'todo' && status !== 'doing') continue;
          setRequestTriage(req.id, { bucket_id: bucketId });
          await this.applyStatus(req, project, status, { actor: 'Vikunja', fromVikunja: true });
          stats.reopened++;
          continue;
        }

        stats.checked++;
        const thread = await this.fetchThread(req);
        if (!thread) continue;
        if (!req.triage_message_id) {
          // The panel didn't make it when the request was filed (e.g. a Vikunja error); post it now.
          await this.postTriage(req.id, thread).catch((err) =>
            console.warn('[requests] triage message retry failed:', err?.message || err));
        }

        let comments;
        try {
          comments = await vikunja.listComments(req.vikunja_task_id);
        } catch (err: any) {
          console.warn(`[requests] listing comments for task ${req.vikunja_task_id} failed:`, err?.message || err);
          continue;
        }
        for (const c of comments.sort((a, b) => a.id - b.id)) {
          if (isCommentSynced(c.id)) continue;
          const text = htmlToText(c.comment || '');
          const author = c.author?.name || c.author?.username || 'Vikunja';
          const embed = new EmbedBuilder()
            .setColor(COLOR_VIKUNJA)
            .setAuthor({ name: `${author} · Vikunja` })
            .setDescription(text.slice(0, 4000) || '*(empty comment)*');
          if (thread.archived) await thread.setArchived(false).catch(() => {});
          const sent = await thread.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => null);
          if (sent) {
            markCommentSynced(c.id, req.id, sent.id, 'to_discord');
            stats.posted++;
          }
        }

        const task = await vikunja.getTask(req.vikunja_task_id, true).catch(() => null);
        if (!task) continue;
        // The task's own bucket list isn't capped like the board listing; use its bucket in this Kanban view.
        const own = (task.buckets || []).find((x) => b?.viewBuckets.has(x.id));
        if (own) bucketId = own.id;
        // Unknown column (task not in the capped listing) keeps the stored status.
        let status: RequestStatus | '' = bucketId !== undefined && b ? statusForBucket(b.map, bucketId) : req.status;
        if (task.done) status = 'done';
        const moved = bucketId !== undefined && bucketId !== req.bucket_id;
        if (moved) setRequestTriage(req.id, { bucket_id: bucketId });
        if (status !== req.status || isClosing(status)) {
          await this.applyStatus(req, project, status, { actor: 'Vikunja', fromVikunja: true });
          if (isClosing(status)) stats.closed++;
        } else if (moved) {
          await this.refreshPanel(req.id, thread); // moved between unmapped columns: just show the new column
        }
      }
    } finally {
      this.polling = false;
    }
    return stats;
  }
}

export const requestSync = new RequestSync();
