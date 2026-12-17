/**
 * nikoapi gateway pricing for Qoder's third-party provider rows.
 *
 * Qoder records the real token counts for these rows but no price. The gateway
 * publishes a `billing_expr` per model and a `group_ratio` per group on its
 * public `/api/pricing`; expression coefficients are CNY (yuan) per 1M tokens at
 * group_ratio 1, so a turn costs `expr(tokens, time) * groupRatio / 1e6` yuan.
 * `/api/status` confirms the currency: `quota_display_type: "CNY"` with
 * `usd_exchange_rate: 1`, and the pricing page renders the coefficients with ¥.
 *
 * Rules and group multipliers were read from https://jp.nikoapi.xyz/api/pricing
 * on 2026-12-17; the models and groups are the ones this machine's keys route to.
 */

export interface NikoTokenCounts {
  /** Uncached prompt tokens. */
  input: number;
  output: number;
  reasoning?: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface NikoRule {
  group: string;
  groupRatio: number;
  expr: string;
}

const DEEPSEEK_FLASH_1214_EXPR =
  '(tier("标准计费", p * 1 + c * 4 + cr * 0.02)) * ' +
  '(hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12 && (weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5) ? 2 : 1) * ' +
  '(hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18 && (weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5) ? 2 : 1)';

const GPT_62_SOL_EXPR =
  'len <= 272000 ? tier("标准计费", p * 2 + c * 10 + cr * 0.1 + cc * 2.5) : tier("长文计费", p * 4 + c * 15 + cr * 0.2 + cc * 5)';

const GPT_ASTRA_EXPR =
  'len <= 272000 ? tier("标准计费", p * 8 + c * 40 + cr * 0.4 + cc * 10) : tier("272k长文计费", p * 16 + c * 60 + cr * 0.8 + cc * 20)';

const CODEX_GROUP = { group: "codex-低价不降智", groupRatio: 0.045 };

export const NIKO_RULES: Record<string, NikoRule> = {
  "deepseek-v4.1-flash-1214": {
    group: "海外国模-openai协议",
    groupRatio: 0.1,
    expr: DEEPSEEK_FLASH_1214_EXPR,
  },
  "gpt-6.2-sol": { ...CODEX_GROUP, expr: GPT_62_SOL_EXPR },
  "gpt-6.2-astra": { ...CODEX_GROUP, expr: GPT_ASTRA_EXPR },
  "gpt-6.3-astra": { ...CODEX_GROUP, expr: GPT_ASTRA_EXPR },
};

/** Strip Qoder's per-provider id prefix (`qoder-custom-<uuid>/<model>`). */
export function nikoModel(model: string | null | undefined): string | null {
  if (!model) return null;
  if (model.startsWith("qoder-custom-") && model.includes("/")) return model.slice(model.indexOf("/") + 1);
  return model;
}

export function nikoRuleFor(model: string | null | undefined): NikoRule | null {
  const bare = nikoModel(model);
  return bare ? (NIKO_RULES[bare] ?? null) : null;
}

/* ---- billing_expr evaluator (only the grammar nikoapi actually emits) ---- */

type Tok =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "id"; v: string }
  | { k: "op"; v: string }
  | { k: "eof" };

type Node =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "var"; name: string }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "cond"; c: Node; a: Node; b: Node }
  | { k: "call"; name: string; args: Node[] };

interface Vars {
  p: number;
  c: number;
  cr: number;
  cc: number;
  cc1h: number;
  len: number;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const v = Number(src.slice(i, j));
      if (!Number.isFinite(v)) throw new Error(`bad number in billing expr: ${src.slice(i, j)}`);
      out.push({ k: "num", v });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      out.push({ k: "id", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== quote) {
        if (src[j] === "\\" && j + 1 < src.length) {
          s += src[j + 1];
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new Error("unterminated string in billing expr");
      out.push({ k: "str", v: s });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["<=", ">=", "==", "!=", "&&", "||"].includes(two)) {
      out.push({ k: "op", v: two });
      i += 2;
      continue;
    }
    if ("+-*/<>!?:(),".includes(ch)) {
      out.push({ k: "op", v: ch });
      i++;
      continue;
    }
    throw new Error(`unexpected character in billing expr: ${ch}`);
  }
  out.push({ k: "eof" });
  return out;
}

function parseExpr(src: string): Node {
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos];
  const isOp = (v: string) => peek().k === "op" && (peek() as { v: string }).v === v;
  const eat = (v?: string) => {
    const t = toks[pos];
    if (v !== undefined && !(t.k === "op" && t.v === v)) throw new Error(`expected ${v} in billing expr`);
    pos++;
    return t;
  };

  const parseCond = (): Node => {
    const c = parseOr();
    if (!isOp("?")) return c;
    eat("?");
    const a = parseCond();
    eat(":");
    const b = parseCond();
    return { k: "cond", c, a, b };
  };

  const parseOr = (): Node => {
    let a = parseAnd();
    while (isOp("||")) {
      eat();
      a = { k: "bin", op: "||", a, b: parseAnd() };
    }
    return a;
  };

  const parseAnd = (): Node => {
    let a = parseEquality();
    while (isOp("&&")) {
      eat();
      a = { k: "bin", op: "&&", a, b: parseEquality() };
    }
    return a;
  };

  const parseEquality = (): Node => {
    let a = parseComparison();
    while (isOp("==") || isOp("!=")) {
      const op = (eat() as { v: string }).v;
      a = { k: "bin", op, a, b: parseComparison() };
    }
    return a;
  };

