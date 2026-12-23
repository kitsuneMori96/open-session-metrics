import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";

/** Normalized records read from an OpenCode database (v1 `session/message/part` or v2 `session_v2/session_message`). */
export interface SrcSession {
  id: string;
  parentId: string | null;
  project: string;
  directory: string;
  title: string | null;
  agent: string | null;
  provider: string | null;
  model: string | null;
  variant: string | null;
  created: number;
  updated: number;
  cost: number;
  tInput: number;
  tOutput: number;
  tReasoning: number;
  tCacheRead: number;
  tCacheWrite: number;
  additions: number;
  deletions: number;
  files: number;
  /** Credits consumed by this session (Qoder). Exact micro-credit value; 0 for USD sources. */
  creditsMicro?: number;
}

export interface SrcTurn {
  id: string;
  sessionId: string;
  seq: number;
  created: number;
  completed: number | null;
  role: "assistant" | "user" | "system" | "other";
  provider: string | null;
  model: string | null;
  variant: string | null;
  agent: string | null;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  finish: string | null;
  text: string;
  tools: SrcTool[];
  /** ordered content of the turn, for the transcript view (assistant turns only) */
  parts: SrcPart[];
  prompt: string | null;
  /** The model window this turn's context was measured against, when the source records it. */
  contextWindow?: number;
  /** Pricing gateway resolved for a third-party row: `nikoapi`, `null` for another provider, omitted for legacy rows. */
  gateway?: "nikoapi" | null;
  /** Credits billed for this turn (Qoder). `cost` carries the same number at display precision. */
  creditsMicro?: number;
  /** per-turn diff stats collected from tool metadata (set by the reader) */
  _add?: number;
  _del?: number;
  _files?: number;
  /** per-turn full-file `write` output, counted in lines (a different unit than a diff) */
  _write?: number;
}

/**
 * One item of a turn's content array, flattened. `text` holds the body of text and
 * reasoning parts; a tool part carries its call fields instead.
 */
export interface SrcPart {
  kind: "text" | "reasoning" | "tool";
  text: string;
  name: string;
  callId: string;
  status: string;
  title: string | null;
  /** raw JSON of the tool input, truncated (see PART_CAP) */
  input: string;
  output: string;
  exitCode: number | null;
  truncated: boolean;
  started: number | null;
  ended: number | null;
  /** characters the full body had before truncation — shown as "(Nc)" for reasoning */
  chars: number;
}

export interface SrcTool {
  turnId: string;
  sessionId: string;
  callId: string;
  name: string;
  status: string;
  started: number | null;
  ended: number | null;
  title: string | null;
  outputChars: number;
  additions: number;
  deletions: number;
  files: number;
  /** lines in a full-file `write`; NOT an incremental diff, so it never mixes with additions */
  writeLines: number;
  error: string | null;
  sig: string;
  /** first bytes of the JSON input — enough to recognise a `task` tool's target session */
  inputPreview: string | null;
  /** child session id when this tool spawned a sub-agent (`task`/`subagent`) */
  targetSession: string | null;
  /** absolute paths touched by this call — used to infer the real project lane */
  paths: string[];
}

export interface SrcEvent {
  sessionId: string;
  turnId: string | null;
  type: "compaction" | "idle" | "switch" | "error";
  at: number;
  reason: string | null;
  detail: string | null;
  /** compaction bookkeeping (source-provided, when present) */
  tokensBefore?: number | null;
  tokensAfter?: number | null;
  model?: string | null;
}

/**
 * The contract `build.ts` needs from a source. Two implementations exist:
 * `SourceReader` (OpenCode SQLite) and `QoderSource` (Qoder CLI JSONL).
 */
