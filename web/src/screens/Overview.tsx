import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { DEFAULT_PRESET, useAnalytics, useFacets, useStatus, type SessionRow } from "../lib/api";
import { granLabel } from "../lib/chart";
import { TOKEN_CLASSES, paletteFor } from "../lib/chart";
import {
  costOrFree,
  costOrZero,
  dur,
  int,
  moneyUnit,
  pct,
  pctInt,
  perMLabel,
  rate,
  shortModel,
  spendLabel,
  tok,
  usd,
  usdPerM,
  yuan,
  yuanPerM,
  yuanPerMLabel,
} from "../lib/format";
import { useSlice, useSliceHref } from "../lib/slice";
import { useScope } from "../lib/scope";
import { SessionScatter } from "../components/charts/scatter";
import { TimeArea, Sparkline } from "../components/charts/series";
import { ActivityHeatmap, HourStrip } from "../components/charts/heat";
import { RankBars, TimeBars, DeltaBar, SortToggle } from "../components/charts/ranks";
import { ModelLegend } from "../components/charts/base";
import { Chip, Panel, ScrollBox, SectionHeader, Skeleton, Stat, Tile, toneColor } from "../components/ui";
import { BaseHints, StatusBar } from "../components/Chrome";

/**
 * Screen 1, rebuilt for a browser.
 *
 * The TUI's Overview drew a fixed stack of block-glyph charts, one screen at a time.
 * Here the same measurements share one pane, one window and one cross-filter, and the
 * two things a terminal could not do are the point: the charts have real axes you can
 * brush to re-window the whole page, and every bar is a filter — clicking a project or
 * a model narrows everything, including the other screens.
 */

type Split = "class" | "model" | "cost" | "cny";
type SpendSort = "tokens" | "cost" | "cny";

/** The ten-row window every ranked list in the breakdown grid shares; a row is 21px. */
const LIST_WINDOW = 10 * 21;

