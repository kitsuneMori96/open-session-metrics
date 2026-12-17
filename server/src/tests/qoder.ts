/**
 * Qoder JSONL source tests.
 *
 * A synthetic transcript is written to a temp `~/.qoder` tree and materialized
 * through the same `build()` the server uses. The fixture encodes the two format
 * traps that make a naive parser wrong:
 *
 *   - one response is split across several `assistant` rows and only the last one
 *     carries `usage` (so turns must be grouped by `message.id`);
 *   - a block can repeat across those rows (so tool calls must be deduped by id).
 *
 *   pnpm -F @osm/server test
 */
import { DatabaseSync } from "node:sqlite";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let failures = 0;
function ok(name: string, cond: boolean, extra = "") {
  if (cond) console.log(`ok   ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const dir = mkdtempSync(path.join(tmpdir(), "osm-qoder-"));
process.env.OSM_DATA_DIR = path.join(dir, "data");
process.env.OSM_QODER_HOME = path.join(dir, "qoder");
process.env.OSM_QODER_DESKTOP_DB = path.join(dir, "qoder-desktop", "main.sqlite");
process.env.OSM_SOURCE = "qoder";
process.env.OSM_OFFLINE = "1";

const sid = "11111111-2222-3333-4444-555555555555";
const T0 = Date.parse("2026-10-01T10:00:00.000Z");
const iso = (ts: number) => new Date(ts).toISOString();
const sec = 1000;

function seed() {
  const projects = path.join(process.env.OSM_QODER_HOME!, "projects", "-tmp-demo");
  mkdirSync(projects, { recursive: true });
  const lines: string[] = [];
  const push = (e: unknown) => lines.push(JSON.stringify(e));

  const base = { sessionId: sid, cwd: "/tmp/demo", version: "1.1.76" };

  push({
    ...base,
    type: "runtime-config",
    model: "qfmodel",
    contextWindow: 200000,
    timestamp: T0,
  });
  push({ ...base, type: "ai-title", aiTitle: "Qoder demo" });
  push({ ...base, type: "workspace-directories", directories: ["/tmp/demo"] });

  // prompt
  push({
    ...base,
    type: "user",
    uuid: "u1",
    timestamp: iso(T0 + 1 * sec),
    message: { role: "user", content: "请重构索引" },
  });

  // one response, four rows: thinking / text / tool_use / usage(+duplicate tool_use)
  const m1 = "chatcmpl-m1";
  const assistant = (id: string, at: number, content: unknown[], usage?: unknown) =>
    push({
      ...base,
      type: "assistant",
      uuid: `${id}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: iso(at),
      parentUuid: "u1",
      message: {
        id,
        model: "qfmodel",
        stop_reason: usage ? "tool_use" : null,
        content,
        usage,
      },
    });

  assistant(m1, T0 + 10 * sec, [{ type: "thinking", thinking: "先看索引定义" }]);
  assistant(m1, T0 + 10 * sec, [{ type: "text", text: "我先读一下文件。" }]);
  assistant(m1, T0 + 10 * sec, [
    {
      type: "tool_use",
      id: "c1",
      name: "Read",
      input: { file_path: "/tmp/demo/a.ts" },
    },
  ]);
  assistant(
    m1,
    T0 + 10 * sec,
    [
      {
        type: "tool_use",
        id: "c1",
        name: "Read",
        input: { file_path: "/tmp/demo/a.ts" },
      },
    ],
    {
      input_tokens: 0,
      output_tokens: 0,
      credits: 0.25,
      original_credits: 0.25,
      context_usage_ratio: 0.5,
      request_id: "r1",
    },
  );
  push({
    ...base,
    type: "user",
    uuid: "u2",
    timestamp: iso(T0 + 12 * sec),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "c1",
          is_error: false,
          content: "1 export const x = 1",
        },
      ],
    },
  });

  // second turn: a failing Bash call, and a context drop (0.5 → 0.2) = compaction
  const m2 = "chatcmpl-m2";
  assistant(m2, T0 + 30 * sec, [{ type: "text", text: "跑一下测试。" }]);
  assistant(
    m2,
    T0 + 30 * sec,
    [
      {
        type: "tool_use",
        id: "c2",
        name: "Bash",
        input: { command: "npm test", description: "run tests" },
      },
    ],
    {
      input_tokens: 0,
      output_tokens: 0,
      credits: 0.1,
      original_credits: 0.1,
      context_usage_ratio: 0.2,
      request_id: "r2",
    },
  );
  push({
    ...base,
    type: "user",
    uuid: "u3",
    timestamp: iso(T0 + 31 * sec),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "c2",
          is_error: true,
          content: "exit 1",
        },
      ],
    },
  });

  // third turn: context climbs again, no compaction
  const m3 = "chatcmpl-m3";
  assistant(m3, T0 + 50 * sec, [{ type: "text", text: "修好了。" }], {
    input_tokens: 0,
    output_tokens: 0,
    credits: 0.05,
    original_credits: 0.05,
    context_usage_ratio: 0.6,
    request_id: "r3",
  });

  // a `<synthetic>` row: not a model and not a bill, but it is a turn
  push({
    ...base,
    type: "assistant",
    uuid: "syn-1",
    timestamp: iso(T0 + 55 * sec),
    message: {
      id: "chatcmpl-syn",
      model: "<synthetic>",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "（压缩提示）" }],
      usage: null,
    },
  });

  writeFileSync(path.join(projects, `${sid}.jsonl`), lines.join("\n") + "\n", "utf8");

  // A delegated agent writes its own transcript under the parent's id; its rows
  // bill to the parent and must not become a session of their own.
  const subDir = path.join(projects, sid, "subagents");
  mkdirSync(subDir, { recursive: true });
  const sub = [
    JSON.stringify({
      ...base,
      type: "assistant",
      uuid: "sub-a1",
      timestamp: iso(T0 + 70 * sec),
      message: {
        id: "chatcmpl-sub1",
        model: "qfmodel",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "子代理完成了检索。" }],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits: 0.1,
          original_credits: 0.1,
          context_usage_ratio: 0.3,
          request_id: "r4",
        },
      },
    }),
  ];
  writeFileSync(path.join(subDir, "agent-aExplore-abc.jsonl"), sub.join("\n") + "\n", "utf8");
}

