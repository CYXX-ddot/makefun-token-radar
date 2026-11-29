// Score the sealed snapshot and generate the ranked board and its offline dashboard data.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Heuristic assumptions shared by every protocol. */
export const MODEL = {
  base_multiple: 0.25,
  growth_sensitivity_pct: 20,
  growth_range: 0.25,
  maturity_floor: 0.65,
  maturity_half_life_days: 365,
  unknown_age_days: 90,
};

export type ModelConstants = typeof MODEL;
export const MODEL_VERSION = 'radar-2';

/** How many pre-token protocols below the watchlist floor the early radar carries, by TVL. */
export const EARLY_ROWS = 160;

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row, with the same farm plan as the board. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  farm_steps: string[];
  watchlist: boolean;
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard needs: the board, the live set, and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The three multipliers and the implied value one protocol gets under `model`. */
export function impliedValue(protocol: SnapshotProtocol, asOf: string, model: ModelConstants): { implied: number; growthPct: number; growthMult: number; maturityMult: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  // Saturation limits the impact of short-lived inflows and low-base percentage spikes.
  const growthPct = finite(protocol.change_7d, 0);
  const growthMult = 1 + model.growth_range * Math.tanh(growthPct / model.growth_sensitivity_pct);
  // Listing age proxies observed operating history. Each half-life halves the remaining discount.
  const ageForModel = age ?? model.unknown_age_days;
  const remainingDiscount = (1 - model.maturity_floor) * 2 ** (-ageForModel / model.maturity_half_life_days);
  const maturityMult = 1 - remainingDiscount;
  const base = protocol.tvl_usd * model.base_multiple;
  const implied = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(base * growthMult * maturityMult)));
  return { implied, growthPct, growthMult, maturityMult, age };
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol is one the board may rank: pre-token, not an exchange, not a versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** The headline sentence's figures: how many watchlist slugs, how many rows, how many live protocols. */
export interface BoardSummary {
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const index = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug, even one the snapshot no longer carries (it cannot, but the
  // board's coverage is the gate's row and is never gambled on a missing record).
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: pre-token protocols below the watchlist floor, by TVL, capped. Never a replacement
  // for a watchlist row: a chosen protocol stays chosen.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const { implied, growthPct, growthMult, maturityMult, age } = impliedValue(p, snapshot.as_of, model);
    return { p, implied, growthPct, growthMult, maturityMult, age };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    implied_value_usd: s.implied,
    model: {
      base_multiple: model.base_multiple,
      growth_pct: s.growthPct,
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      age_days: s.age,
    },
    farm_steps: farmSteps(s.p, s.age).map(stepText),
  }));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

