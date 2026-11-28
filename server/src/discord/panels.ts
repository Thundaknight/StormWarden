import crypto from 'crypto';
import { ChannelType, Client, DiscordAPIError, type NewsChannel, type TextChannel } from 'discord.js';
import { audit, getPanel, getSettings, listPanels, setPanelState } from '../db';
import { fetchSource, resolveSourceUrl } from '../panels/fetchSource';
import { renderPanel, type PanelEmbed, type RenderResult } from '../panels/markdown';
import type { Panel } from '../types';

/** URL panels are re-fetched, and every panel's messages re-checked, this often. */
export const PANEL_CHECK_MINUTES = 30;
/** Consecutive failures before the log channel gets a (single) ping. */
const ALERT_AFTER_FAILS = 3;
/** A panel that has never been posted is retried sooner (e.g. it was saved while the bot was off). */
const UNPOSTED_RETRY_MINUTES = 5;

const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;
const MISSING_ACCESS = 50001;
const MISSING_PERMISSIONS = 50013;

type Logger = (content: string, alert?: boolean) => void;
type PanelChannel = TextChannel | NewsChannel;

export interface SyncResult { ok: boolean; posted: boolean; error: string }

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) → ISO. */
function sqliteToIso(s: string | null): string | undefined {
  if (!s) return undefined;
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function minutesSince(s: string | null): number {
  const iso = sqliteToIso(s);
  return iso ? (Date.now() - Date.parse(iso)) / 60_000 : Infinity;
}

/** Renders a panel exactly as it will be posted (also used by the web preview). */
export function renderStoredPanel(p: Pick<Panel, 'name' | 'source' | 'source_url' | 'content' | 'color' | 'footer' | 'content_updated_at'>): RenderResult {
  let viewUrl: string | undefined;
  if (p.source === 'url' && p.source_url) {
    try { viewUrl = resolveSourceUrl(p.source_url).viewUrl; } catch { /* invalid URL: render without links */ }
  }
  return renderPanel(p.content, {
    name: p.name, color: p.color, footer: p.footer, viewUrl,
    updatedAt: sqliteToIso(p.content_updated_at) || new Date().toISOString(),
  });
}

function describeError(err: any, channelId: string): string {
  if (err instanceof DiscordAPIError) {
    if (err.code === MISSING_ACCESS || err.code === MISSING_PERMISSIONS) {
      return `StormWarden can't post in <#${channelId}>: it needs View Channel, Send Messages, Embed Links and Read Message History there.`;
    }
    if (err.code === UNKNOWN_CHANNEL) return 'The panel\'s channel no longer exists. Pick another channel.';
  }
  return err?.message || String(err);
}

/**
 * Keeps each panel's Discord messages matching its markdown. Edits messages in place, adds or
 * removes trailing messages when the length changes, and reposts if any message was deleted.
 * One sync per panel at a time (timer and web actions are queued behind each other).
 */
class PanelSync {
  private client: Client | null = null;
  private log: Logger = () => {};
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private locks = new Map<number, Promise<unknown>>();

  start(client: Client, log: Logger): void {
    this.stop();
    this.client = client;
    this.log = log;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    setTimeout(() => void this.tick(true), 5_000).unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.client = null;
  }

  /** Every minute: sync the panels whose 30-minute check is due. On startup, also anything never posted. */
  private async tick(startup = false): Promise<void> {
    if (this.ticking || !this.client?.isReady()) return;
    this.ticking = true;
    try {
      for (const p of listPanels()) {
        if (!p.enabled) continue;
        const since = minutesSince(p.last_checked_at);
        const unposted = !p.posted_hash;
        if (since < PANEL_CHECK_MINUTES && !(unposted && (startup || since >= UNPOSTED_RETRY_MINUTES))) continue;
        await this.sync(p.id).catch((err) => console.error(`[panels] sync ${p.id} failed:`, err?.message || err));
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Queue a sync. `repost` deletes and re-sends every message; `fetch: false` skips the URL check. */
  sync(id: number, opts: { repost?: boolean; fetch?: boolean } = {}): Promise<SyncResult> {
    return this.queue(id, () => this.doSync(id, opts));
  }

  private queue<T>(id: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {});
    this.locks.set(id, tail);
    tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return run;
  }

  private async doSync(id: number, opts: { repost?: boolean; fetch?: boolean }): Promise<SyncResult> {
    let panel = getPanel(id);
    if (!panel) return { ok: false, posted: false, error: 'Panel not found' };
    const errors: string[] = [];
    let botDown = false; // not the panel's fault: reported, but doesn't count toward the alert
    let sourceChanged = false;

    // 1. Fetch the source (URL panels). On failure, keep the last good content.
    if (panel.source === 'url' && opts.fetch !== false) {
      try {
        const r = await fetchSource(resolveSourceUrl(panel.source_url).fetchUrl, panel.etag);
        if (r.status === 'ok') {
          sourceChanged = r.text !== panel.content;
          setPanelState(id, { content: r.text, etag: r.etag, contentChanged: sourceChanged });
          if (sourceChanged) audit('system', 'system', 'panel.source_changed', panel.name, panel.source_url);
          panel = getPanel(id)!;
        }
      } catch (err: any) {
        errors.push(`Source: ${err?.message || err}`);
      }
    }

    // 2. Post / edit / verify in Discord.
    let posted = false;
    if (!panel.enabled) {
      // Disabled panels are never posted; nothing else to do.
    } else if (!this.client?.isReady()) {
      errors.push('Discord bot is not running.');
      botDown = errors.length === 1;
    } else if (!panel.content.trim()) {
      errors.push(panel.source === 'url' ? 'Nothing fetched yet.' : 'The panel has no content.');
    } else {
      const rendered = renderStoredPanel(panel);
      if (rendered.error) errors.push(rendered.error);
      else {
        try {
          posted = await this.publish(panel, rendered, !!opts.repost);
        } catch (err: any) {
          errors.push(`Discord: ${describeError(err, panel.channel_id)}`);
        }
      }
    }

    // 3. Bookkeeping + log channel.
    const error = errors.join(' · ');
    const fails = !error ? 0 : botDown ? panel.fail_count : panel.fail_count + 1;
    setPanelState(id, { last_error: error, fail_count: fails, checked: true });
    if (error && fails === ALERT_AFTER_FAILS) {
      this.log(`🚨 Panel **${panel.name}** has failed ${fails} checks in a row: ${error}`
        + (panel.posted_hash ? ' The last good version stays posted.' : ''), true);
    } else if (!error && panel.fail_count >= ALERT_AFTER_FAILS) {
      this.log(`✅ Panel **${panel.name}** is working again.`);
    }
    if (posted && sourceChanged) this.log(`📋 Panel **${panel.name}** updated from its source (<#${panel.channel_id}>).`);
    return { ok: !error, posted, error };
  }

  /** Returns true if anything in Discord was created or edited. */
  private async publish(panel: Panel, rendered: RenderResult, repost: boolean): Promise<boolean> {
    const channel = await this.panelChannel(panel.channel_id);
    const hash = crypto.createHash('sha256').update(JSON.stringify({ c: channel.id, m: rendered.messages })).digest('hex');
    let ids: string[] = [];
    try { ids = JSON.parse(panel.message_ids || '[]'); } catch { /* treat as unposted */ }

    // Channel changed: remove the old messages before posting in the new one.
    if (ids.length && panel.posted_channel_id && panel.posted_channel_id !== channel.id) {
      await this.deleteMessages(panel.posted_channel_id, ids);
      ids = [];
    }

    let newIds: string[];
    if (repost) {
      await this.deleteMessages(channel.id, ids);
      newIds = await this.sendAll(channel, rendered.messages);
    } else if (ids.length && hash === panel.posted_hash && ids.length === rendered.messages.length) {
      // Unchanged: just confirm nobody deleted a message.
      if (!(await this.anyMissing(channel, ids))) return false;
      await this.deleteMessages(channel.id, ids);
      newIds = await this.sendAll(channel, rendered.messages);
    } else {
      newIds = await this.editInPlace(channel, ids, rendered.messages);
    }

    setPanelState(panel.id, { posted_hash: hash, posted_channel_id: channel.id, message_ids: JSON.stringify(newIds), posted: true });
    return true;
  }

  private payload(embeds: PanelEmbed[]) {
    return { content: '', embeds, allowedMentions: { parse: [] as [] } };
  }

  private async sendAll(channel: PanelChannel, messages: PanelEmbed[][]): Promise<string[]> {
    const ids: string[] = [];
    for (const m of messages) ids.push((await channel.send(this.payload(m))).id);
    return ids;
  }

  /**
   * Edits existing messages in order, appends extra ones and deletes surplus ones. If any
   * existing message is gone, everything is reposted so the order stays right.
   */
  private async editInPlace(channel: PanelChannel, ids: string[], messages: PanelEmbed[][]): Promise<string[]> {
    const kept: string[] = [];
    for (let i = 0; i < Math.min(ids.length, messages.length); i++) {
      try {
        await channel.messages.edit(ids[i], this.payload(messages[i]));
        kept.push(ids[i]);
      } catch (err) {
        if (err instanceof DiscordAPIError && err.code === UNKNOWN_MESSAGE) {
          await this.deleteMessages(channel.id, ids);
          return this.sendAll(channel, messages);
        }
        throw err;
      }
    }
    for (let i = ids.length; i < messages.length; i++) kept.push((await channel.send(this.payload(messages[i]))).id);
    if (ids.length > messages.length) await this.deleteMessages(channel.id, ids.slice(messages.length));
    return kept;
  }

  private async anyMissing(channel: PanelChannel, ids: string[]): Promise<boolean> {
    for (const id of ids) {
      try {
        await channel.messages.fetch({ message: id, force: true });
      } catch (err) {
        if (err instanceof DiscordAPIError && err.code === UNKNOWN_MESSAGE) return true;
        throw err;
      }
    }
    return false;
  }

  private async deleteMessages(channelId: string, ids: string[]): Promise<void> {
    if (!ids.length || !this.client?.isReady()) return;
    const ch = await this.client.channels.fetch(channelId).catch(() => null);
    if (!ch || !('messages' in ch) || !ch.isTextBased()) return;
    for (const id of ids) await ch.messages.delete(id).catch(() => {});
  }

  private async panelChannel(id: string): Promise<PanelChannel> {
    const ch = await this.client!.channels.fetch(id);
    if (!ch || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement)) {
      throw new Error('Panels can only be posted in text or announcement channels.');
    }
    if (ch.guildId !== getSettings().discord_guild_id) throw new Error('That channel is not in the configured server.');
    return ch;
  }

  /** Best-effort removal of a panel's messages (panel deleted or disabled). */
  removeMessages(id: number): Promise<void> {
    return this.queue(id, async () => {
      const panel = getPanel(id);
      if (!panel) return;
      let ids: string[] = [];
      try { ids = JSON.parse(panel.message_ids || '[]'); } catch { /* nothing */ }
      if (panel.posted_channel_id) await this.deleteMessages(panel.posted_channel_id, ids);
      setPanelState(id, { message_ids: '[]', posted_hash: '', posted_channel_id: '', last_error: '', fail_count: 0 });
    });
  }
}

export const panelSync = new PanelSync();
