import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { DATA_DIR, SOURCE_KIND, metricsDbPath, type SourceKind } from "../config";
import { build, type BuildReport } from "./build";
import { openMetrics, getMeta, getMetaNumber, setMeta, SCHEMA_SIG, ETL_VERSION } from "./schema";
import { openSource } from "../source-select";
import type { SourceLike } from "../source";

/**
 * One reader per source.
 *
 * Two stores coexist — `metrics.db` for OpenCode, `metrics-qoder.db` for Qoder —
 * and each keeps its own handle, watermark and build lock. A handle is keyed by
 * source rather than by path so a rebuild in another process (`pnpm materialize`)
 * closes exactly the reader that went stale.
 */
interface Slot {
  handle: DatabaseSync | null;
  stat: string | null;
}

const slots = new Map<SourceKind, Slot>();

function slotOf(kind: SourceKind): Slot {
  let slot = slots.get(kind);
  if (!slot) {
    slot = { handle: null, stat: null };
    slots.set(kind, slot);
  }
  return slot;
}

function fileIdentity(kind: SourceKind): string {
  try {
    const st = statSync(metricsDbPath(kind));
    return `${st.dev}:${st.ino}`;
  } catch {
    return "missing";
  }
}

/** True once a source has been materialized at least once. */
export const hasStore = (kind: SourceKind = SOURCE_KIND): boolean => existsSync(metricsDbPath(kind));

/**
 * The metrics db is opened lazily and *re-validated* on every access: a
 * `pnpm materialize` in another process swaps the file underneath us, and a
 * stale handle would silently serve the previous snapshot (or crash on a new
 * column). If the inode changed, we reopen.
 */
export function current(kind: SourceKind = SOURCE_KIND): DatabaseSync {
  mkdirSync(DATA_DIR, { recursive: true });
  const slot = slotOf(kind);
  const id = fileIdentity(kind);
  if (slot.handle && slot.stat !== id) {
    closeReader(kind);
  }
  if (!slot.handle) {
    slot.handle = openMetrics(metricsDbPath(kind));
    slot.stat = id;
  }
  return slot.handle;
}

export function closeReader(kind?: SourceKind) {
  const kinds = kind ? [kind] : [...slots.keys()];
  for (const k of kinds) {
    const slot = slotOf(k);
    try {
      slot.handle?.close();
    } catch {
      /* already closed */
    }
    slot.handle = null;
    slot.stat = null;
  }
}

/**
 * Rebuild one source's metrics database.
 * - `full`: parse everything into a side file and swap it in atomically, so
 *   readers never see a half-dropped schema.
 * - `incremental` (default when a store already exists): re-materialize only
 *   the sessions touched since the stored watermark, in place (WAL keeps readers
 *   live). A handful of milliseconds instead of a multi-second full parse.
 */
export async function rebuild(
  kind: SourceKind = SOURCE_KIND,
  opts: { full?: boolean } = {},
): Promise<BuildReport> {
  mkdirSync(DATA_DIR, { recursive: true });
  // `full: false` is an explicit request for the incremental path, so the schema check
  // cannot be expressed as a `??` default — a layout change always wins.
  if (opts.full === true || !hasStore(kind) || schemaStale(kind)) return fullRebuild(kind);
  return incrementalRebuild(kind);
}

/** True when the store was written by a build with a different table layout or extractor. */
function schemaStale(kind: SourceKind): boolean {
  try {
    const db = current(kind);
    return getMeta(db, "schemaSig") !== SCHEMA_SIG || getMeta(db, "etlVersion") !== String(ETL_VERSION);
  } catch {
    return true;
  }
}

/** The side file a full rebuild writes into before it is swapped in. */
const nextFile = (kind: SourceKind) => `${metricsDbPath(kind)}.next`;

async function fullRebuild(kind: SourceKind): Promise<BuildReport> {
  const next = nextFile(kind);
  for (const suffix of ["", "-wal", "-shm"])
    if (existsSync(next + suffix)) rmSync(next + suffix, { force: true });

  const writer = new DatabaseSync(next);
  writer.exec("PRAGMA journal_mode = WAL");
  const src = openSource(kind);
  let report: BuildReport;
  try {
    report = await build(writer, { mode: "full", kind, reader: src });
  } finally {
    src.close();
    writer.close();
  }

  closeReader(kind);
  const target = metricsDbPath(kind);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(target + suffix, { force: true });
  renameSync(next, target);
  return report;
}

/**
 * The sessions one tick owes the store: everything touched since the watermark,
 * plus every source session the store has never seen.
 *
 * The watermark is one number across the whole source, but a source can gain a
 * tree after a build — another Windows profile, the CN build's `~/.qoder-cn`.
 * Sessions in that tree were written before the watermark and would stay
 * invisible forever if mtime were the only criterion. An id the store does not
 * hold cannot be "unchanged", so it is always picked up.
 */
export function tickScope(
  touched: ReadonlySet<string>,
  present: Iterable<string>,
  known: ReadonlySet<string>,
): Set<string> {
  const out = new Set(touched);
  for (const id of present) if (!known.has(id)) out.add(id);
  return out;
}

const EMPTY_REPORT = (schema: string, ms = 0): BuildReport => ({
  mode: "incremental",
  schema,
  sessions: 0,
  turns: 0,
  tools: 0,
  parts: 0,
  events: 0,
  flow: 0,
  heat: 0,
  models: 0,
  ms,
});

/**
 * The body of one incremental tick, against an open store and reader.
 *
 * A file-backed source whose on-disk fingerprint still equals the one recorded
 * with the watermark has not been written since the last build, so the
 * `changedSessions` scan (a full pass over `session_message` to find rows newer
 * than the watermark) is skipped entirely. Nothing can have changed, including
 * message-only updates that leave `session_v2.time_updated` behind.
 *
 * A changed stamp still runs the full `changedSessions` query: a write may have
 * touched `session_message.time_updated` without touching its session row, so
 * candidate-filtering on `session_v2` alone would lose those sessions.
 */
export async function incrementalSync(
  db: DatabaseSync,
  kind: SourceKind,
  src: SourceLike,
  prevWatermark: number,
): Promise<BuildReport> {
  const stamp = src.sourceStamp?.() ?? null;
  const unchanged =
    prevWatermark > 0 && stamp != null && getMeta(db, "sourceStamp") === stamp;
  const touched =
    prevWatermark > 0 && !unchanged ? src.changedSessions(prevWatermark) : new Set<string>();
  const known = new Set(
    (db.prepare("SELECT id FROM sessions").all() as { id: string }[]).map((r) => String(r.id)),
  );
  const changed = tickScope(touched, src.sessionIds(), known);
  if (changed.size === 0) {
    setMeta(db, "materializedAt", String(Date.now()));
    // Persist a first/updated stamp even on a cold comparison, so the next
    // no-op tick can take the fast path. `unchanged` already holds this exact
    // value when true; re-setting it is one tiny meta row.
    if (stamp != null) setMeta(db, "sourceStamp", stamp);
    return EMPTY_REPORT(getMeta(db, "sourceSchema") ?? "v2");
  }
  return await build(db, { mode: "incremental", sessionIds: changed, kind, reader: src });
}

async function incrementalRebuild(kind: SourceKind): Promise<BuildReport> {
  const db = current(kind);
  const prevWatermark = getMetaNumber(db, "sourceMaxTime");
  // One walk of the source per tick: the same reader answers what changed and
  // reads it back, so its snapshot of the transcript is one instant.
  const src = openSource(kind);
  try {
    return await incrementalSync(db, kind, src, prevWatermark);
  } finally {
    src.close();
  }
}