export default function Overview() {
  const { window, facets, gran, slice, label, setWindow, setPreset, setFacet } = useSlice();
  const { data, isLoading, isFetching } = useAnalytics(window, facets, gran);
  // First appearance, oldest first: a model's colour rank can only be appended
  // to by models that arrive later, never displaced by them.
  const allModels = useFacets().data?.models;
  const modelOrder = useMemo(
    () =>
      allModels
        ?.slice()
        .sort((a, b) => a.first - b.first || a.id.localeCompare(b.id))
        .map((m) => m.id) ?? [],
    [allModels],
  );
  const [, setParams] = useSearchParams();
  const href = useSliceHref();
  const navigate = useNavigate();
  /**
   * What the series stacks by, and the one place a store's shape changes the default.
   *
   * A Qoder store defaults to `model`: most turns carry only the reconstructed context
   * occupancy, so stacking by class would mostly draw one `input` band. Recent
   * third-party rows do record token classes, so the option stays available when
   * `tokenClasses` is true — only the default is model. An OpenCode store defaults to
   * `class` when it records token classes, and falls back to `model` otherwise.
   * The scope's own answer is preferred over `status` because the source list resolves
   * before the first frame — no flicker after the paint.
   */
  const scope = useScope();
  const status = useStatus();
  const classes = (scope.active?.tokenClasses ?? status.data?.tokenClasses) !== false;
  const [picked, setPicked] = useState<Split | null>(null);
  const hasCny = (data?.totals.cny ?? 0) > 0;
  const split: Split =
    picked && (picked !== "class" || classes) && (picked !== "cny" || hasCny)
      ? picked
      : scope.kind === "qoder" || !classes
        ? "model"
        : "class";
  const [muted, setMuted] = useState<Set<string>>(new Set());
  const [hoverSession, setHoverSession] = useState<string | null>(null);
  const [modelSort, setModelSort] = useState<"tokens" | "per">("tokens");
  const [projectSort, setProjectSort] = useState<SpendSort>("tokens");
  const [toolSort, setToolSort] = useState<"calls" | "p95">("calls");
  const [agentSort, setAgentSort] = useState<SpendSort>("tokens");
  const [sessionSort, setSessionSort] = useState<SpendSort>("tokens");

  const params = useSearchParams()[0];
  // Duration on y by default: tokens-vs-cost is the same line (a free model bills 0),
  // while how long a session ran is the axis that separates the outlier shapes.
  const scatterX = params.get("sx") ?? "tokens";
  const scatterY = params.get("sy") ?? "span";

  const series = data?.series;
  /**
   * What the axis actually did. A requested unit that the span cannot afford is coarsened
   * server-side, and saying so is cheaper than letting the reader wonder why "5m" looks
   * like months.
   */
  const axisCaption = useMemo(() => {
    if (!series) return undefined;
    const asked = data?.slice.granRequested;
    const applied = series.gran;
    const base = `by ${granLabel(applied)}`;
    return asked && asked !== applied ? `${base} · ${asked} too dense` : base;
  }, [series, data?.slice.granRequested]);
  const keys = useMemo(() => {
    if (!series) return [];
    if (split === "class") return TOKEN_CLASSES.map((c) => ({ key: c.key, label: c.label, color: c.color }));
    if (split === "cost") return [{ key: "cost", label: "cost", color: "var(--color-good)" }];
    if (split === "cny") return [{ key: "cny", label: "nikoapi ¥", color: "var(--color-good)" }];
    const colors = paletteFor(series.models, modelOrder);
    return series.models.map((m) => ({ key: `m:${m}`, label: m, color: colors.get(m)! }));
  }, [series, split, modelOrder]);

  /** The model stack arrives as index-aligned rows rather than named keys. */
  const buckets = useMemo(() => {
    if (!series) return [];
    if (split !== "model") return series.buckets;
    return series.buckets.map((b, i) => {
      const row: Record<string, number> = {};
      for (const [k, v] of Object.entries(b)) if (typeof v === "number") row[k] = v;
      series.models.forEach((m, k) => {
        row[`m:${m}`] = series.modelTokens[k]?.[i] ?? 0;
      });
      return row;
    }) as unknown as typeof series.buckets;
  }, [series, split]);

  if (isLoading || !data) return <Skeleton />;

  const { totals, kpis, efficiency, tools, projects, models, agents, sessions } = data;
  // Credits and yuan have no exchange rate, so no ranking key ever adds them up:
  // a money sort names one currency, and model unit prices are split into groups.
  const spendOf = (r: { cost: number; cny: number }, key: "cost" | "cny"): number =>
    key === "cny" ? r.cny : r.cost;
  const rankBy = <T extends { tokens: number; cost: number; cny: number }>(
    rows: T[],
    sort: SpendSort,
  ): T[] =>
    [...rows].sort((a, b) =>
      sort === "tokens"
        ? b.tokens - a.tokens
        : spendOf(b, sort) - spendOf(a, sort) || b.tokens - a.tokens,
    );
  const barValue = (r: { tokens: number; cost: number; cny: number }, sort: SpendSort): number =>
    sort === "tokens" ? r.tokens : spendOf(r, sort);
  const spendSortOptions: { key: SpendSort; label: string }[] = [
    { key: "tokens", label: "by tokens" },
    ...(hasCny ? [{ key: "cny" as const, label: "by ¥" }] : []),
    { key: "cost", label: hasCny ? (moneyUnit() === "credit" ? "by cr" : "by $") : "by cost" },
  ];

  // Every breakdown panel prints two readouts and can rank by tokens or by one
  // currency at a time. The bar follows the active key so the list stays monotonic.
  const rankedProjects = rankBy(projects, projectSort);
  const shownProjects = rankedProjects;
  const projectPeak = Math.max(1, ...shownProjects.map((p) => barValue(p, projectSort)));

  const perM = (m: { cost: number; cny: number; tokens: number }, key: "cost" | "cny"): number =>
    m.tokens > 0 ? (spendOf(m, key) / m.tokens) * 1e6 : 0;
  const perMText = (m: { cost: number; cny: number; tokens: number }): string =>
    [
      m.cny > 0 ? yuanPerM(m.cny, m.tokens) : "",
      m.cost > 0 ? usdPerM(m.cost, m.tokens) : "",
    ]
      .filter(Boolean)
      .join(" + ") || usdPerM(m.cost, m.tokens);
  const tokenModels = [...models].sort((a, b) => b.tokens - a.tokens);
  const tokenModelPeak = Math.max(1, ...tokenModels.map((m) => m.tokens));
  const cnyModels = models
    .filter((m) => m.cny > 0)
    .sort((a, b) => perM(b, "cny") - perM(a, "cny") || b.tokens - a.tokens);
  const nativeModels = models
    .filter((m) => m.cny === 0)
    .sort((a, b) => perM(b, "cost") - perM(a, "cost") || b.tokens - a.tokens);
  const cnyModelPeak = Math.max(0, ...cnyModels.map((m) => perM(m, "cny")));
  const nativeModelPeak = Math.max(0, ...nativeModels.map((m) => perM(m, "cost")));
  const modelRow = (m: (typeof models)[number], value: number, per: string) => ({
    key: m.id,
    label: shortModel(m.id),
    value,
    right: tok(m.tokens),
    right2: per,
    sub: `${int(m.calls)} turns · ${m.sessions} sessions · ${costOrFree(m.cost, m.cny)}`,
    active: facets.model === m.id,
    onClick: () => setFacet("model", facets.model === m.id ? null : m.id),
  });
  const cnyModelRows = cnyModels.map((m) =>
    modelRow(m, perM(m, "cny"), yuanPerM(m.cny, m.tokens)),
  );
  const nativeModelRows = nativeModels.map((m) =>
    modelRow(m, perM(m, "cost"), usdPerM(m.cost, m.tokens)),
  );
  const modelColWidths = {
    w1: Math.max(1, ...[...cnyModelRows, ...nativeModelRows].map((r) => r.right.length)),
    w2: Math.max(1, ...[...cnyModelRows, ...nativeModelRows].map((r) => r.right2.length)),
  };

  const rankedTools = [...tools].sort((a, b) =>
    toolSort === "p95" ? b.p95Ms - a.p95Ms || b.calls - a.calls : b.calls - a.calls,
  );
  const shownTools = rankedTools;
  const toolPeak = Math.max(1, ...shownTools.map((t) => (toolSort === "p95" ? t.p95Ms : t.calls)));

  const rankedAgents = rankBy(agents, agentSort);
  const agentPeak = Math.max(1, ...rankedAgents.map((a) => barValue(a, agentSort)));

  const shownSessions = rankBy(sessions, sessionSort).slice(0, 12);
  const seriesTokens = series?.buckets.map((b) => b.total) ?? [];
  const seriesCost = series?.buckets.map((b) => b.cost) ?? [];
  const seriesCny = series?.buckets.map((b) => b.cny) ?? [];
  const seriesTurns = series?.buckets.map((b) => b.turns) ?? [];
  const seriesTools = series?.buckets.map((b) => b.tools) ?? [];
  const seriesErrors = series?.buckets.map((b) => b.errors) ?? [];
  const seriesSessions = series?.buckets.map((b) => b.sessions) ?? [];
  const hasBaseline = slice.from > 0;

  const openSession = (id: string) => navigate(href(`/sessions/${id}`));
  const apiRate = totals.tools > 0 ? totals.errors / totals.tools : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        {/* ── the readout strip ───────────────────────────────────── */}
        <div className="mt-3 grid grid-cols-2 gap-x-2 gap-y-2 sm:grid-cols-3 xl:grid-cols-6">
          <Tile
            label="tokens billed"
            value={tok(totals.total)}
            delta={kpis.tokens.delta}
            prev={tok(kpis.tokens.prev)}
            tone="flow"
            spark={<Sparkline values={seriesTokens} color="var(--color-flow)" />}
            note={
              hasBaseline
                ? "change against the previous window of equal length"
                : "all time — no earlier window to compare"
            }
          />
          <Tile
            label={
              totals.cny > 0 && totals.cost > 0
                ? "spend · ¥ + cr"
                : totals.cny > 0
                  ? "spend · ¥"
                  : spendLabel()
            }
            value={costOrZero(totals.cost, totals.cny)}
            delta={totals.cost > 0 ? kpis.cost.delta : kpis.cny.delta}
            prev={costOrZero(kpis.cost.prev, kpis.cny.prev)}
            tone="good"
            spark={
              <Sparkline
                values={totals.cost > 0 ? seriesCost : seriesCny}
                color="var(--color-good)"
              />
            }
          />
          <Tile
            label="assistant turns"
            value={int(totals.turns)}
            delta={kpis.turns.delta}
            prev={int(kpis.turns.prev)}
            spark={<Sparkline values={seriesTurns} color="var(--color-ink)" />}
          />
          <Tile
            label="tool calls"
            value={int(totals.tools)}
            delta={kpis.tools.delta}
            prev={int(kpis.tools.prev)}
            spark={<Sparkline values={seriesTools} color="var(--color-ink-soft)" />}
            onClick={() => navigate(href("/tools"))}
            note="open the tools screen"
          />
          <Tile
            label="tool errors"
            value={int(totals.errors)}
            delta={kpis.errors.delta}
            prev={int(kpis.errors.prev)}
            tone={totals.errors > 0 ? "danger" : "faint"}
            spark={<Sparkline values={seriesErrors} color="var(--color-danger)" />}
            lowerIsBetter
            note={
              hasBaseline
                ? "failures, so a rise is the bad direction — change against the previous window of equal length"
                : "failures, so a rise is the bad direction — all time, no earlier window to compare"
            }
          />
          <Tile
            label="sessions"
            value={int(totals.sessions)}
            delta={kpis.sessions.delta}
            prev={int(kpis.sessions.prev)}
            spark={<Sparkline values={seriesSessions} color="var(--color-ink)" />}
            note="sessions with at least one assistant turn in this window"
          />
        </div>

        {/* ── the series ──────────────────────────────────────────── */}
        <div className="mt-4">
          <div className="mb-1 flex items-center gap-2">
            <span className="tape text-ink-faint">stack by</span>
            {(
              [
                ["class", "token class"],
                ["model", "model"],
                ["cost", "cost"],
                ["cny", "nikoapi ¥"],
              ] as const
            )
              // A store with no token classes does not get a one-band chart and four
              // empty legend rows: the option is absent, not disabled.
              .filter(([id]) => (id !== "class" || classes) && (id !== "cny" || hasCny))
              .map(([id, text]) => (
                <Chip key={id} active={split === id} onClick={() => setPicked(id)}>
                  {text}
                </Chip>
              ))}
            <ModelLegend
              items={keys}
              active={new Set(keys.map((k) => k.key).filter((k) => !muted.has(k)))}
              onToggle={(k) =>
                setMuted((prev) => {
                  const next = new Set(prev);
                  if (next.has(k)) next.delete(k);
                  else next.add(k);
                  return next;
                })
              }
            />
          </div>
          <TimeArea
            buckets={buckets}
            keys={keys}
            gran={series?.gran ?? "day"}
            caption={axisCaption}
            active={new Set(keys.map((k) => k.key).filter((k) => !muted.has(k)))}
            format={split === "cost" ? (v) => usd(v) : split === "cny" ? (v) => yuan(v) : tok}
            onWindow={setWindow}
            windowLabel={window.kind === "custom" ? label : undefined}
            onClearWindow={() => setPreset(DEFAULT_PRESET)}
            height={196}
            tipExtra={(b) => [
              // Stacking by cost already prints it as the segment row; adding it again
              // here would show the same number twice.
              ...(split === "cost"
                ? b.cny > 0
                  ? [{ label: "nikoapi ¥", value: yuan(b.cny) }]
                  : []
                : split === "cny"
                  ? b.cost > 0
                    ? [{ label: "cost", value: usd(b.cost) }]
                    : []
                  : [
                      ...(b.cny > 0 ? [{ label: "nikoapi ¥", value: yuan(b.cny) }] : []),
                      { label: "cost", value: usd(b.cost) },
                    ]),
              { label: "additions", value: `+${int(b.additions)}` },
              { label: "deletions", value: `−${int(b.deletions)}` },
            ]}
          />
          <div className="micro mt-1">
            drag across the series to set the window for the whole page · {series?.buckets.length ?? 0}{" "}
            buckets · {hasBaseline ? "baseline: previous window" : "baseline: none (all time)"}
          </div>
        </div>

        {/* ── sessions: the plane a table cannot show ─────────────── */}
        <div className="mt-4 grid grid-cols-1 gap-x-4 gap-y-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <SessionScatter
            sessions={sessions}
            url={params}
            xKey={scatterX}
            yKey={scatterY}
            onAxes={(x, y) =>
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.set("sx", x);
                  next.set("sy", y);
                  return next;
                },
                { replace: true },
              )
            }
            onPick={openSession}
            highlightId={hoverSession}
            onHighlight={setHoverSession}
            total={totals.sessions}
          />
          <div className="flex flex-col gap-4">
            <ActivityHeatmap heat={series?.heat ?? emptyHeat()} />
            <div>
              <div className="mb-1 flex items-baseline gap-2">
                <span className="micro shrink-0">turn volume, by hour</span>
                <span className="h-px min-w-2 flex-1 bg-rule" />
                <span className="tape shrink-0 text-ink-faint">
                  peak {int(Math.max(...(series?.hourly ?? [0])))}
                </span>
              </div>
              <HourStrip hourly={series?.hourly ?? []} />
            </div>
          </div>
        </div>

        {/* ── breakdowns ──────────────────────────────────────────── */}
        <div className="mt-4 grid grid-cols-1 gap-x-4 gap-y-4 lg:grid-cols-2 xl:grid-cols-3">
          <Panel
            title="projects"
            right={
              <SortToggle
                value={projectSort}
                onChange={setProjectSort}
                options={spendSortOptions}
              />
            }
          >
            <ScrollBox maxHeight={LIST_WINDOW} className="pr-1">
              <RankBars
                rows={shownProjects.map((p) => ({
                  key: p.project,
                  label: p.project,
                  value: barValue(p, projectSort),
                  sub: `${p.sessions} sessions · ${int(p.turns)} turns · ${costOrFree(p.cost, p.cny)}`,
                  right: tok(p.tokens),
                  right2: costOrFree(p.cost, p.cny),
                  active: facets.project === p.project,
                  color: facets.project === p.project ? "var(--color-flow)" : undefined,
                  onClick: () => setFacet("project", facets.project === p.project ? null : p.project),
                }))}
                max={projectPeak}
                empty="no project activity in this window"
              />
            </ScrollBox>
            <div className="micro mt-1">
              {shownProjects.length > 10 ? `scroll for all ${shownProjects.length} · ` : ""}click a project to filter every screen
            </div>
          </Panel>

          <Panel
            title="models"
            right={
              <SortToggle
                value={modelSort}
                onChange={setModelSort}
                options={[
                  { key: "tokens", label: "by tokens" },
                  { key: "per", label: "by unit price" },
                ] as const}
              />
            }
          >
            {/* A rank row is 21px; ten of them is the window the projects and tools
                cards give their lists, so models shows the same ten and scrolls the
                rest instead of shrinking the card. */}
            <ScrollBox maxHeight={LIST_WINDOW} className="pr-1">
              {modelSort === "per" ? (
                <>
                  {cnyModels.length > 0 && (
                    <>
                      <SectionHeader
                        title={`nikoapi · ${yuanPerMLabel()}`}
                        right={`${cnyModels.length} models`}
                      />
                      <RankBars
                        rows={cnyModelRows}
                        max={cnyModelPeak}
                        widths={modelColWidths}
                        empty="no nikoapi models in this window"
                      />
                    </>
                  )}
                  {nativeModels.length > 0 && (
                    <>
                      <SectionHeader title={`native · ${perMLabel()}`} right={`${nativeModels.length} models`} />
                      <RankBars
                        rows={nativeModelRows}
                        max={nativeModelPeak}
                        widths={modelColWidths}
                        empty="no native models in this window"
                      />
                    </>
                  )}
                  {models.length === 0 && (
                    <div className="tape py-px text-ink-faint">no model usage in this window</div>
                  )}
                </>
              ) : (
                <RankBars
                  rows={tokenModels.map((m) => modelRow(m, m.tokens, perMText(m)))}
                  max={tokenModelPeak}
                  empty="no model usage in this window"
                />
              )}
            </ScrollBox>
            <div className="micro mt-1">
              {models.length > 10 ? `scroll for all ${models.length} · ` : ""}click a model to filter every screen
            </div>
          </Panel>

          <Panel
            title="tools"
            right={
              <SortToggle
                value={toolSort}
                onChange={setToolSort}
                options={[
                  { key: "calls", label: "by calls" },
                  { key: "p95", label: "by p95" },
                ] as const}
              />
            }
          >
            <ScrollBox maxHeight={LIST_WINDOW} className="pr-1">
              <RankBars
                rows={shownTools.map((t) => ({
                  key: t.name,
                  label: t.name,
                  value: toolSort === "p95" ? t.p95Ms : t.calls,
                  right: int(t.calls),
                  right2: dur(t.p95Ms),
                  sub: `${int(t.calls)} calls · ${t.errors} errors · median ${dur(t.p50Ms)} · p95 ${dur(t.p95Ms)}`,
                  color: t.errors > 0 ? "var(--color-warning)" : undefined,
                  onClick: () => navigate(href(`/tools/${encodeURIComponent(t.name)}`)),
                }))}
                max={toolPeak}
                empty="no tool calls in this window"
              />
            </ScrollBox>
            <div className="micro mt-1">
              {shownTools.length > 10 ? `scroll for all ${shownTools.length} · ` : ""}click a tool for its latency distribution and error signatures
            </div>
          </Panel>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-x-4 gap-y-4 lg:grid-cols-2 xl:grid-cols-3">
          <Panel
            title="agents"
            right={
              <SortToggle
                value={agentSort}
                onChange={setAgentSort}
                options={spendSortOptions}
              />
            }
          >
            <RankBars
              rows={rankedAgents.map((a) => ({
                key: a.agent,
                label: a.agent,
                value: barValue(a, agentSort),
                right: `${tok(a.tokens)}`,
                right2: costOrZero(a.cost, a.cny),
                sub: `${int(a.turns)} turns · ${int(a.tools)} calls · ${a.errors} errors`,
                active: facets.agent === a.agent,
                onClick: () => setFacet("agent", facets.agent === a.agent ? null : a.agent),
              }))}
              max={agentPeak}
              empty="no agent activity in this window"
            />
            <div className="mt-2">
              <SectionHeader title="failure rate" />
              {rankedAgents.map((a) => {
                const r = a.tools > 0 ? a.errors / a.tools : 0;
                return (
                  <div key={a.agent} className="flex items-baseline gap-2 py-px">
                    <span className="tape w-[64px] shrink-0 truncate">{a.agent}</span>
                    <DeltaBar delta={r} />
                    <span className="tape tabular w-[38px] shrink-0 text-right text-ink-soft">{pct(r)}</span>
                    <span className="tape shrink-0 text-ink-faint">
                      {a.errors}/{int(a.tools)}
                    </span>
                  </div>
                );
              })}
            </div>
          </Panel>

          <Panel title="efficiency" right={<span className="tape text-ink-faint">same slice</span>}>
            <Stat
              label="cache hit"
              value={pctInt(efficiency.cacheHit)}
              tone="flow"
              title="share of context tokens that came from the prompt cache"
            />
            <Stat
              label="output rate"
              value={rate(efficiency.outputRate)}
              tone="good"
              title="median over turns that produced output"
            />
            <Stat
              label="turn p50 / p90"
              value={`${dur(efficiency.turnMs.p50)} / ${dur(efficiency.turnMs.p90)}`}
            />
            <Stat label="turn p99" value={dur(efficiency.turnMs.p99)} tone="faint" />
            <Stat
              label="context fill"
              value={`${pctInt(efficiency.fill.p50)} / ${pctInt(efficiency.fill.p90)} · max ${pctInt(efficiency.fill.max)}`}
              title="per-turn occupancy of the model window; a sawtooth here is compaction"
            />
            <Stat
              label="turns ended early"
              value={int(efficiency.stopped)}
              tone={efficiency.stopped > 0 ? "warning" : "faint"}
            />
            <Stat
              label="tool failure rate"
              value={pct(apiRate)}
              tone={apiRate > 0.02 ? "warning" : "faint"}
            />
            <SectionHeader title="code written" />
            <Stat label="lines added" value={`+${int(totals.additions)}`} tone="good" />
            <Stat label="lines removed" value={`−${int(totals.deletions)}`} tone="danger" />
            <Stat
              label="net"
              value={`${totals.additions - totals.deletions >= 0 ? "+" : "−"}${int(Math.abs(totals.additions - totals.deletions))}`}
            />
          </Panel>

          <Panel title="rhythm">
            {series && series.gran !== "hour" && series.gran !== "5m" && (
              <>
                <TimeBars
                  label="sessions per day"
                  values={series.buckets.map((b) => ({ ts: b.ts, value: b.sessions }))}
                  gran={series.gran}
                  color="var(--color-ink)"
                  height={86}
                  format={(v) => int(v)}
                />
                <div className="mt-2" />
              </>
            )}
            <TimeBars
              label="turns per bucket"
              values={series?.buckets.map((b) => ({ ts: b.ts, value: b.turns })) ?? []}
              gran={series?.gran ?? "day"}
              color="var(--color-flow)"
              height={86}
              format={(v) => int(v)}
              note={`${int(totals.turns)} assistant turns over ${series?.buckets.length ?? 0} buckets`}
            />
          </Panel>
        </div>

        {/* ── the biggest sessions in this slice ──────────────────── */}
        <Panel
          title="heaviest sessions"
          className="mt-4"
          right={
            <span className="flex items-center gap-2">
              <SortToggle
                value={sessionSort}
                onChange={setSessionSort}
                options={spendSortOptions}
              />
              <span className="tape text-ink-faint">
                top {shownSessions.length} of {int(totals.sessions)} · hover to locate in the plot
              </span>
            </span>
          }
        >
          <div className="grid grid-cols-1 gap-x-6 lg:grid-cols-2">
            {shownSessions.map((s: SessionRow) => (
                <button
                  key={s.id}
                  type="button"
                  onMouseEnter={() => setHoverSession(s.id)}
                  onMouseLeave={() => setHoverSession(null)}
                  onClick={() => openSession(s.id)}
                  className="flex w-full items-baseline gap-2 border-b border-rule/60 py-[3px] text-left hover:bg-ink/5"
                >
                  <span className="tape min-w-0 flex-1 truncate">{s.title ?? s.firstPrompt ?? s.id}</span>
                  <span className="tape shrink-0 text-ink-faint">{s.project}</span>
                  <span className="tape tabular shrink-0" style={{ color: toneColor("flow") }}>
                    {tok(s.tokens)}
                  </span>
                  <span className="tape tabular shrink-0 text-good">{costOrFree(s.cost, s.cny)}</span>
                  <span className="tape tabular shrink-0 text-ink-faint">{int(s.turns)}t</span>
                  {s.errors > 0 && <span className="tape shrink-0 text-danger">{s.errors}×</span>}
                </button>
              ))}
          </div>
        </Panel>
      </div>

      <StatusBar
        hints={
          <>
            <BaseHints /> · drag the series to re-window · click any bar to cross-filter
          </>
        }
        info={
          <>
            window {label} · {isFetching ? "refreshing…" : `${int(totals.sessions)} sessions in slice`}
          </>
        }
      />
    </div>
  );
}

const emptyHeat = () => Array.from({ length: 7 }, () => new Array(24).fill(0));