export function stepText(step: FarmStep): string {
  return `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
}

interface FarmRoute {
  inspect: string;
  enter: string;
  exit: string;
  wait?: string;
  simulation?: boolean;
}

function farmRoute(category: string | null): FarmRoute | undefined {
  switch (category) {
    case 'Lending':
    case 'Uncollateralized Lending':
      return {
        inspect: 'Find a supply-only market and note its utilization, available withdrawal liquidity and any wallet restrictions.',
        enter: 'Supply a supported asset to that market. Record the receipt balance and keep debt at zero.',
        exit: 'Check available liquidity and redeem the supply receipt. If liquidity is short, test a partial withdrawal.',
      };
    case 'CDP':
    case 'Collateral Markets':
      return {
        inspect: 'Check the minimum debt, collateral requirements, liquidation threshold and repayment asset. Skip the position if the minimum exceeds the test budget.',
        enter: 'If there is a savings route, use it. For a collateral-only trial, deposit supported collateral only if it can be withdrawn with zero debt.',
        exit: 'Review the debt balance and withdraw unlocked collateral or redeem the savings receipt.',
      };
    case 'Dexs':
    case 'DEX Aggregator':
    case 'Cross Chain DEX':
      return {
        inspect: 'Compare both directions on a supported liquid pair. Check the minimum received, pool fee and total round-trip price impact.',
        enter: 'Execute one swap using up to $20 of a supported asset if the preview shows under 0.5% price impact. Save the fill and fee.',
        exit: 'Quote the reverse swap and record the net amount recovered if you choose to swap back.',
        wait: 'same session',
      };
    case 'Liquidity Manager':
      return {
        inspect: 'Check the managed pool pair, price range, deposit ratio and withdrawal cost before acquiring either asset.',
        enter: 'Use the quoted ratio for a small liquidity deposit. Record shares received and the two token amounts.',
        exit: 'Redeem the shares and compare each returned token amount with the original deposit.',
      };
    case 'Bridge':
    case 'Canonical Bridge':
    case 'Anchor BTC':
    case 'Decentralized BTC':
      return {
        inspect: 'Find a supported route between wallets you control. Check the asset contract, minimum transfer, arrival estimate and return fees.',
        enter: 'Send the smallest transfer within budget and verify the received asset and amount on the destination explorer.',
        exit: 'Review the reverse route and save the quoted return fee and delay. Return the funds if the fee fits the budget.',
        wait: 'use the quoted settlement time and set a 24-hour follow-up',
      };
    case 'Liquid Staking':
    case 'Liquid Restaking':
    case 'Restaking':
    case 'Staking Pool':
      return {
        inspect: 'Read the staking minimum, validator or restaking exposure, withdrawal queue and receipt-token redemption terms.',
        enter: 'Stake a supported asset in the lowest-minimum eligible route and record the receipt amount or delegation ID.',
        exit: 'Request unstaking and record the unlock date. Reopen the app on that date and claim the released assets.',
      };
    case 'Derivatives':
    case 'Prediction Market':
      return {
        inspect: 'Check minimum order size, fees, settlement and withdrawal rules. Compare the live quote against a paper order first.',
        enter: 'If the app supports a demo, place and close one demo order. Otherwise log the entry and exit quotes for a simulated $10 position.',
        exit: 'Calculate simulated proceeds after quoted fees and funding or settlement charges. Record whether the minimum would fit the budget.',
        wait: 'same session',
        simulation: true,
      };
    case 'Risk Curators':
    case 'Onchain Capital Allocator':
    case 'Yield':
    case 'Yield Aggregator':
    case 'Farm':
    case 'Leveraged Farming':
    case 'Options Vault':
    case 'RWA':
    case 'Basis Trading':
    case 'CeDeFi':
    case 'Indexes':
    case 'Stablecoin Wrapper':
    case 'Dual-Token Stablecoin':
      return {
        inspect: 'Identify a public vault or savings product listing this operator. Check accepted assets, deposit caps, eligibility, fees and redemption windows.',
        enter: 'If an eligible route is open and its minimum fits the budget, deposit into the simplest unlevered vault or savings route. Record shares and assets from the receipt.',
        exit: 'Preview redemption, record the withdrawal fee and request redemption if the window is open. Set a reminder for any unlock date.',
      };
    default:
      return undefined;
  }
}

export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = p.chains[0] ? ` on ${p.chains[0]}` : ' on a network confirmed in the official docs';
  const capital = p.tvl_usd >= 50_000_000 ? 50 : 25;
  const feeCap = p.chains[0] === 'Ethereum' || p.chains[0] === 'Bitcoin' ? 10 : 3;
  const route = farmRoute(p.category);
  const review = age !== null && age < 180 ? '7 days' : '14 days';
  const steps: FarmStep[] = [
    {
      text: `Open the DefiLlama profile for ${p.name} (${p.slug}), follow its website link and confirm the app supports your wallet${chain}. Copy the product or campaign URL and check published eligibility before funding.`,
      cost: '$0',
      time: '10 minutes',
    },
    {
      text: route?.inspect ?? 'Find the official campaign or product docs and record the published action, supported chain and minimum. If there is no public action, bookmark the announcements page for the follow-up.',
      cost: '$0 to review',
      time: '10–15 minutes',
    },
  ];
  if (route) {
    steps.push(
      {
        text: `${route.enter} Preview the total cost first and defer if it exceeds the caps or the app offers no eligible route.`,
        cost: route.simulation
          ? '$0 for a dry run'
          : `up to $${capital} in test capital and $${feeCap} in transaction fees`,
        time: '10–20 minutes',
      },
      {
        text: route.exit,
        cost: route.simulation
          ? '$0 for a dry run'
          : `preview first, cap transaction fees at $${feeCap}`,
        time: `10 minutes plus any settlement or unlock, review ${route.wait ?? `after ${review}`}`,
      },
    );
  }
  steps.push({
    text: `Reopen ${p.name}'s official announcements after ${review}. Match any published criteria to your saved receipt or quote. Record the cutoff and claim deadline if a campaign is listed.`,
    cost: '$0 to check',
    time: '5 minutes',
  });
  return steps;
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js, with the same farm plan as the board. */
export function radarRow(row: BoardRow, watchlist: boolean): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    farm_steps: row.farm_steps,
    watchlist,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const watchlist = new Set(snapshot.watchlist);
  const early = board.filter((r) => !watchlist.has(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map((row) => radarRow(row, watchlist.has(row.slug))),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100) return `the board has only ${board.length} rows`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'the board contains duplicate slugs';
  if (board.filter((r) => !snapshot.watchlist.includes(r.slug)).length < 60) return 'the board needs at least 60 protocols outside the watchlist';
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
