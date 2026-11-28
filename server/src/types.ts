export type UserRole = 'admin';

export interface User {
  id: number;
  username: string;
  password_hash: string;
  role: UserRole;
  discord_id: string;
  discord_username: string;
  created_at: string;
}

export interface AuthTokenPayload {
  userId: number;
  username: string;
  role: UserRole;
}

export type SubjectType = 'role' | 'user';

export interface ManagedContainer {
  id: number;
  container_name: string;
  display_name: string;
  description: string;
  created_at: string;
}

export interface ContainerGrant {
  id: number;
  container_id: number;
  subject_type: SubjectType;
  subject_id: string;
  subject_name: string;
  can_view: number;
  /** 1 when any of can_start/can_stop/can_restart is set (kept in sync on save). */
  can_control: number;
  can_start: number;
  can_stop: number;
  can_restart: number;
  can_logs: number;
}

export interface Script {
  id: number;
  command_name: string;
  description: string;
  container_id: number | null;
  working_dir: string;
  body: string;
  timeout_sec: number;
  require_confirm: number;
  ephemeral_output: number;
  enabled: number;
  /** JSON ScriptOption[] */
  options_json: string;
  created_at: string;
  updated_at: string;
}

/** A Discord slash-command option whose value must be one of a fixed list. */
export interface ScriptOption {
  name: string;          // discord option name, [a-z0-9_-]{1,32}; env var SW_OPT_<NAME>
  description: string;
  required: boolean;
  choices: Array<{ label: string; value: string }>;
}

export interface SubjectRef {
  subject_type: SubjectType;
  subject_id: string;
  subject_name: string;
}

export type RunStatus = 'running' | 'success' | 'failed' | 'timeout' | 'error';

export interface ScriptRun {
  id: number;
  script_id: number | null;
  command_name: string;
  triggered_by: string;
  triggered_by_id: string;
  source: 'discord' | 'web';
  status: RunStatus;
  exit_code: number | null;
  output: string;
  started_at: string;
  finished_at: string | null;
}

export interface VikunjaProjectMap {
  id: number;
  key: string;
  display_name: string;
  vikunja_project_id: number;
  channel_id: string;
  enabled: number;
  container_id: number | null;
  /** JSON number[] — labels offered in the triage dropdown (empty = all, first 25) */
  label_ids: string;
  /** JSON Partial<Record<RequestStatus, number>> — Vikunja bucket id behind each status button */
  status_buckets: string;
}

export type RequestStatus = 'todo' | 'doing' | 'done' | 'not_possible';
export const REQUEST_STATUSES: RequestStatus[] = ['todo', 'doing', 'done', 'not_possible'];

export interface FeatureRequest {
  id: number;
  project_map_id: number;
  vikunja_task_id: number;
  thread_id: string;
  requester_id: string;
  requester_name: string;
  title: string;
  done: number;
  bucket_id: number;
  triage_message_id: string;
  /** '' = unknown, or the task sits in a column that isn't mapped to a status */
  status: RequestStatus | '';
  created_at: string;
}

export type PanelSource = 'manual' | 'url';

/** A Discord embed message (or several) kept in sync with markdown, typed in or fetched from a URL. */
export interface Panel {
  id: number;
  name: string;
  channel_id: string;
  source: PanelSource;
  /** URL as entered (github.com blob link or raw link); empty for manual panels. */
  source_url: string;
  /** Manual markdown, or the last successfully fetched file for URL panels. */
  content: string;
  color: number;
  footer: string;
  enabled: number;
  etag: string;
  /** Hash of what is currently posted (channel + rendered embeds); unchanged → no edit. */
  posted_hash: string;
  posted_channel_id: string;
  /** JSON string[] of Discord message ids, in order. */
  message_ids: string;
  content_updated_at: string | null;
  last_checked_at: string | null;
  last_posted_at: string | null;
  last_error: string;
  fail_count: number;
  created_at: string;
  updated_at: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  source: 'discord' | 'web' | 'system';
  action: string;
  target: string;
  detail: string;
}
