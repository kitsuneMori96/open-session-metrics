/**
 * v2 writers moved parts out of `session_message.data.content` into `session_part`.
 *
 * A message whose array is empty but whose parts live in the side table must still
 * yield its tool calls; reading only the inline array silently reports zero — which
 * is what happened to every session recorded after the part table appeared.
 *
 *   pnpm -F @osm/server test
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SourceReader } from "../source";

let failures = 0;
function ok(name: string, cond: boolean, extra = "") {
  if (cond) console.log(`ok   ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const T0 = Date.parse("2026-11-29T04:00:00.000Z");
const dir = mkdtempSync(path.join(tmpdir(), "osm-v2parts-"));
const dbPath = path.join(dir, "opencode.db");

function seed() {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, title TEXT, directory TEXT,
      agent TEXT, model TEXT, cost REAL,
      tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER,
      summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,
      time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
    INSERT INTO session_v2 VALUES
      ('ses_new', null, null, 'part table', '/tmp/demo', null,
       '{"providerID":"demo","id":"model-a"}', 0, 0,0,0,0,0, null,null,null, ${T0}, ${T0 + 60000});
    INSERT INTO session_message VALUES
      ('m_new', 'ses_new', 'assistant', 1, ${T0}, ${T0}, '{"time":{"created":${T0}},"tokens":{"input":10,"output":5},"model":{"providerID":"demo","id":"model-a"},"content":[]}'),
      ('m_inline', 'ses_new', 'assistant', 2, ${T0 + 1000}, ${T0 + 1000}, '{"time":{"created":${T0 + 1000}},"model":{"providerID":"demo","id":"model-a"},"content":[{"type":"tool","id":"c-inline","name":"read","state":{"status":"completed","input":{"filePath":"/a.ts"}}}]}');
  `);
  const ins = db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)");
  ins.run("m_new", "ses_new", 0, "reasoning", null, T0, T0, JSON.stringify({ type: "reasoning", text: "let me look" }));
  ins.run("m_new", "ses_new", 1, "tool", "c1", T0, T0, JSON.stringify({
    type: "tool", id: "c1", name: "shell",
    state: { status: "completed", input: { command: "ls" }, time: { start: T0, end: T0 + 500 } },
  }));
  ins.run("m_new", "ses_new", 2, "tool", "c2", T0, T0, JSON.stringify({
    type: "tool", id: "c2", name: "edit",
    state: {
      status: "error", input: { filePath: "/b.ts" },
      metadata: { files: [{ file: "/b.ts", additions: 4, deletions: 1 }] },
    },
  }));
  ins.run("m_new", "ses_new", 3, "text", null, T0, T0, JSON.stringify({ type: "text", text: "done" }));
  db.close();
}

async function main() {
  seed();
  const reader = new SourceReader(dbPath);
  ok("v2 schema detected", reader.schema === "v2", reader.schema);
  const turns = reader.turns();
  const withParts = turns.find((t) => t.id === "m_new");
  const inline = turns.find((t) => t.id === "m_inline");
  reader.close();

  ok("a message with empty inline content still yields its turns", !!withParts && !!inline);
  ok("tool parts are read from session_part", withParts?.tools.length === 2, `got ${withParts?.tools.length}`);
  ok("tool names come from the part payload", withParts?.tools.map((t) => t.name).join(",") === "shell,edit");
  ok("tool status and error text survive", withParts?.tools[1]?.status === "error" && !!withParts?.tools[1]?.error);
  ok("diff stats still come from tool metadata", withParts?.tools[1]?.additions === 4 && withParts?.tools[1]?.deletions === 1);
  ok("text/reasoning parts are collected", withParts?.parts.map((p) => p.kind).join(",") === "reasoning,tool,tool,text");
  ok("inline content is still the fallback", inline?.tools.length === 1 && inline.tools[0]?.name === "read");

  rmSync(dir, { recursive: true, force: true });
  if (failures) {
    console.log(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall v2 part-table checks passed");
}

main();