  const parseComparison = (): Node => {
    let a = parseAdd();
    while (isOp("<") || isOp("<=") || isOp(">") || isOp(">=")) {
      const op = (eat() as { v: string }).v;
      a = { k: "bin", op, a, b: parseAdd() };
    }
    return a;
  };

  const parseAdd = (): Node => {
    let a = parseMul();
    while (isOp("+") || isOp("-")) {
      const op = (eat() as { v: string }).v;
      a = { k: "bin", op, a, b: parseMul() };
    }
    return a;
  };

  const parseMul = (): Node => {
    let a = parseUnary();
    while (isOp("*") || isOp("/")) {
      const op = (eat() as { v: string }).v;
      a = { k: "bin", op, a, b: parseUnary() };
    }
    return a;
  };

  const parseUnary = (): Node => {
    if (isOp("!") || isOp("-")) {
      const op = (eat() as { v: string }).v;
      return { k: "un", op, a: parseUnary() };
    }
    return parsePrimary();
  };

  const parsePrimary = (): Node => {
    const t = peek();
    if (t.k === "num") {
      pos++;
      return { k: "num", v: t.v };
    }
    if (t.k === "str") {
      pos++;
      return { k: "str", v: t.v };
    }
    if (t.k === "id") {
      pos++;
      if (isOp("(")) {
        eat("(");
        const args: Node[] = [];
        if (!isOp(")")) {
          args.push(parseCond());
          while (isOp(",")) {
            eat(",");
            args.push(parseCond());
          }
        }
        eat(")");
        return { k: "call", name: t.v, args };
      }
      return { k: "var", name: t.v };
    }
    if (isOp("(")) {
      eat("(");
      const n = parseCond();
      eat(")");
      return n;
    }
    throw new Error(`unexpected token in billing expr at ${pos}`);
  };

  const node = parseCond();
  if (peek().k !== "eof") throw new Error("trailing tokens in billing expr");
  return node;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function zonePart(ts: number, tz: string, part: "hour" | "weekday"): number {
  let fmt = zoneFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      hour: "2-digit",
      weekday: "short",
    });
    zoneFormatters.set(tz, fmt);
  }
  const parts = fmt.formatToParts(new Date(ts));
  if (part === "hour") {
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    return h === 24 ? 0 : h;
  }
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

function evalNode(n: Node, vars: Vars, ts: number): number {
  switch (n.k) {
    case "num":
      return n.v;
    case "str":
      return 0;
    case "var": {
      const v = (vars as unknown as Record<string, number>)[n.name];
      if (typeof v !== "number") throw new Error(`unknown variable in billing expr: ${n.name}`);
      return v;
    }
    case "un": {
      const a = evalNode(n.a, vars, ts);
      return n.op === "-" ? -a : a === 0 ? 1 : 0;
    }
    case "bin": {
      if (n.op === "&&") return evalNode(n.a, vars, ts) !== 0 && evalNode(n.b, vars, ts) !== 0 ? 1 : 0;
      if (n.op === "||") return evalNode(n.a, vars, ts) !== 0 || evalNode(n.b, vars, ts) !== 0 ? 1 : 0;
      const a = evalNode(n.a, vars, ts);
      const b = evalNode(n.b, vars, ts);
      switch (n.op) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          return a / b;
        case "<":
          return a < b ? 1 : 0;
        case "<=":
          return a <= b ? 1 : 0;
        case ">":
          return a > b ? 1 : 0;
        case ">=":
          return a >= b ? 1 : 0;
        case "==":
          return a === b ? 1 : 0;
        case "!=":
          return a !== b ? 1 : 0;
      }
      throw new Error(`unknown operator in billing expr: ${n.op}`);
    }
    case "cond":
      return evalNode(n.c, vars, ts) !== 0 ? evalNode(n.a, vars, ts) : evalNode(n.b, vars, ts);
    case "call": {
      switch (n.name) {
        case "tier":
          return evalNode(n.args[1], vars, ts);
        case "fixed":
          return evalNode(n.args[0], vars, ts);
        case "hour":
          return zonePart(ts, n.args[0]?.k === "str" ? n.args[0].v : "UTC", "hour");
        case "weekday":
          return zonePart(ts, n.args[0]?.k === "str" ? n.args[0].v : "UTC", "weekday");
        default:
          throw new Error(`unsupported function in billing expr: ${n.name}`);
      }
    }
  }
  throw new Error("unreachable billing expr node");
}

const parsedExprs = new Map<string, Node>();

export function evalBillingExpr(expr: string, vars: Vars, ts: number): number {
  let ast = parsedExprs.get(expr);
  if (!ast) {
    ast = parseExpr(expr);
    parsedExprs.set(expr, ast);
  }
  return evalNode(ast, vars, ts);
}

/** CNY (yuan) cost of one turn, or null when the model has no nikoapi rule. */
export function nikoapiCost(
  model: string | null | undefined,
  tokens: NikoTokenCounts,
  ts: number,
): number | null {
  const rule = nikoRuleFor(model);
  if (!rule) return null;
  const p = Math.max(0, tokens.input || 0);
  const c = Math.max(0, (tokens.output || 0) + (tokens.reasoning || 0));
  const cr = Math.max(0, tokens.cacheRead || 0);
  const cc = Math.max(0, tokens.cacheWrite || 0);
  const vars: Vars = { p, c, cr, cc, cc1h: 0, len: p + c + cr + cc };
  const raw = evalBillingExpr(rule.expr, vars, ts);
  return Number.isFinite(raw) ? Math.max(0, (raw * rule.groupRatio) / 1e6) : null;
}