/** The CLI's master key, copied from the parser — the sidecar is only obfuscated. */
const STATE_KEY = Buffer.from([
  44, 6, 96, 159, 67, 137, 172, 134, 152, 52, 157, 248, 15, 219, 49, 114, 225, 17, 195, 37, 71,
  151, 145, 95, 214, 226, 9, 169, 250, 96, 125, 232,
]);

/** Write `<session>/state.json` the way qodercli seals it. */
function sealState(file: string, sessionId: string, cwd: string, payload: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", STATE_KEY, iv);
  const projectHash = createHash("sha256")
    .update(path.resolve(cwd).replace(/\\/g, "/"), "utf8")
    .digest("hex");
  const aad = JSON.stringify({ sessionId, projectHash, segmentKey: "s0" });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  writeFileSync(
    file,
    JSON.stringify({
      sessionId,
      items: {
        s0: {
          n: iv.toString("base64"),
          p: body.toString("base64"),
          t: cipher.getAuthTag().toString("base64"),
        },
      },
    }),
  );
}

async function main() {
  seed();
  const { build } = await import("../metrics/build");
  const { current } = await import("../metrics/store");
  const { QoderSource } = await import("../source-qoder");

  // ---- reader in isolation ----
  const src = new QoderSource(path.join(process.env.OSM_QODER_HOME!, "projects"));
  const sessions = src.sessions();
  ok("one transcript becomes one session", sessions.length === 1, `got ${sessions.length}`);
  const raw = src.turns();
  const assistantRaw = raw.filter((t) => t.role === "assistant");
  ok(
    "split assistant rows collapse into one turn per message.id",
    assistantRaw.length === 4,
    `got ${assistantRaw.length}`,
  );
  ok(
    "a <synthetic> notice stays a system turn",
    raw.some((t) => t.role === "system" && t.text.includes("压缩提示")),
  );
  ok(
    "a subagent transcript merges into its parent session",
    raw.every((t) => t.sessionId === sid),
  );
  ok(
    "a block repeated across rows is deduped",
    assistantRaw[0].tools.length === 1,
    `got ${assistantRaw[0].tools.length}`,
  );
  ok(
    "model alias resolves to the shipped name",
    sessions[0].model === "Qwen3.8-Flash",
    String(sessions[0].model),
  );
  ok(
    "a <synthetic> row does not pollute the model name",
    !sessions[0].model?.includes("synthetic"),
    String(sessions[0].model),
  );
  ok(
    "credits survive as integer micro-credits",
    sessions[0].creditsMicro === 500000,
    String(sessions[0].creditsMicro),
  );
  ok("missing tool results are not errors", assistantRaw[2].tools.length === 0);
  const window = Date.now();
  ok(
    "a stale watermark selects the session",
    src.changedSessions(T0 - 1000).has(sid),
    [...src.changedSessions(T0 - 1000)].join(","),
  );
  ok(
    "a fresh watermark selects nothing",
    src.changedSessions(Date.now() + 60_000).size === 0,
    String(src.changedSessions(Date.now() + 60_000).size),
  );
  src.close();
  void window;

  // ---- through the same ETL the server runs ----
  const db = current();
  const report = await build(db, { mode: "full" });
  ok("build materializes the session", report.sessions === 1, `got ${report.sessions}`);
  ok("build reports the qoder schema", report.schema === "qoder-jsonl", report.schema);

  const rows = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
  const one = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;

  ok(
    "turn ids are unique",
    one("SELECT COUNT(*) c, COUNT(DISTINCT id) d FROM turns").c ===
      one("SELECT COUNT(*) c, COUNT(DISTINCT id) d FROM turns").d,
  );
  ok(
    "prompt and every assistant turn materialize",
    one("SELECT COUNT(*) c FROM turns").c === 6,
    String(one("SELECT COUNT(*) c FROM turns").c),
  );

  const first = one("SELECT * FROM turns WHERE id='chatcmpl-m1'");
  ok("context tokens are restored from ratio × window", first.input === 100000, String(first.input));
  ok("fill equals the recorded ratio", Math.abs(first.fill - 0.5) < 1e-9, String(first.fill));
  ok(
    "turn credits are stored both ways",
    Math.abs(first.cost - 0.25) < 1e-9 && first.credits_micro === 250000,
    JSON.stringify({ cost: first.cost, micro: first.credits_micro }),
  );
  ok(
    "chars sums the body parts at their pre-truncation length",
    first.chars === "先看索引定义".length + "我先读一下文件。".length,
    String(first.chars),
  );

  const tools = rows("SELECT * FROM tools ORDER BY call_id");
  ok("tool calls materialize once each", tools.length === 2, `got ${tools.length}`);
  ok(
    "a successful result marks the call completed",
    tools.find((t) => t.call_id === "c1")?.status === "completed",
  );
  ok("is_error marks the call failed", tools.find((t) => t.call_id === "c2")?.status === "error");
  ok(
    "tool latency comes from the result timestamp",
    tools.find((t) => t.call_id === "c1")?.dur_ms === 2000,
    String(tools.find((t) => t.call_id === "c1")?.dur_ms),
  );

  const parts = rows("SELECT kind FROM parts WHERE turn_id='chatcmpl-m1' ORDER BY ordinal");
  ok(
    "a turn keeps its content order",
    parts.map((p) => p.kind).join(",") === "reasoning,text,tool",
    parts.map((p) => p.kind).join(","),
  );

  const compact = rows("SELECT * FROM events WHERE type='compaction'");
  ok("a context drop becomes a compaction event", compact.length === 1, `got ${compact.length}`);
  const detail = compact[0] ? JSON.parse(compact[0].detail) : {};
  ok(
    "compaction records before/after context",
    detail.before === 100000 && detail.after === 40000,
    JSON.stringify(detail),
  );

  const session = one("SELECT * FROM sessions WHERE id=?", sid);
  ok(
    "session aggregates credits, subagents included",
    session.credits_micro === 500000,
    String(session.credits_micro),
  );
  ok("session keeps the shipped model name", session.model === "Qwen3.8-Flash", String(session.model));
  ok("session title comes from ai-title", session.title === "Qoder demo", String(session.title));

  ok("unit is declared as credits", one("SELECT value FROM meta WHERE key='unit'")?.value === "credit");
  ok("source kind is recorded", one("SELECT value FROM meta WHERE key='sourceKind'")?.value === "qoder");

  // ---- the ratio's denominator is per model, not one session-wide window ----
  //
  // The CLI sends no `context_length` unless a window is pinned, and then the
  // ratio divides by the model's own limit — 180 000 for Qwen3.8-Flash,
  // 200 000 for DeepSeek-Flash. Reading DeepSeek against 1 000 000 would place
  // its observed 0.8 resets at 800 k tokens, past the 200 k window it runs in.
  const sid2 = "99999999-8888-7777-6666-555555555555";
  const base2 = { sessionId: sid2, cwd: "/tmp/demo", version: "1.1.78" };
  const cross = [
    { model: "dfmodel", ratio: 0.0967 },
    { model: "qfmodel", ratio: 0.5669 },
    { model: "qfmodel", ratio: 0.9 },
    { model: "qfmodel", ratio: 0.15 },
    { model: "dfmodel", ratio: 0.03 },
  ];
  const crossLines: string[] = [
    JSON.stringify({
      ...base2,
      type: "runtime-config",
      model: "dfmodel",
      contextWindow: null,
      timestamp: T0,
    }),
  ];
  cross.forEach((c, i) => {
    crossLines.push(
      JSON.stringify({
        ...base2,
        type: "runtime-config",
        model: c.model,
        contextWindow: null,
        timestamp: T0 + i,
      }),
    );
    crossLines.push(
      JSON.stringify({
        ...base2,
        type: "assistant",
        uuid: `x${i}`,
        timestamp: iso(T0 + 100 * sec + i * sec),
        message: {
          id: `cross-${i}`,
          model: c.model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: `turn ${i}` }],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.01,
            original_credits: 0.01,
            context_usage_ratio: c.ratio,
            request_id: `x${i}`,
          },
        },
      }),
    );
  });
  writeFileSync(
    path.join(process.env.OSM_QODER_HOME!, "projects", "-tmp-demo", `${sid2}.jsonl`),
    crossLines.join("\n") + "\n",
    "utf8",
  );

  // Desktop titles fill the gap for sessions whose transcript has no `ai-title`;
  // a real `ai-title` must still win over the desktop index.
  const desktopDb = process.env.OSM_QODER_DESKTOP_DB!;
  mkdirSync(path.dirname(desktopDb), { recursive: true });
  const ddb = new DatabaseSync(desktopDb);
  ddb.exec("CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER)");
  ddb.prepare("INSERT INTO chat_sessions VALUES (?, ?, NULL)").run(sid2, "桌面生成的标题");
  ddb.prepare("INSERT INTO chat_sessions VALUES (?, ?, NULL)").run(sid, "不该覆盖 ai-title");
  ddb.prepare("INSERT INTO chat_sessions VALUES (?, ?, 1)").run("deleted-session", "已删除会话");
  ddb.close();
  const { qoderDesktopTitles, resetQoderDesktopTitles } = await import("../qoder-titles");
  resetQoderDesktopTitles();

  const src2 = new QoderSource(path.join(process.env.OSM_QODER_HOME!, "projects"));
  const titleOf = (id: string) => src2.sessions(new Set([id]))[0]?.title;
  ok(
    "a desktop title fills a transcript with no ai-title",
    titleOf(sid2) === "桌面生成的标题",
    String(titleOf(sid2)),
  );
  ok("an ai-title beats the desktop index", titleOf(sid) === "Qoder demo", String(titleOf(sid)));
  ok("a soft-deleted desktop row contributes no title", !qoderDesktopTitles().has("deleted-session"));

  // The CN build is a separate Electron install with its own store, so a machine
  // that runs both has two title indexes and neither holds the other's sessions.
  const cnDb = path.join(dir, "qoder-cn-desktop", "main.sqlite");
  mkdirSync(path.dirname(cnDb), { recursive: true });
  const cdb = new DatabaseSync(cnDb);
  cdb.exec("CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER)");
  cdb.prepare("INSERT INTO chat_sessions VALUES (?, ?, NULL)").run("cn-only-session", "CN 桌面标题");
  cdb.close();
  const mergedTitles = qoderDesktopTitles([desktopDb, cnDb]);
  ok(
    "both Qoder builds' title stores are read",
    mergedTitles.get("cn-only-session") === "CN 桌面标题" && mergedTitles.get(sid2) === "桌面生成的标题",
    JSON.stringify([...mergedTitles]),
  );
  ok("an explicit store list stays narrow", !qoderDesktopTitles([cnDb]).has(sid2));
  const cross1 = src2
    .turns(new Set([sid2]))
    .filter((t) => t.role === "assistant")
    .sort((a, b) => a.created - b.created);
  ok(
    "a qfmodel ratio divides by its 180 000 catalog limit",
    cross1[1]?.input === 102042,
    String(cross1[1]?.input),
  );
  ok("a dfmodel ratio divides by its 200 000 limit", cross1[0]?.input === 19340, String(cross1[0]?.input));
  ok(
    "the window travels with the turn",
    cross1.map((t) => t.contextWindow).join(",") === "200000,180000,180000,180000,200000",
    cross1.map((t) => t.contextWindow).join(","),
  );
  // 19.3k → 102.0k across the switch is the same context continuing to grow, so
  // no denominator turns it into a compaction; the only reset is 0.9 → 0.15.
  const crossEvents = src2.events(new Set([sid2]));
  ok("a model switch is not a compaction", crossEvents.length === 1, `got ${crossEvents.length}`);
  ok(
    "compaction is measured in tokens",
    crossEvents[0]?.tokensBefore === 162000 && crossEvents[0]?.tokensAfter === 27000,
    JSON.stringify(crossEvents[0] ?? {}),
  );
  src2.close();

  /* ---------------------------------------------------------------- *
   * A second OS's transcript tree
   *
   * qodercli writes to the tree of whichever side ran it, so a WSL machine owns
   * its own `~/.qoder/projects` plus one per Windows profile. Same account, same
   * credit pool, same schema — so both roots feed one source, and a session that
   * Qoder migrated into both must still be billed once.
   * ---------------------------------------------------------------- */
  const sidW = "99999999-1111-2222-3333-444444444444";
  const winProjects = path.join(dir, "win-projects");
  const winSession = (lines: unknown[]) =>
    writeFileSync(
      path.join(winProjects, "D--Download-Code-win-demo", `${sidW}.jsonl`),
      lines.join("\n") + "\n",
      "utf8",
    );
  mkdirSync(path.join(winProjects, "D--Download-Code-win-demo"), {
    recursive: true,
  });

  const wbase = { sessionId: sidW, version: "1.1.76" };
  const assistantLine = (at: number, credits: number, ratio: number, input: unknown) =>
    JSON.stringify({
      ...wbase,
      type: "assistant",
      uuid: `wa-${at}`,
      timestamp: iso(at),
      message: {
        id: `chatcmpl-w${at}`,
        model: "qfmodel",
        stop_reason: "end_turn",
        content: [input],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits,
          original_credits: credits,
          context_usage_ratio: ratio,
          request_id: `wr-${at}`,
        },
      },
    });
  winSession([
    JSON.stringify({
      ...wbase,
      type: "workspace-directories",
      directories: ["D:\\Download\\Code\\win-demo"],
    }),
    // The Windows runtime leaves `contextWindow` null; the denominator has to come
    // from the pinned model window, exactly as it does on the WSL side.
    JSON.stringify({
      ...wbase,
      type: "runtime-config",
      model: "qfmodel",
      contextWindow: null,
      timestamp: T0,
    }),
    JSON.stringify({
      ...wbase,
      type: "user",
      uuid: "wu1",
      timestamp: iso(T0 + sec),
      message: { role: "user", content: "把 PDF 合成一个" },
    }),
    assistantLine(T0 + 2 * sec, 1.5, 0.4, {
      type: "tool_use",
      id: "wc1",
      name: "Edit",
      input: { file_path: "D:\\Download\\Code\\win-demo\\a.py" },
    }),
  ]);

  const multi = new QoderSource([path.join(process.env.OSM_QODER_HOME!, "projects"), winProjects]);
  const winSessions = multi.sessions(new Set([sidW]));
  ok(
    "a Windows transcript tree feeds the same source",
    winSessions.length === 1 && winSessions[0].project === "win-demo",
    JSON.stringify(winSessions[0] ?? {}),
  );
  ok(
    "a null contextWindow on Windows still falls back to the pinned window",
    multi.turns(new Set([sidW])).find((t) => t.role === "assistant")?.input === 72000,
    String(multi.turns(new Set([sidW])).find((t) => t.role === "assistant")?.input),
  );
  // The user prompt sits one second before the assistant row; completed moves to the
  // group's last row, which here is the same row.
  const winTurns = multi.turns(new Set([sidW]));
  const winWait = winTurns.find((t) => t.role === "assistant");
  ok(
    "an assistant turn completes when its last row lands",
    winWait?.completed === winWait?.created,
    `${winWait?.completed} vs ${winWait?.created}`,
  );
  ok(
    "a Windows session's backslash paths count as edits",
    multi.patchFileCounts(new Set([sidW])).get(sidW)?.files === 1,
    JSON.stringify([...multi.patchFileCounts(new Set([sidW]))]),
  );
  ok("both trees answer one session list", multi.sessions().length === 3, String(multi.sessions().length));

  // Migration copies the whole transcript into the new tree. The copies are not
  // two halves of one conversation, so the fuller tree wins and nothing double-bills:
  // here the stale root still holds the subagent file the new root has lost.
  const staleRoot = path.join(dir, "stale-projects");
  const stale = path.join(staleRoot, "D--Download-Code-win-demo");
  mkdirSync(stale, { recursive: true });
  copyFileSync(
    path.join(winProjects, "D--Download-Code-win-demo", `${sidW}.jsonl`),
    path.join(stale, `${sidW}.jsonl`),
  );
  const staleSubs = path.join(stale, sidW, "subagents");
  mkdirSync(staleSubs, { recursive: true });
  writeFileSync(
    path.join(staleSubs, "agent-x.jsonl"),
    JSON.stringify({
      ...wbase,
      type: "assistant",
      uuid: "ws1",
      timestamp: iso(T0 + 3 * sec),
      message: {
        id: "chatcmpl-ws1",
        model: "qfmodel",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "子代理检索完成。" }],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits: 0.5,
          original_credits: 0.5,
          context_usage_ratio: 0.2,
          request_id: "wr-1",
        },
      },
    }) + "\n",
    "utf8",
  );
  const migrated = new QoderSource([winProjects, staleRoot]);
  ok("a session present in two trees is counted once", migrated.sessions(new Set([sidW])).length === 1);
  ok(
    "the fuller copy is the one that bills",
    migrated.sessions(new Set([sidW]))[0].creditsMicro === 2_000_000,
    String(migrated.sessions(new Set([sidW]))[0].creditsMicro),
  );
  ok(
    "the losing copy adds no turns",
    migrated.turns(new Set([sidW])).filter((t) => t.role === "assistant").length === 2,
    String(migrated.turns(new Set([sidW])).filter((t) => t.role === "assistant").length),
  );
  /* ---------------------------------------------------------------- *
   * Desktop side chat
   *
   * A side chat's transcript opens with a verbatim copy of its owner's rows —
   * same uuids, same message ids, same timestamps — then continues on its own.
   * Counting the copy would collide with the owner's turn rows (the store keys a
   * turn by message id) and bill the same response twice.
   * ---------------------------------------------------------------- */
  const sidF = "aaaaaaaa-1111-2222-3333-444444444444";
  const sidFork = "bbbbbbbb-1111-2222-3333-444444444444";
  const projF = path.join(process.env.OSM_QODER_HOME!, "projects", "-tmp-demo");
  // Inside the 6-hour tail window: an incremental tick only rewrites the tail.
  const F0 = Date.now() - 60 * 60 * 1000;
  const frow = (e: Record<string, unknown>) =>
    JSON.stringify({ ...e, cwd: "/tmp/demo", version: "1.1.76" });
  const fu = (uuid: string, at: number, content: string) =>
    frow({ type: "user", uuid, timestamp: iso(at), message: { role: "user", content } });
  const fa = (uuid: string, id: string, at: number, credits: number) =>
    frow({
      type: "assistant",
      uuid,
      timestamp: iso(at),
      message: {
        id,
        model: "qfmodel",
        stop_reason: "end_turn",
        content: [{ type: "text", text: id }],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits,
          original_credits: credits,
          context_usage_ratio: 0.1,
          request_id: `fr-${id}`,
        },
      },
    });
  const parentRows = [
    fu("fu1", F0 + 100 * sec, "父会话问题"),
    fa("fa1", "fm1", F0 + 101 * sec, 0.2),
    fu("fu2", F0 + 102 * sec, "父会话追问"),
    fa("fa2", "fm2", F0 + 103 * sec, 0.1),
  ];
  writeFileSync(path.join(projF, `${sidF}.jsonl`), parentRows.join("\n") + "\n", "utf8");
  const forkRows = [
    parentRows[0],
    parentRows[1], // inherited verbatim
    fu("fku1", F0 + 110 * sec, "侧聊问题"),
    fa("fka1", "fkm1", F0 + 111 * sec, 0.3),
  ];
  writeFileSync(path.join(projF, `${sidFork}.jsonl`), forkRows.join("\n") + "\n", "utf8");

  // The desktop index marks the fork and dates its first own message.
  const forkDb = process.env.OSM_QODER_DESKTOP_DB!;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(forkDb + suffix, { force: true });
  const ddbF = new DatabaseSync(forkDb);
  ddbF.exec(
    "CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER, session_kind TEXT, owner_session_id TEXT)",
  );
  ddbF.exec("CREATE TABLE chat_session_messages (session_id TEXT, message_id TEXT, created_at INTEGER)");
  ddbF.prepare("INSERT INTO chat_sessions VALUES (?, ?, NULL, ?, NULL)").run(sidF, "父会话", "standard");
  ddbF.prepare("INSERT INTO chat_sessions VALUES (?, ?, NULL, ?, ?)").run(sidFork, "侧聊", "sideChat", sidF);
  ddbF
    .prepare("INSERT INTO chat_session_messages VALUES (?, ?, ?)")
    .run(sidFork, "fku1", F0 + 110 * sec);
  ddbF.close();
  const titlesMod = await import("../qoder-titles");
  titlesMod.resetQoderDesktopTitles();

  const forkSrc = new QoderSource(path.join(process.env.OSM_QODER_HOME!, "projects"));
  const forkTurns = forkSrc.turns(new Set([sidFork]));
  ok(
    "a side chat keeps only its own turns",
    forkTurns.length === 2 && forkTurns.filter((t) => t.role === "assistant").length === 1,
    forkTurns.map((t) => t.id).join(","),
  );
  ok(
    "an inherited turn is not billed to the fork",
    forkSrc.sessions(new Set([sidFork]))[0]?.creditsMicro === 300_000 &&
      forkSrc.sessions(new Set([sidFork]))[0]?.tInput === 18000,
    JSON.stringify(forkSrc.sessions(new Set([sidFork]))[0]),
  );
  ok(
    "the fork starts when it was created, not when its owner's prefix did",
    forkSrc.sessions(new Set([sidFork]))[0]?.created === F0 + 110 * sec,
    new Date(forkSrc.sessions(new Set([sidFork]))[0]?.created ?? 0).toISOString(),
  );
  forkSrc.close();

  // The production failure: an incremental tick that contains the fork collided
  // with the owner's stored turn ids and aborted the whole build.
  const { build: buildF } = await import("../metrics/build");
  const { current: currentF } = await import("../metrics/store");
  const fdb = currentF("qoder");
  await buildF(fdb, { mode: "incremental", sessionIds: new Set([sidF, sidFork]) });
  const forkStored = fdb.prepare("SELECT turns, credits_micro FROM sessions WHERE id = ?").get(sidFork) as any;
  const parentStored = fdb.prepare("SELECT turns FROM sessions WHERE id = ?").get(sidF) as any;
  ok("a tick containing a side chat completes", !!forkStored, "session row missing");
  ok("the stored fork holds its own assistant turn", forkStored?.turns === 1, String(forkStored?.turns));
  ok(
    "the fork's credits exclude the copied response",
    forkStored?.credits_micro === 300_000,
    String(forkStored?.credits_micro),
  );
  ok("the parent keeps both assistant turns", parentStored?.turns === 2, String(parentStored?.turns));
  const dupStored = fdb
    .prepare("SELECT COUNT(*) c FROM turns WHERE id IN (?, ?)")
    .get("fm1", "fm2") as any;
  ok("each inherited message id is stored once", dupStored.c === 2, String(dupStored.c));

  /* ---------------------------------------------------------------- *
   * `auto` is a routing placeholder, not a model
   *
   * CLI 1.1.86 writes `model: "auto"` on every response row and no `usage`,
   * even when the picker is set to a concrete model. The pick itself is in the
   * preceding `runtime-config` row — a session with two picks must keep both
   * per-turn labels instead of collapsing into one `auto` lane.
   * ---------------------------------------------------------------- */
  const sidA = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const abase = { sessionId: sidA, cwd: "/tmp/demo", version: "1.1.86-hotfix.4" };
  const arow = (id: string, at: number, text: string) =>
    JSON.stringify({
      ...abase,
      type: "assistant",
      uuid: `${id}-${at}`,
      timestamp: iso(at),
      message: {
        id,
        model: "auto",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
        usage: null,
      },
      responseGroupId: `g-${id}`,
    });
  const autoLines = [
    JSON.stringify({
      ...abase,
      type: "runtime-config",
      model: "qmodel_38max",
      contextWindow: null,
      timestamp: T0 + 200 * sec,
    }),
    arow("auto-1", T0 + 201 * sec, "一到两行"),
    arow("auto-1", T0 + 202 * sec, "同一响应"),
    JSON.stringify({
      ...abase,
      type: "runtime-config",
      model: "ultimate",
      contextWindow: null,
      timestamp: T0 + 203 * sec,
    }),
    arow("auto-2", T0 + 204 * sec, "换回极致"),
  ];
  writeFileSync(
    path.join(process.env.OSM_QODER_HOME!, "projects", "-tmp-demo", `${sidA}.jsonl`),
    autoLines.join("\n") + "\n",
    "utf8",
  );
  // The sidecar counts tokens and credits session-wide; two picks, two models,
  // so each blind turn must take its own model's money. `smodel` has no row of
  // its own — the router billed blind turns labelled with the requested name —
  // and that remainder reaches the same rows through the session total.
  sealState(
    path.join(process.env.OSM_QODER_HOME!, "projects", "-tmp-demo", sidA, "state.json"),
    sidA,
    "/tmp/demo",
    {
      total: { input_tokens: 50_000 },
      credits: {
        total: 4.75,
        byModel: {
          qmodel_38max: { credits: 1.5 },
          ultimate: { credits: 2.25 },
          smodel: { credits: 1.0 },
        },
      },
    },
  );
  const autoSrc = new QoderSource(path.join(process.env.OSM_QODER_HOME!, "projects"));
  const autoTurns = autoSrc
    .turns(new Set([sidA]))
    .filter((t) => t.role === "assistant")
    .sort((a, b) => a.created - b.created);
  ok(
    "an auto row takes the model the client requested",
    autoTurns.map((t) => t.model).join(",") === "qmodel_38max,ultimate",
    autoTurns.map((t) => t.model).join(","),
  );
  ok(
    "no turn is left in an auto lane",
    autoTurns.every((t) => t.model !== "auto"),
    autoTurns.map((t) => t.model).join(","),
  );
  ok(
    "an un-billed turn takes its tokens from the session counter",
    autoTurns.map((t) => t.input).join(",") === "25000,25000",
    autoTurns.map((t) => t.input).join(","),
  );
  ok(
    "an un-billed turn takes its own model's credits, then the session remainder",
    autoTurns.map((t) => t.creditsMicro).join(",") === "2000000,2750000",
    autoTurns.map((t) => t.creditsMicro).join(","),
  );
  ok(
    "the session total includes the recovered credits",
    autoSrc.sessions(new Set([sidA]))[0]?.creditsMicro === 4_750_000,
    String(autoSrc.sessions(new Set([sidA]))[0]?.creditsMicro),
  );
  autoSrc.close();

  /* ---------------------------------------------------------------- *
   * Third-party providers write real token counts
   *
   * Rows routed to a custom API carry Anthropic-style `input_tokens`,
   * `output_tokens` and cache counts, with no credits; Qoder's own models
   * write zeros there and only a context ratio. The parser has to prefer the
   * real counts when present and keep the ratio fallback when they are zero.
   * ---------------------------------------------------------------- */
  const customRoot = path.join(dir, "custom-projects");
  const customProj = path.join(customRoot, "-tmp-custom");
  mkdirSync(customProj, { recursive: true });
  const sidC = "cccccccc-1111-2222-3333-444444444444";
  const cbase = { sessionId: sidC, cwd: "/tmp/custom", version: "1.1.86" };
  const customRow = (uuid: string, id: string, at: number, model: string, usage: unknown, provider?: string) =>
    JSON.stringify({
      ...cbase,
      type: "assistant",
      uuid,
      timestamp: iso(at),
      ...(provider ? { customProviderId: provider } : {}),
      message: {
        id,
        model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: id }],
        usage,
      },
    });
  writeFileSync(
    path.join(process.env.OSM_QODER_HOME!, "settings.json"),
    JSON.stringify({
      providers: {
        "qoder-custom-niko": {
          baseUrl: "https://jp.nikoapi.xyz/v1",
          protocol: "openai-responses",
          type: "openai-compatible",
        },
        "qoder-custom-other": {
          baseUrl: "https://wowaiai.com/v1",
          protocol: "openai-responses",
          type: "openai-compatible",
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(customProj, `${sidC}.jsonl`),
    [
      JSON.stringify({ ...cbase, type: "runtime-config", model: "gpt-6.2-sol", contextWindow: null, timestamp: T0 }),
      JSON.stringify({
        ...cbase,
        type: "user",
        uuid: "cu1",
        timestamp: iso(T0 + 1 * sec),
        message: { role: "user", content: "第三方 API 提问" },
      }),
      customRow(
        "cu-1",
        "cm1",
        T0 + 2 * sec,
        "gpt-6.2-sol",
        {
          input_tokens: 13121,
          cache_creation_input_tokens: 320,
          cache_read_input_tokens: 10496,
          output_tokens: 987,
          context_usage_ratio: 0.065605,
          request_id: "cr-1",
        },
        "qoder-custom-niko",
      ),
      JSON.stringify({
        ...cbase,
        type: "system",
        subtype: "compact_boundary",
        uuid: "cc-1",
        timestamp: iso(T0 + 2.5 * sec),
        compactUsage: {
          input_tokens: 13121,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 10496,
          output_tokens: 500,
          context_usage_ratio: 0.065605,
        },
        modelRequestIds: ["cm-compact"],
      }),
      // Same transcript, Qoder's own model: counts are zero, ratio still wins.
      customRow("cu-2", "cm2", T0 + 3 * sec, "qfmodel", {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
        credits: 0.5,
        original_credits: 0.5,
        context_usage_ratio: 0.5,
        request_id: "cr-2",
      }),
      JSON.stringify({
        ...cbase,
        type: "system",
        subtype: "compact_boundary",
        uuid: "cc-native",
        timestamp: iso(T0 + 3.5 * sec),
        compactUsage: {
          input_tokens: 90000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 400,
          context_usage_ratio: 0.5,
          credits: 1.5,
        },
        modelRequestIds: ["cm-native-compact"],
      }),
      customRow(
        "cu-3",
        "cm3",
        T0 + 4 * sec,
        "gpt-6.2-sol",
        {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 10,
          context_usage_ratio: 0.005,
          request_id: "cr-3",
        },
        "qoder-custom-other",
      ),
      JSON.stringify({
        ...cbase,
        type: "assistant",
        uuid: "cg-1",
        timestamp: iso(T0 + 5 * sec),
        responseGroupId: "rg-1",
        customProviderId: "qoder-custom-niko",
        message: {
          id: "",
          model: "gpt-6.2-sol",
          stop_reason: null,
          content: [{ type: "thinking", thinking: "split row" }],
        },
      }),
      JSON.stringify({
        ...cbase,
        type: "assistant",
        uuid: "cg-2",
        timestamp: iso(T0 + 5 * sec),
        responseGroupId: "rg-1",
        customProviderId: "qoder-custom-niko",
        message: {
          id: "",
          model: "gpt-6.2-sol",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "grouped" }],
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 400,
            output_tokens: 100,
            context_usage_ratio: 0.005,
            request_id: "cr-4",
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const customSrc = new QoderSource(customRoot);
  const customTurns = customSrc
    .turns(new Set([sidC]))
    .filter((t) => t.role === "assistant")
    .sort((a, b) => a.created - b.created);
  const turnById = (id: string) => customTurns.find((t) => t.id === id);
  const nikoTurn = turnById("cm1");
  const nativeTurn = turnById("cm2");
  const otherTurn = turnById("cm3");
  const compactTurn = customTurns.find((t) => t.id.startsWith("compact-"));
  ok(
    "a third-party row subtracts cache tokens from input",
    nikoTurn?.input === 2305,
    String(nikoTurn?.input),
  );
  ok(
    "a third-party row keeps its output tokens",
    nikoTurn?.output === 987,
    String(nikoTurn?.output),
  );
  ok(
    "a third-party row keeps its cache read and write counts",
    nikoTurn?.cacheRead === 10496 && nikoTurn?.cacheWrite === 320,
    `${nikoTurn?.cacheRead}/${nikoTurn?.cacheWrite}`,
  );
  ok(
    "a zero-token row still falls back to ratio × window",
    nativeTurn?.input === 90000 && nativeTurn?.output === 0,
    `${nativeTurn?.input}/${nativeTurn?.output}`,
  );
  ok(
    "only providers pointed at nikoapi get the nikoapi gateway",
    nikoTurn?.gateway === "nikoapi" &&
      otherTurn?.gateway === null &&
      nativeTurn?.gateway === undefined,
    `${nikoTurn?.gateway}/${otherTurn?.gateway}/${nativeTurn?.gateway}`,
  );
  ok(
    "a gateway compaction boundary becomes a hidden assistant turn",
    compactTurn?.model === "gpt-6.2-sol" &&
      compactTurn?.input === 2625 &&
      compactTurn?.output === 500 &&
      compactTurn?.cacheRead === 10496 &&
      compactTurn?.cacheWrite === 0 &&
      compactTurn?.gateway === "nikoapi",
    `${compactTurn?.model}/${compactTurn?.input}/${compactTurn?.output}/${compactTurn?.cacheRead}/${compactTurn?.gateway}`,
  );
  ok(
    "an empty message.id still groups rows by responseGroupId",
    turnById("rg-1")?.input === 600 &&
      turnById("rg-1")?.cacheRead === 400 &&
      turnById("rg-1")?.output === 100 &&
      customTurns.filter((t) => t.id === "rg-1").length === 1,
    `${turnById("rg-1")?.input}/${turnById("rg-1")?.cacheRead}/${turnById("rg-1")?.output}`,
  );
  ok(
    "a native compaction boundary stays out of the turn list",
    customTurns.length === 5,
    String(customTurns.length),
  );
  customSrc.close();

  const singleRoot = await import("../config");
  ok(
    "an explicit OSM_QODER_HOME keeps a test off the real /mnt/c",
    singleRoot.QODER_PROJECT_ROOTS.length === 1,
    singleRoot.QODER_PROJECT_ROOTS.join(","),
  );

  // A tree can appear after the last build (another OS profile, the CN build):
  // its sessions predate the single watermark, so the tick has to add ids the
  // store has never seen rather than trusting mtime alone.
  const { tickScope } = await import("../metrics/store");
  ok(
    "a session from a tree added after the watermark is picked up",
    [...tickScope(new Set(["touched"]), ["touched", "new"], new Set(["touched"]))].join(",") ===
      "touched,new",
  );
  ok(
    "an unchanged stored session stays out of the tick",
    tickScope(new Set(), ["stored"], new Set(["stored"])).size === 0,
  );
  migrated.close();
  multi.close();
  console.log(failures ? `\n${failures} check(s) failed` : "\nall qoder checks passed");
  // Windows: the store keeps a module-level reader open, so the directory
  // cannot be deleted until it is closed.
  (await import("../metrics/store")).closeReader();
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}

void main();
