/**
 * nikoapi billing rules: expressions are CNY (yuan) per 1M tokens at
 * group_ratio 1, scaled by the group multiplier, with the time-of-day and
 * long-context tiers chosen from the turn's own timestamp and token counts.
 *
 *   pnpm -F @osm/server test
 */
import { nikoapiCost, nikoRuleFor } from "../metrics/nikoapi";

let failures = 0;
function ok(name: string, cond: boolean, extra = "") {
  if (cond) console.log(`ok   ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-12;
const THU_EVENING = Date.parse("2026-12-17T11:30:00Z"); // 19:30 Asia/Shanghai, Thursday
const WED_MORNING = Date.parse("2026-12-16T02:00:00Z"); // 10:00 Asia/Shanghai, Wednesday
const SAT_MORNING = Date.parse("2026-12-19T02:00:00Z"); // 10:00 Asia/Shanghai, Saturday

const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

ok(
  "deepseek group is multi-region openai protocol at 0.1",
  nikoRuleFor("deepseek-v4.1-flash-1214")?.group === "海外国模-openai协议" &&
    nikoRuleFor("deepseek-v4.1-flash-1214")?.groupRatio === 0.1,
);

// p=31, c=1 at group 0.1: (31*1 + 1*4) * 0.1 / 1e6 = 3.5e-6 — matches the
// gateway's billing usage delta of 0.00035 cents (0.0004 at 4 decimals).
ok(
  "deepseek off-peak cost",
  near(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, THU_EVENING), 3.5e-6),
  String(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, THU_EVENING)),
);
ok(
  "deepseek doubles on a weekday 10:00 window",
  near(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, WED_MORNING), 7e-6),
  String(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, WED_MORNING)),
);
ok(
  "deepseek keeps the base price on Saturday 10:00",
  near(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, SAT_MORNING), 3.5e-6),
  String(nikoapiCost("deepseek-v4.1-flash-1214", { ...base, input: 31, output: 1 }, SAT_MORNING)),
);
ok(
  "deepseek prices cache reads at 0.02",
  near(
    nikoapiCost("deepseek-v4.1-flash-1214", { input: 1000, output: 100, cacheRead: 10000, cacheWrite: 0 }, THU_EVENING),
    0.00016,
  ),
  String(
    nikoapiCost("deepseek-v4.1-flash-1214", { input: 1000, output: 100, cacheRead: 10000, cacheWrite: 0 }, THU_EVENING),
  ),
);

ok(
  "gpt-6.2-sol uses the low-price codex group at 0.045",
  nikoRuleFor("gpt-6.2-sol")?.group === "codex-低价不降智" && nikoRuleFor("gpt-6.2-sol")?.groupRatio === 0.045,
);
ok(
  "gpt-6.2-sol standard tier includes cache writes",
  near(
    nikoapiCost("gpt-6.2-sol", { input: 1000, output: 100, cacheRead: 0, cacheWrite: 200 }, THU_EVENING),
    0.0001575,
  ),
  String(nikoapiCost("gpt-6.2-sol", { input: 1000, output: 100, cacheRead: 0, cacheWrite: 200 }, THU_EVENING)),
);
ok(
  "gpt-6.2-sol switches to the long-context tier past 272k",
  near(
    nikoapiCost("gpt-6.2-sol", { input: 300000, output: 1000, cacheRead: 0, cacheWrite: 0 }, THU_EVENING),
    0.054675,
  ),
  String(nikoapiCost("gpt-6.2-sol", { input: 300000, output: 1000, cacheRead: 0, cacheWrite: 0 }, THU_EVENING)),
);
ok(
  "qoder-custom provider prefix resolves to the same model rule",
  near(
    nikoapiCost(
      "qoder-custom-1a54a351-ddbb-48ec-abde-25e999c82f34/gpt-6.2-sol",
      { input: 1000, output: 100, cacheRead: 0, cacheWrite: 200 },
      THU_EVENING,
    ),
    0.0001575,
  ),
);
ok(
  "gpt-6.2 and gpt-6.3 astra share the expensively tiered expression",
  near(
    nikoapiCost("gpt-6.2-astra", { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 300 }, THU_EVENING),
    0.000711,
  ) && near(nikoapiCost("gpt-6.3-astra", { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 300 }, THU_EVENING), 0.000711),
  String(nikoapiCost("gpt-6.2-astra", { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 300 }, THU_EVENING)),
);
ok(
  "gpt astra long-context tier doubles the rates",
  near(
    nikoapiCost("gpt-6.3-astra", { input: 300000, output: 1000, cacheRead: 0, cacheWrite: 0 }, THU_EVENING),
    0.2187,
  ),
  String(nikoapiCost("gpt-6.3-astra", { input: 300000, output: 1000, cacheRead: 0, cacheWrite: 0 }, THU_EVENING)),
);
ok("an unknown model has no gateway cost", nikoapiCost("qfmodel", { ...base, input: 1000 }, THU_EVENING) === null);

console.log(failures ? `\n${failures} check(s) failed` : "\nall nikoapi checks passed");
process.exit(failures ? 1 : 0);