export interface SourceLike {
  readonly kind: "opencode" | "qoder";
  /** File or directory the records came from — recorded in `meta.sourceDb`. */
  readonly path: string;
  /** The unit `cost` is expressed in for this source. */
  readonly unit: "usd" | "credit";
  readonly schema: string;
  sessions(sessionIds?: Set<string>): SrcSession[];
  /** Every session id the source knows, without parsing any of them. */
  sessionIds(): string[];
  turns(sessionIds?: Set<string>): SrcTurn[];
  events(sessionIds?: Set<string>): SrcEvent[];
  patchFileCounts(sessionIds?: Set<string>): Map<string, { files: number; paths: string[] }>;
  maxMessageTime(): number;
  changedSessions(since: number): Set<string>;
  /**
   * Cheap fingerprint of the source's on-disk state, for sources backed by one
   * file (or a small set of sidecars). When it matches what the store recorded
   * beside `sourceMaxTime`, the source has not been written since the last build
   * and `changedSessions` (a full scan of `session_message`) can be skipped.
   * Sources that walk a directory tree need no stamp: their own scan is the check.
   */
  sourceStamp?(): string | null;
  close(): void;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Body caps for the transcript table. Text and reasoning are rendered in full
 * (wrapped) in the messages panel, tool input as one row per key, and tool output
 * cut to 40 lines — nothing past these lengths can ever be displayed, and the caps
 * are what keep a 234 MB source from becoming a 234 MB copy of itself.
 */
export const PART_CAP = { text: 2000, reasoning: 2000, input: 1500, output: 3000 } as const;

/** A text/reasoning part; `chars` keeps the pre-truncation length for the "(Nc)" hint. */
export function bodyPart(kind: "text" | "reasoning", body: string): SrcPart {
  const trimmed = body.trim();
  return {
    kind,
    text: trimmed.slice(0, kind === "reasoning" ? PART_CAP.reasoning : PART_CAP.text),
    name: "",
    callId: "",
    status: "",
    title: null,
    input: "",
    output: "",
    exitCode: null,
    truncated: trimmed.length > (kind === "reasoning" ? PART_CAP.reasoning : PART_CAP.text),
    started: null,
    ended: null,
    chars: trimmed.length,
  };
}

function parse(json: string): any {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Last path segment of a worktree/directory, used as the ECG lane name. */
export function projectName(directory: string | null | undefined): string {
  if (!directory) return "unknown";
  const trimmed = directory.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/") return "/";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/** Absolute paths a tool call touched (explicit fields, diff file list, shell command tokens). */
export function pathsOf(input: any, files: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v !== "string") return;
    // Windows transcripts hand back `D:\Download\…`, which is just as absolute as
    // `/home/…`; refusing it would report a Windows session as having edited nothing.
    if (v.startsWith("/") && v.length > 1) out.push(v);
    else if (/^[A-Za-z]:[\\/].{2,}/.test(v)) out.push(v);
  };
  push(input?.path);
  push(input?.filePath);
  push(input?.file_path);
  push(input?.notebookPath);
  push(input?.notebook_path);
  if (Array.isArray(input?.paths)) input.paths.forEach(push);
  if (Array.isArray(files)) for (const f of files) push(typeof f === "string" ? f : (f?.file ?? f?.path));
  const cmd = input?.command;
  if (typeof cmd === "string") {
    // Restricted charset: API route literals inside a command (`/workspace/global?directory=…`)
    // would otherwise be voted in as a project lane.
    for (const m of cmd.matchAll(/\/(?:home|Users|mnt|srv|opt|root|var|workspace)\/[\w.+\-@/]{2,}/g))
      out.push(m[0]);
  }
  return out;
}

function fileStats(files: any): { additions: number; deletions: number; files: number } {
  if (!Array.isArray(files)) return { additions: 0, deletions: 0, files: 0 };
  let a = 0;
  let d = 0;
  for (const f of files) {
    a += num(f?.additions);
    d += num(f?.deletions);
  }
  return { additions: a, deletions: d, files: files.length };
}

/**
 * additions/deletions from a unified diff.
 *
 * Hunk-header bookkeeping matters: `Index:` / `===` / `---` / `+++` lines precede
 * the first `@@`, so we only count inside a hunk body. That keeps a removed line
 * whose own text begins with `-` (rendered `--- foo`) from being read as a header.
 */
function diffStats(patch: unknown): { additions: number; deletions: number } {
  if (typeof patch !== "string" || !patch) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Lines in a full-file write. Semantically a file size, not an increment. */
function contentLines(content: unknown): number {
  if (typeof content !== "string" || !content) return 0;
  return content.split("\n").length;
}

/** The unified diff a v2 tool call produced, if any (`filediff` is the structured form). */
function patchOf(metadata: any): unknown {
  return metadata?.filediff?.patch ?? metadata?.diff ?? null;
}

/** The single file a v2 edit/write call touched. */
function touchedFile(metadata: any, input: any): string | null {
  const f = metadata?.filediff?.file;
  if (typeof f === "string" && f) return f;
  const g = input?.filePath ?? input?.file_path ?? input?.path;
  return typeof g === "string" && g ? g : null;
}

export function hashSig(name: string, input: unknown): string {
  const raw = JSON.stringify(input ?? {});
  let h = 2166136261;
  const key = name + "|" + raw.slice(0, 400);
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${name}:${(h >>> 0).toString(36)}`;
}

const SESSION_ID_RE = /ses_[A-Za-z0-9]{4,}/;

export class SourceReader implements SourceLike {
  readonly kind = "opencode" as const;
  readonly unit = "usd" as const;
  readonly path: string;
  private db: DatabaseSync;
  readonly schema: "v1" | "v2";
  /** v2 grew a separate part table; older v2 rows still inline their parts in `data.content`. */
  private readonly hasPartStream: boolean;
  /**
   * Message high-water mark from a `changedSessions` scan on this connection.
   * The incremental tick asks `changedSessions` and then `maxMessageTime` on the
   * same reader; reusing the scanned max skips a second full pass over the table.
   * A write that lands after the scan is still caught by the next tick because
   * the stored watermark stops at what this snapshot saw.
   */
  private scannedMsgMax: number | null = null;
  /** Source fingerprint captured before the `changedSessions` scan that set the max above. */
  private scannedStamp: string | null = null;

  constructor(dbPath: string) {
    this.path = dbPath;
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    const hasV2 = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_v2'")
      .get();
    const rows = hasV2
      ? (this.db.prepare("SELECT COUNT(*) AS c FROM session_v2").get() as { c: number }).c
      : 0;
    this.schema = rows > 0 ? "v2" : "v1";
    this.hasPartStream = !!this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_part'")
      .get();
  }

  close() {
    this.db.close();
  }

  /**
   * Fingerprint of the database file and its sidecars (WAL / rollback journal).
   * Read-only and constant-time — unlike `changedSessions`, it never touches
   * `session_message`. `statSync` follows the `opencode.db` symlink and the WAL
   * sits beside the path SQLite was opened with, so statting `${path}-wal`
   * reads the same sidecar the writer uses.
   *
   * mtime alone is not enough on filesystems with coarse timestamps: size and
   * change time move on almost every commit, and a same-size rewrite inside one
   * tick still bumps ctime. Missing sidecars are part of the fingerprint too,
   * because their creation (first WAL write) or removal (checkpoint) is a change.
   */
  sourceStamp(): string | null {
    try {
      const parts: string[] = [];
      for (const suffix of ["", "-wal", "-journal"]) {
        try {
          const s = statSync(this.path + suffix);
          parts.push(`${suffix || "db"}:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`);
        } catch {
          parts.push(`${suffix || "db"}:missing`);
        }
      }
      return parts.join("|");
    } catch {
      return null;
    }
  }

  /**
   * Watermark: the newest source timestamp, covering both message writes and
   * session-row updates. Only when *both* are below it is the metrics db fresh —
   * otherwise a session whose row was touched without a new message would be
   * re-materialized on every tick, forever.
   */
  maxMessageTime(): number {
    const msgTable = this.schema === "v2" ? "session_message" : "message";
    const msgCol = this.schema === "v2" ? "time_updated" : "time_created";
    // `changedSessions` already walked the message table on this reader and
    // recorded the max of every row above the watermark; use that snapshot
    // instead of scanning the whole table a second time — but only while the
    // source files still match the stamp taken before that walk. A write in
    // between must not be marked as already covered by the older max.
    const hintValid =
      this.scannedMsgMax != null &&
      this.scannedStamp != null &&
      this.scannedStamp === this.sourceStamp();
    const msgMax = hintValid
      ? this.scannedMsgMax!
      : ((this.db.prepare(`SELECT MAX(${msgCol}) AS m FROM ${msgTable}`).get() as { m: number | null })?.m ??
        0);
    let sessMax = 0;
    try {
      sessMax =
        (this.db.prepare("SELECT MAX(time_updated) AS m FROM session_v2").get() as { m: number | null })?.m ??
        0;
    } catch {
      /* legacy schema */
    }
    return Math.max(msgMax, sessMax);
  }

  /**
   * Sessions touched after `since` (message writes + session row updates).
   * Used to re-materialize only what changed instead of reparsing 500 MB.
   */
  changedSessions(since: number): Set<string> {
    const out = new Set<string>();
    if (since <= 0) return out;
    const msgTable = this.schema === "v2" ? "session_message" : "message";
    const msgCol = this.schema === "v2" ? "time_updated" : "time_created";
    // Capture the fingerprint *before* scanning: a concurrent write lands after
    // this stamp and makes `maxMessageTime` re-read (and the next tick re-scan).
    const scanStamp = this.sourceStamp();
    let msgMax = 0;
    // One pass returns both the dirty session ids and the newest row timestamp;
    // `maxMessageTime` then reuses `scannedMsgMax` instead of scanning again.
    for (const r of this.db
      .prepare(`SELECT session_id, ${msgCol} AS t FROM ${msgTable} WHERE ${msgCol} > ?`)
      .all(since) as any[]) {
      if (r.session_id) out.add(String(r.session_id));
      const t = num(r.t);
      if (t > msgMax) msgMax = t;
    }
    // If nothing is above `since`, the previous watermark is still the safe
    // high-water mark for the snapshot (deleted rows must not lower it).
    this.scannedStamp = scanStamp;
    this.scannedMsgMax = msgMax > 0 ? msgMax : since;
    const sessTable = this.schema === "v2" ? "session_v2" : "session";
    try {
      for (const r of this.db
        .prepare(`SELECT id FROM ${sessTable} WHERE time_updated > ?`)
        .all(since) as any[]) {
        if (r.id) out.add(String(r.id));
      }
    } catch {
      /* legacy schema without time_updated on session — message scan above is enough */
    }
    return out;
  }

  /** Every session id the source knows, without parsing any transcript. */
  sessionIds(): string[] {
    const table = this.schema === "v2" ? "session_v2" : "session";
    return (this.db.prepare(`SELECT id FROM ${table} ORDER BY time_created ASC`).all() as any[]).map((r) =>
      String(r.id),
    );
  }

  sessions(sessionIds?: Set<string>): SrcSession[] {
    const table = this.schema === "v2" ? "session_v2" : "session";
    const where = sessionIds ? `WHERE s.id IN (${[...sessionIds].map(() => "?").join(",")})` : "";
    const args = sessionIds ? [...sessionIds] : [];
    const rows = this.db
      .prepare(
        `SELECT s.id, s.parent_id, s.project_id, s.title, s.directory, s.agent, s.model,
                s.time_created, s.time_updated, s.cost,
                p.name AS project_name, p.worktree AS project_worktree
         FROM ${table} s LEFT JOIN project p ON p.id = s.project_id ${where}`,
      )
      .all(...args) as any[];

    const agg = new Map<
      string,
      { input: number; output: number; reasoning: number; cr: number; cw: number; a: number; d: number }
    >();
    if (this.schema === "v2") {
      for (const r of this.db
        .prepare(
          `SELECT id AS sid, tokens_input AS i, tokens_output AS o, tokens_reasoning AS r,
                  tokens_cache_read AS cr, tokens_cache_write AS cw,
                  summary_additions AS a, summary_deletions AS d
           FROM session_v2 ${sessionIds ? `WHERE id IN (${[...sessionIds].map(() => "?").join(",")})` : ""}`,
        )
        .all(...args) as any[]) {
        agg.set(r.sid, {
          input: num(r.i),
          output: num(r.o),
          reasoning: num(r.r),
          cr: num(r.cr),
          cw: num(r.cw),
          a: num(r.a),
          d: num(r.d),
        });
      }
    }

    return rows.map((r) => {
      const model = this.schema === "v2" ? parse(r.model) : null;
      const a = agg.get(r.id);
      const directory = r.directory ?? r.project_worktree ?? "/";
      return {
        id: r.id,
        parentId: r.parent_id ?? null,
        project: r.project_name?.trim() || projectName(directory),
        directory,
        title: r.title ?? null,
        agent: r.agent ?? null,
        provider: model?.providerID ?? null,
        model: model?.id ?? (typeof r.model === "string" ? r.model : null),
        variant: model?.variant ?? null,
        created: num(r.time_created),
        updated: num(r.time_updated),
        cost: num(r.cost),
        tInput: a?.input ?? 0,
        tOutput: a?.output ?? 0,
        tReasoning: a?.reasoning ?? 0,
        tCacheRead: a?.cr ?? 0,
        tCacheWrite: a?.cw ?? 0,
        additions: a?.a ?? 0,
        deletions: a?.d ?? 0,
        files: 0,
      } satisfies SrcSession;
    });
  }

  turns(sessionIds?: Set<string>): SrcTurn[] {
    return this.schema === "v2" ? this.turnsV2(sessionIds) : this.turnsV1(sessionIds);
  }

  /**
   * Files touched per session, recovered from v1 `part` patch records.
   * The v2 message stream has no patch parts, but the legacy table is still
   * populated for sessions that started life on v1 — worth reading because it is
   * the only diff signal for ~46 sessions.
   */
  patchFileCounts(sessionIds?: Set<string>): Map<string, { files: number; paths: string[] }> {
    const out = new Map<string, { files: number; paths: string[] }>();
    const has = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='part'").get();
    if (!has) return out;
    let rows: any[] = [];
    try {
      const where = sessionIds
        ? `WHERE session_id IN (${[...sessionIds].map(() => "?").join(",")}) AND `
        : "WHERE ";
      const args = sessionIds ? [...sessionIds] : [];
      rows = this.db
        .prepare(`SELECT session_id, data FROM part ${where}data LIKE '%"patch"%'`)
        .all(...args) as any[];
    } catch {
      return out;
    }
    for (const row of rows) {
      const d = parse(row.data);
      if (!d || d.type !== "patch") continue;
      const files = Array.isArray(d.files) ? d.files.map((f: unknown) => String(f)) : [];
      if (!files.length) continue;
      const cur = out.get(row.session_id) ?? { files: 0, paths: [] };
      for (const f of files) if (!cur.paths.includes(f)) cur.paths.push(f);
      cur.files = cur.paths.length;
      out.set(row.session_id, cur);
    }
    return out;
  }

  /**
   * Parts appended to `session_part` (v2's newer writer) keyed by message id, ordered by
   * `ordinal` so text/reasoning/tool interleaving matches the transcript. The JSON payload
   * uses the same shape as an inline `data.content` item, with the part time lifted from
   * the row (`time_created`) when the payload omits it.
   */
  private loadSessionParts(ids: string[]): Map<string, any[]> {
    const out = new Map<string, any[]>();
    if (!this.hasPartStream || !ids.length) return out;
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const ph = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT message_id, time_created, data FROM session_part WHERE message_id IN (${ph}) ORDER BY message_id, ordinal`,
        )
        .all(...chunk) as any[];
      for (const row of rows) {
        const d = parse(row.data);
        if (!d) continue;
        if (!d.time) d.time = { created: row.time_created };
        const list = out.get(String(row.message_id)) ?? [];
        list.push(d);
        out.set(String(row.message_id), list);
      }
    }
    return out;
  }

  private turnsV2(sessionIds?: Set<string>): SrcTurn[] {
    const where = sessionIds ? `WHERE session_id IN (${[...sessionIds].map(() => "?").join(",")})` : "";
    const args = sessionIds ? [...sessionIds] : [];
    const rows = this.db
      .prepare(
        `SELECT id, session_id, seq, type, time_created, time_updated, data FROM session_message ${where} ORDER BY time_created ASC, seq ASC`,
      )
      .all(...args) as any[];

    const partsByMsg = this.loadSessionParts(rows.map((r) => String(r.id)));

    const out: SrcTurn[] = [];
    for (const row of rows) {
      const d = parse(row.data);
      if (!d) continue;
      const type: string = row.type;
      if (type === "compaction" || type === "idle" || type === "model-switched" || type === "agent-switched")
        continue;

      const isUser = type === "user";
      // Newer writers keep `content: []` on the message and append parts to `session_part`;
      // reading only the inline array silently turns every tool call of those sessions into zero.
      const content = partsByMsg.get(String(row.id)) ?? (Array.isArray(d.content) ? d.content : []);
      const tools: SrcTool[] = [];
      const parts: SrcPart[] = [];
      let text = "";
      let additions = 0;
      let deletions = 0;
      let files = 0;
      let writeLines = 0;

      for (const item of content) {
        if (item?.type === "text") {
          const body = item.text ?? "";
          text += body;
          if (!isUser && body.trim()) parts.push(bodyPart("text", body));
          continue;
        }
        if (item?.type === "reasoning") {
          const body = item.text ?? "";
          if (!isUser && body.trim()) parts.push(bodyPart("reasoning", body));
          continue;
        }
        if (item?.type === "tool") {
          const st = item.state ?? {};
          const name = item.name ?? "unknown";
          // v1 kept a `files:[{additions,deletions}]` list; v2 stores the raw patch and
          // omits that list, which is why the diff signal used to read as zero.
          const legacy = fileStats(st.metadata?.files);
          const diff = diffStats(patchOf(st.metadata));
          const touched = touchedFile(st.metadata, st.input);
          const toolAdd = Math.max(diff.additions, legacy.additions);
          const toolDel = Math.max(diff.deletions, legacy.deletions);
          const toolFiles = Math.max(legacy.files, touched ? 1 : 0);
          const toolWrite = name === "write" ? contentLines(st.input?.content) : 0;
          additions += toolAdd;
          deletions += toolDel;
          files += toolFiles;
          writeLines += toolWrite;
          const outputText =
            st.error?.message ??
            st.metadata?.output ??
            st.output ??
            (st.content ?? []).map((c: any) => c?.text ?? "").join("\n");
          const started = item.time?.created ?? st.time?.start ?? st.time?.created ?? null;
          const ended = item.time?.completed ?? st.time?.end ?? st.time?.completed ?? null;
          const inputPreview = st.input ? JSON.stringify(st.input).slice(0, 400) : null;
          tools.push({
            turnId: row.id,
            sessionId: row.session_id,
            callId: item.id ?? "",
            name,
            status: st.status ?? "pending",
            started,
            ended,
            title: st.title ?? null,
            outputChars: typeof outputText === "string" ? outputText.length : 0,
            additions: toolAdd,
            deletions: toolDel,
            files: toolFiles,
            writeLines: toolWrite,
            error: st.status === "error" ? (st.error?.message ?? "tool error") : null,
            sig: hashSig(name, st.input),
            inputPreview,
            paths: pathsOf(st.input, st.metadata?.files),
            targetSession: inputPreview ? (SESSION_ID_RE.exec(inputPreview)?.[0] ?? null) : null,
          });
          if (!isUser) {
            parts.push({
              kind: "tool",
              text: "",
              name,
              callId: item.id ?? "",
              status: st.status ?? "pending",
              title: st.title ?? null,
              input: (st.input ? JSON.stringify(st.input) : "").slice(0, PART_CAP.input),
              output: (typeof outputText === "string" ? outputText : "").slice(0, PART_CAP.output),
              exitCode: st.metadata?.exit ?? st.metadata?.exitCode ?? null,
              truncated: st.metadata?.truncated ?? false,
              started,
              ended,
              chars: typeof outputText === "string" ? outputText.length : 0,
            });
          }
        }
      }

      const tk = d.tokens ?? {};
      const created = d.time?.created ?? row.time_created;
      const completed = d.time?.completed ?? d.time?.streamed ?? (type === "assistant" ? null : created);
      if (isUser) {
        out.push({
          id: row.id,
          sessionId: row.session_id,
          seq: num(row.seq),
          created,
          completed,
          role: "user",
          provider: null,
          model: d.model?.id ?? null,
          variant: null,
          agent: d.agent ?? null,
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          finish: null,
          text: d.text ?? text,
          tools: [],
          parts: [],
          prompt: (d.text ?? text).slice(0, 400),
        });
        continue;
      }
      if (type !== "assistant") continue;

      out.push({
        id: row.id,
        sessionId: row.session_id,
        seq: num(row.seq),
        created,
        completed,
        role: "assistant",
        provider: d.model?.providerID ?? null,
        model: d.model?.id ?? null,
        variant: d.model?.variant ?? null,
        agent: d.agent ?? null,
        input: num(tk.input),
        output: num(tk.output),
        reasoning: num(tk.reasoning),
        cacheRead: num(tk.cache?.read),
        cacheWrite: num(tk.cache?.write),
        cost: num(d.cost),
        finish: d.finish ?? d.rawFinish ?? null,
        text,
        tools,
        parts,
        prompt: null,
        _add: additions,
        _del: deletions,
        _files: files,
        _write: writeLines,
      });
    }
    return out;
  }

  private turnsV1(sessionIds?: Set<string>): SrcTurn[] {
    const where = sessionIds ? `WHERE m.session_id IN (${[...sessionIds].map(() => "?").join(",")})` : "";
    const args = sessionIds ? [...sessionIds] : [];
    const msgs = this.db
      .prepare(
        `SELECT m.id, m.session_id, m.data, m.time_created FROM message m ${where} ORDER BY m.time_created ASC`,
      )
      .all(...args) as any[];

    const partsByMsg = new Map<string, any[]>();
    if (msgs.length) {
      const ids = msgs.map((m) => m.id);
      const ph = ids.map(() => "?").join(",");
      for (const p of this.db
        .prepare(`SELECT message_id, data FROM part WHERE message_id IN (${ph}) ORDER BY rowid ASC`)
        .all(...ids) as any[]) {
        const d = parse(p.data);
        if (!d) continue;
        if (!partsByMsg.has(p.message_id)) partsByMsg.set(p.message_id, []);
        partsByMsg.get(p.message_id)!.push(d);
      }
    }

    const out: SrcTurn[] = [];
    for (const row of msgs) {
      const d = parse(row.data);
      if (!d) continue;
      const rawParts = partsByMsg.get(row.id) ?? [];
      const role: string = d.role ?? "assistant";
      const isAssistant = role === "assistant";
      const tools: SrcTool[] = [];
      const parts: SrcPart[] = [];
      let text = "";
      let files = 0;
      let writeLines = 0;
      for (const p of rawParts) {
        if (p.type === "text") {
          const body = p.text ?? "";
          text += body;
          if (isAssistant && body.trim()) parts.push(bodyPart("text", body));
          continue;
        }
        if (p.type === "reasoning") {
          const body = p.text ?? "";
          if (isAssistant && body.trim()) parts.push(bodyPart("reasoning", body));
          continue;
        }
        if (p.type === "tool") {
          const st = p.state ?? {};
          const name = p.tool ?? "unknown";
          // Legacy parts also carry the unified diff in `metadata`, so both schemas
          // funnel through the same parser instead of only the v1 `patch` records.
          const diff = diffStats(patchOf(st.metadata));
          const touched = touchedFile(st.metadata, st.input);
          const started = st.time?.start ?? p.time?.start ?? null;
          const ended = st.time?.end ?? p.time?.end ?? null;
          const inputPreview = st.input ? JSON.stringify(st.input).slice(0, 400) : null;
          const toolFiles = Math.max(Array.isArray(p.files) ? p.files.length : 0, touched ? 1 : 0);
          const toolWrite = name === "write" ? contentLines(st.input?.content) : 0;
          files += toolFiles;
          writeLines += toolWrite;
          tools.push({
            turnId: row.id,
            sessionId: row.session_id,
            callId: p.callID ?? "",
            name,
            status: st.status ?? "pending",
            started,
            ended,
            title: st.title ?? null,
            outputChars: (st.output ?? "").length,
            additions: diff.additions,
            deletions: diff.deletions,
            files: toolFiles,
            writeLines: toolWrite,
            error: st.status === "error" ? (st.error ?? st.output ?? "tool error") : null,
            sig: hashSig(name, st.input),
            inputPreview,
            paths: pathsOf(st.input, p.files),
            targetSession: inputPreview ? (SESSION_ID_RE.exec(inputPreview)?.[0] ?? null) : null,
          });
          if (isAssistant) {
            const outText = typeof st.output === "string" ? st.output : "";
            parts.push({
              kind: "tool",
              text: "",
              name,
              callId: p.callID ?? "",
              status: st.status ?? "pending",
              title: st.title ?? null,
              input: (st.input ? JSON.stringify(st.input) : "").slice(0, PART_CAP.input),
              output: outText.slice(0, PART_CAP.output),
              exitCode: st.metadata?.exit ?? st.metadata?.exitCode ?? null,
              truncated: st.metadata?.truncated ?? false,
              started,
              ended,
              chars: outText.length,
            });
          }
        }
      }
      const tk = d.tokens ?? {};
      out.push({
        id: row.id,
        sessionId: row.session_id,
        seq: out.length,
        created: d.time?.created ?? row.time_created,
        completed: d.time?.completed ?? null,
        role: role === "user" ? "user" : role === "assistant" ? "assistant" : "other",
        provider: d.providerID ?? null,
        model: d.modelID ?? d.model ?? null,
        variant: null,
        agent: d.agent ?? null,
        input: tk.input ?? d.usage?.input_tokens ?? 0,
        output: tk.output ?? d.usage?.output_tokens ?? 0,
        reasoning: tk.reasoning ?? 0,
        cacheRead: tk.cache?.read ?? d.usage?.cache_read_input_tokens ?? 0,
        cacheWrite: tk.cache?.write ?? d.usage?.cache_write_input_tokens ?? 0,
        cost: num(d.cost),
        finish: d.finish ?? d.stop_reason ?? null,
        text,
        tools,
        parts: isAssistant ? parts : [],
        prompt: role === "user" ? text.slice(0, 400) : null,
        _add: tools.reduce((a, t) => a + t.additions, 0),
        _del: tools.reduce((a, t) => a + t.deletions, 0),
        _files: files,
        _write: writeLines,
      } as SrcTurn);
    }
    return out;
  }

  events(sessionIds?: Set<string>): SrcEvent[] {
    const out: SrcEvent[] = [];
    if (this.schema === "v2") {
      const where = sessionIds
        ? `WHERE session_id IN (${[...sessionIds].map(() => "?").join(",")}) AND`
        : "WHERE";
      const args = sessionIds ? [...sessionIds] : [];
      const rows = this.db
        .prepare(
          `SELECT id, session_id, seq, type, time_created, data FROM session_message
           ${where} type IN ('compaction','idle','model-switched','agent-switched') ORDER BY time_created ASC`,
        )
        .all(...args) as any[];
      for (const r of rows) {
        const d = parse(r.data) ?? {};
        const type: SrcEvent["type"] =
          r.type === "compaction"
            ? "compaction"
            : r.type === "idle"
              ? d.outcome === "failed"
                ? "error"
                : "idle"
              : "switch";
        out.push({
          sessionId: r.session_id,
          turnId: null,
          type,
          at: d.time?.created ?? r.time_created,
          reason: d.reason ?? d.outcome ?? d.error?.type ?? null,
          detail:
            r.type === "compaction"
              ? (d.summary ?? "").slice(0, 600)
              : (d.error?.message ?? d.outcome ?? null),
          tokensBefore: num(d.tokens?.input) || num(d.tokens?.cache?.read) || null,
          model: d.model?.id ?? null,
        });
      }
    } else {
      const rows = this.db
        .prepare(
          "SELECT session_id, message_id, data FROM part WHERE data LIKE '%\"compaction\"%' LIMIT 20000",
        )
        .all() as any[];
      for (const r of rows) {
        const d = parse(r.data);
        if (d?.type !== "compaction") continue;
        if (sessionIds && !sessionIds.has(r.session_id)) continue;
        out.push({
          sessionId: r.session_id,
          turnId: r.message_id,
          type: "compaction",
          at: d.time?.created ?? 0,
          reason: d.reason ?? null,
          detail: (d.text ?? "").slice(0, 600),
        });
      }
    }
    return out;
  }
}
