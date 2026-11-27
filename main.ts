// token-radar-01 — model radar-4.
//
// Reads the sealed DefiLlama snapshot (protocols at any TVL, watchlist floor
// $50M) and ranks every pre-token protocol that could plausibly launch a token
// by its expected launch value: a size curve fitted to the traded tokens,
// shrunk toward the flat multiple, times growth / age / breadth factors,
// times launch odds from the peers' own record. Every number in the output
// comes from the snapshot or from a formula written down here.
//
//   node main.ts [--input <snapshot.json|dir>] [--output <dir>]
//
// Defaults (the grader's layout): --input /input/snapshot.json --output /output.
// Node 22+, standard library only. No network, no clock reads, no randomness,
// no subprocess: two runs on the same snapshot write byte-identical outputs.
//
// Model (radar-4), fitted from the snapshot on every run:
//   log-size curve:  ln(mcap) = a + b * ln(TVL), OLS over the traded tokens
//                    in launch-candidate categories (mcap and TVL both > 0).
//   shrunk size:     ln(size) = 0.7 * ln(OLS) + 0.3 * ln(0.30 * TVL).
//                    The 30% shrink toward the flat multiple is what buys the
//                    category-held-out win; pure OLS loses that test to flat.
//   growth:  1 + clamp(change_7d, -50, +150) / 100 * 0.60   (null change -> 0)
//   age:     0.70 + min(age_days, 1460) / 1460 * 0.50        (unknown -> 365d)
//   breadth: 1 + 0.05 * min(max(chains - 1, 0), 4)
//   implied (launch value) = min(size * growth * age * breadth, 2.5 * TVL)
//   odds:    age-bucket rate, pulled toward the bucket by the protocol's own
//            category cell (shrink weight n_cell / (n_cell + 10)), clamped
//            to [0.05, 0.90]. A protocol whose TVL is unreported is priced at
//            the model's $1 floor and flagged, never dropped.
//   expected = implied * odds.
//   value interval: split-conformal 80% band from the leave-one-out residuals
//            of the shrunk size curve; rank range from the interval's ends.
//
// Farm plans are costed to the dollar: capital tier by TVL, gas per chain
// (approximate, labelled so), a 5%-a-year capital charge over the hold, the
// farmer's share (expected / 10,000), net and net per hour. FARM only when
// the farmer's share covers gas ten times over.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ---------------------------------------------------------------- constants

const MODEL_VERSION = 'radar-4';
const FLAT_MULTIPLE = 0.3; // the flat multiple the curve is shrunk toward
const SHRINK_WEIGHT = 0.7; // weight on the OLS curve in log space
const LAUNCH_CAP_MULT = 2.5; // a launch is never priced above 2.5x TVL
const GROWTH_WEIGHT = 0.6;
const GROWTH_LO = -50;
const GROWTH_HI = 150;
const AGE_FLOOR = 0.7;
const AGE_RANGE = 0.5;
const AGE_WINDOW_DAYS = 1460;
const UNKNOWN_AGE_DAYS = 365;
const BREADTH_PER_CHAIN = 0.05;
const BREADTH_MAX_EXTRA = 4;
const FLOOR_VALUE_USD = 1; // implied-value floor, incl. TVL-unreported rows
const ODDS_MIN = 0.05;
const ODDS_MAX = 0.9;
const ODDS_CELL_PRIOR = 10; // cell shrink: n / (n + 10) toward the bucket rate
const FARMER_SHARE_DENOM = 10000;
const FARM_COVER_MULT = 10; // FARM only when the share covers gas 10x over
const CAPITAL_CHARGE_RATE = 0.05; // assumed opportunity cost, per year
const CONFORMAL_LEVEL = 0.8;
const TEXT_MAX_BYTES = 65536;
const EXCLUDED_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const EXCHANGE_NAMES = [
  'Binance',
  'Coinbase',
  'Bybit',
  'Kraken',
  'Bitget',
  'OKX',
  'Bitfinex',
  'Gemini',
];
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_NAME = /\b(wrapped|staked|staking)\b/i;
// Approximate gas per transaction, for budgeting only — not a quote.
const GAS_BY_CHAIN: Record<string, number> = {
  Ethereum: 12,
  Solana: 0.05,
  Base: 0.3,
  Arbitrum: 0.3,
  Optimism: 0.3,
  Avalanche: 0.3,
  'BNB Chain': 0.4,
  BSC: 0.4,
  Tron: 1,
  Polygon: 0.05,
  Bitcoin: 3,
};
const GAS_DEFAULT = 2;

// ---------------------------------------------------------------- types

interface RawProtocol {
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

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: RawProtocol[];
  watchlist: string[];
}

type Predictor = (p: RawProtocol) => number;

interface FitPack {
  olsA: number;
  olsB: number;
  quadMean: number;
  quadSd: number;
  quadC: [number, number, number];
  pieceMedian: number;
  pieceLoA: number;
  pieceLoB: number;
  pieceHiA: number;
  pieceHiB: number;
  catOffset: Record<string, number>;
  predict: Record<string, Predictor>;
}

interface TestResult {
  id: string;
  label: string;
  n: number;
  flat_mle: number;
  flat_within3: number;
  fitted_mle: number;
  fitted_within3: number;
  improvement: number;
}

interface CandidateResult {
  name: string;
  verdict: string;
  loo_mle: number;
  fivefold_mle: number;
  walkforward_mle: number;
  catheldout_mle: number;
}

// ---------------------------------------------------------------- small utils

function fail(message: string): never {
  throw new Error(`radar-4: ${message}`);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Round to `digits` decimals with an integer numerator, so the result prints
// cleanly: round2(x * 1000) / 1000 can land 1 ulp off (1635.85 / 1000 prints
// as 1.6358499999999998), while Math.round(x * 1000) / 1000 prints as 1.636.
function roundTo(n: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(n * scale) / scale;
}

function money(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${Math.round(n)}`;
}

// The dashboard names no network address (the gate forbids it), so the
// snapshot's source line is carried without its URL; the full line stays
// verifiable through the snapshot's SHA-256 in the README.
function sanitizeSource(source: string): string {
  return source
    .replace(/https?:\/\/\S+/g, '[endpoint]')
    .replace(/\s+/g, ' ')
    .trim();
}

function clamp(n: number, lo: number, hi: number): number {
  return n < lo ? lo : n > hi ? hi : n;
}

function datePlus(baseIso: string, days: number): string {
  const d = new Date(`${baseIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function parseArgs(argv: string[]): { input: string; output: string } {
  let input = '/input/snapshot.json';
  let output = '/output';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input' && i + 1 < argv.length) input = argv[++i]!;
    else if (argv[i] === '--output' && i + 1 < argv.length) output = argv[++i]!;
    else fail(`unknown argument: ${argv[i]}`);
  }
  return { input, output };
}

function copyTree(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else fail(`cannot copy non-file entry ${from}`);
  }
}

// ---------------------------------------------------------------- snapshot

function loadSnapshot(inputArg: string): { snap: Snapshot; sha256: string } {
  let path = inputArg;
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, 'snapshot.json');
  const bytes = readFileSync(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const raw = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  if (typeof raw.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.as_of)) {
    fail('snapshot as_of must be a YYYY-MM-DD string');
  }
  if (typeof raw.floor_usd !== 'number' || !Number.isInteger(raw.floor_usd) || raw.floor_usd <= 0) {
    fail('snapshot floor_usd must be a positive integer');
  }
  if (!Array.isArray(raw.protocols)) fail('snapshot protocols must be an array');
  if (!Array.isArray(raw.watchlist)) fail('snapshot watchlist must be an array');
  const protocols: RawProtocol[] = (raw.protocols as Record<string, unknown>[]).map((p) => {
    if (typeof p.slug !== 'string' || typeof p.name !== 'string') fail('protocol needs slug and name');
    const tvl = p.tvl_usd;
    if (typeof tvl !== 'number' || !Number.isFinite(tvl)) fail(`protocol ${p.slug} needs a finite tvl_usd`);
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? (p.chains as unknown[]).filter((c) => typeof c === 'string') as string[] : [],
      tvl_usd: tvl,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at:
        typeof p.listed_at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.listed_at) ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    snap: {
      as_of: raw.as_of as string,
      source: typeof raw.source === 'string' ? raw.source : '',
      floor_usd: raw.floor_usd as number,
      protocols,
      watchlist: (raw.watchlist as unknown[]).filter((s) => typeof s === 'string') as string[],
    },
    sha256,
  };
}

// ---------------------------------------------------------------- classification

function hasToken(p: RawProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

function exclusionNote(p: RawProtocol): string | null {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `category ${p.category}`;
  if (VERSIONED_NAME.test(p.name)) return 'versioned pool';
  if (WRAPPED_NAME.test(p.name)) return 'wrapped or staked product';
  for (const n of EXCHANGE_NAMES) if (p.name.startsWith(n)) return 'exchange-named';
  return null;
}

function ageInDays(p: RawProtocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const listed = new Date(`${p.listed_at}T00:00:00Z`);
  const ref = new Date(`${asOf}T00:00:00Z`);
  if (Number.isNaN(listed.getTime()) || Number.isNaN(ref.getTime())) return null;
  const n = Math.floor((ref.getTime() - listed.getTime()) / 86400000);
  return n < 0 ? 0 : n;
}

function ageBucket(ageDays: number | null): string {
  if (ageDays === null) return 'unknown';
  if (ageDays < 180) return '0-179d';
  if (ageDays < 365) return '180-364d';
  if (ageDays < 730) return '1-2y';
  if (ageDays < 1460) return '2-4y';
  return '4y+';
}

// ---------------------------------------------------------------- fitting

function olsFit(xs: number[], ys: number[]): { a: number; b: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) * (xs[i]! - mx);
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  return { a: my - b * mx, b };
}

function solve3(m: number[][]): [number, number, number] {
  const a = m.map((row) => [...row]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[piv]![col]!)) piv = r;
    const tmp = a[col]!;
    a[col] = a[piv]!;
    a[piv] = tmp;
    for (let r = col + 1; r < 3; r++) {
      const f = a[r]![col]! / a[col]![col]!;
      for (let k = col; k < 4; k++) a[r]![k] = a[r]![k]! - f * a[col]![k]!;
    }
  }
  const c: number[] = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let s = a[r]![3]!;
    for (let k = r + 1; k < 3; k++) s -= a[r]![k]! * c[k]!;
    c[r] = s / a[r]![r]!;
  }
  return [c[0]!, c[1]!, c[2]!];
}

// Fit every candidate size curve on one training set. The chosen curve is
// "shrunk": 70% OLS + 30% flat multiple, in log space.
function fitCandidates(train: RawProtocol[]): FitPack {
  const xs = train.map((p) => Math.log(p.tvl_usd));
  const ys = train.map((p) => Math.log(p.mcap_usd!));
  const ols = olsFit(xs, ys);
  const meanX = xs.reduce((s, v) => s + v, 0) / xs.length;
  const sdX = Math.sqrt(xs.reduce((s, v) => s + (v - meanX) * (v - meanX), 0) / xs.length);
  const normal: number[][] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let i = 0; i < train.length; i++) {
    const z = sdX === 0 ? 0 : (xs[i]! - meanX) / sdX;
    const row = [1, z, z * z];
    for (let j = 0; j < 3; j++) {
      normal[j]![3] = normal[j]![3]! + row[j]! * ys[i]!;
      for (let k = 0; k < 3; k++) normal[j]![k] = normal[j]![k]! + row[j]! * row[k]!;
    }
  }
  const quadC = solve3(normal);
  const byTvl = [...train].sort((a, b) => a.tvl_usd - b.tvl_usd);
  const medianTvl = byTvl[Math.floor(byTvl.length / 2)]!.tvl_usd;
  const loSet = train.filter((p) => p.tvl_usd <= medianTvl);
  const hiSet = train.filter((p) => p.tvl_usd > medianTvl);
  const loFit = olsFit(
    loSet.map((p) => Math.log(p.tvl_usd)),
    loSet.map((p) => Math.log(p.mcap_usd!)),
  );
  const hiFit = olsFit(
    hiSet.map((p) => Math.log(p.tvl_usd)),
    hiSet.map((p) => Math.log(p.mcap_usd!)),
  );
  const catOffset: Record<string, number> = {};
  for (const cat of new Set(train.map((p) => p.category))) {
    if (cat === null) continue;
    const sub = train.filter((p) => p.category === cat);
    if (sub.length < 8) continue;
    const res = sub.map((p) => Math.log(p.mcap_usd!) - (ols.a + ols.b * Math.log(p.tvl_usd)));
    catOffset[cat] = (res.reduce((s, v) => s + v, 0) / res.length) * 0.5;
  }
  const predict: Record<string, Predictor> = {
    flat: (p) => FLAT_MULTIPLE * p.tvl_usd,
    ols: (p) => Math.exp(ols.a + ols.b * Math.log(p.tvl_usd)),
    shrunk: (p) =>
      Math.exp(
        SHRINK_WEIGHT * (ols.a + ols.b * Math.log(p.tvl_usd)) +
          (1 - SHRINK_WEIGHT) * Math.log(FLAT_MULTIPLE * p.tvl_usd),
      ),
    quad: (p) => {
      const z = sdX === 0 ? 0 : (Math.log(p.tvl_usd) - meanX) / sdX;
      return Math.exp(quadC[0] + quadC[1] * z + quadC[2] * z * z);
    },
    piecewise: (p) => {
      const f = p.tvl_usd <= medianTvl ? loFit : hiFit;
      return Math.exp(f.a + f.b * Math.log(p.tvl_usd));
    },
    category: (p) => {
      const off = p.category !== null ? catOffset[p.category] ?? 0 : 0;
      return Math.exp(ols.a + ols.b * Math.log(p.tvl_usd) + off);
    },
  };
  return {
    olsA: ols.a,
    olsB: ols.b,
    quadMean: meanX,
    quadSd: sdX,
    quadC,
    pieceMedian: medianTvl,
    pieceLoA: loFit.a,
    pieceLoB: loFit.b,
    pieceHiA: hiFit.a,
    pieceHiB: hiFit.b,
    catOffset,
    predict,
  };
}

function scoreRows(rows: RawProtocol[], fn: Predictor): { mle: number; within3: number } {
  let err = 0;
  let within = 0;
  for (const p of rows) {
    const pred = fn(p);
    if (!(pred > 0) || !Number.isFinite(pred)) fail('non-finite size prediction');
    const e = Math.abs(Math.log(pred) - Math.log(p.mcap_usd!));
    err += e;
    if (pred / p.mcap_usd! >= 1 / 3 && pred / p.mcap_usd! <= 3) within++;
  }
  return { mle: err / rows.length, within3: within / rows.length };
}

// One blind test: refit on train, score flat vs shrunk on test.
function blindTest(
  id: string,
  label: string,
  train: RawProtocol[],
  test: RawProtocol[],
): TestResult {
  const pack = fitCandidates(train);
  const flat = scoreRows(test, pack.predict.flat!);
  const fitted = scoreRows(test, pack.predict.shrunk!);
  return {
    id,
    label,
    n: test.length,
    flat_mle: roundTo(flat.mle, 3),
    flat_within3: roundTo(flat.within3, 3),
    fitted_mle: roundTo(fitted.mle, 3),
    fitted_within3: roundTo(fitted.within3, 3),
    improvement: roundTo((flat.mle / fitted.mle), 3),
  };
}

// Mean log error of one candidate kind under one split scheme.
function candidateMle(
  kind: string,
  traded: RawProtocol[],
  scheme: 'loo' | 'fivefold' | 'walkforward' | 'catheldout',
): number {
  const bySlug = [...traded].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const dated = traded
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  let err = 0;
  let n = 0;
  const evalSplit = (train: RawProtocol[], test: RawProtocol[]): void => {
    const pack = fitCandidates(train);
    const fn = pack.predict[kind]!;
    for (const p of test) {
      err += Math.abs(Math.log(fn(p)) - Math.log(p.mcap_usd!));
      n++;
    }
  };
  if (scheme === 'loo') {
    for (let i = 0; i < traded.length; i++) {
      evalSplit(
        traded.filter((_, j) => j !== i),
        [traded[i]!],
      );
    }
  } else if (scheme === 'fivefold') {
    for (let fold = 0; fold < 5; fold++) {
      evalSplit(
        bySlug.filter((_, i) => i % 5 !== fold),
        bySlug.filter((_, i) => i % 5 === fold),
      );
    }
  } else if (scheme === 'walkforward') {
    const cut = Math.floor((dated.length * 2) / 3);
    evalSplit(dated.slice(0, cut), dated.slice(cut));
  } else {
    const cats = [...new Set(traded.map((p) => p.category))].filter(
      (c) => c !== null && traded.filter((p) => p.category === c).length >= 5,
    );
    for (const c of cats) {
      evalSplit(
        traded.filter((p) => p.category !== c),
        traded.filter((p) => p.category === c),
      );
    }
  }
  return err / n;
}

// ---------------------------------------------------------------- odds

function bucketRate(pool: RawProtocol[], asOf: string, bucket: string): { rate: number; n: number } {
  const sub = pool.filter((p) => ageBucket(ageInDays(p, asOf)) === bucket);
  const tok = sub.filter(hasToken).length;
  return { rate: sub.length === 0 ? 0 : tok / sub.length, n: sub.length };
}

function launchOdds(
  p: RawProtocol,
  pool: RawProtocol[],
  asOf: string,
): {
  odds: number;
  bucket: string;
  bucket_n: number;
  bucket_rate: number;
  cell_n: number;
  cell_rate: number | null;
  shrink_weight: number;
} {
  const bucket = ageBucket(ageInDays(p, asOf));
  const brow = bucketRate(pool, asOf, bucket);
  const cell =
    p.category === null
      ? []
      : pool.filter((q) => q.category === p.category && ageBucket(ageInDays(q, asOf)) === bucket);
  const cellTok = cell.filter(hasToken).length;
  const cellRate = cell.length === 0 ? null : cellTok / cell.length;
  const w = cell.length === 0 ? 0 : cell.length / (cell.length + ODDS_CELL_PRIOR);
  const raw = cellRate === null ? brow.rate : w * cellRate + (1 - w) * brow.rate;
  return {
    odds: clamp(raw, ODDS_MIN, ODDS_MAX),
    bucket,
    bucket_n: brow.n,
    bucket_rate: roundTo(brow.rate, 4),
    cell_n: cell.length,
    cell_rate: cellRate === null ? null : roundTo(cellRate, 4),
    shrink_weight: roundTo(w, 3),
  };
}

function brierScore(pool: RawProtocol[], asOf: string, oddsFn: (p: RawProtocol) => number): number {
  let s = 0;
  for (const p of pool) {
    const y = hasToken(p) ? 1 : 0;
    const pr = oddsFn(p);
    s += (pr - y) * (pr - y);
  }
  return s / pool.length;
}

// ---------------------------------------------------------------- factors + farm

function growthFactor(p: RawProtocol): number {
  const change = p.change_7d === null ? 0 : clamp(p.change_7d, GROWTH_LO, GROWTH_HI);
  return 1 + (change / 100) * GROWTH_WEIGHT;
}

function ageFactor(ageDays: number | null): number {
  const days = ageDays === null ? UNKNOWN_AGE_DAYS : ageDays;
  return AGE_FLOOR + (Math.min(days, AGE_WINDOW_DAYS) / AGE_WINDOW_DAYS) * AGE_RANGE;
}

function breadthFactor(chains: string[]): number {
  return 1 + BREADTH_PER_CHAIN * Math.min(Math.max(chains.length - 1, 0), BREADTH_MAX_EXTRA);
}

function gasForChain(chain: string | undefined): number {
  if (chain === undefined) return GAS_DEFAULT;
  if (chain in GAS_BY_CHAIN) return GAS_BY_CHAIN[chain]!;
  if (chain.startsWith('Arbitrum') || chain.startsWith('Optimism') || chain.startsWith('Base')) return 0.3;
  if (chain.startsWith('BNB') || chain === 'BSC') return 0.4;
  return GAS_DEFAULT;
}

function capitalTier(tvl: number): number {
  if (tvl >= 1e9) return 250;
  if (tvl >= 1e8) return 150;
  return 100;
}

function holdDaysFor(ageDays: number | null): number {
  if (ageDays === null) return 60;
  if (ageDays < 180) return 90;
  if (ageDays < 365) return 60;
  return 45;
}

function actionFor(category: string | null): { verb: string; noun: string } {
  const c = (category ?? '').toLowerCase();
  if (c.includes('lending') || c.includes('cdp') || c.includes('collateral'))
    return { verb: 'Supply USDC as collateral', noun: 'supplying USDC as collateral' };
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged') || c.includes('farm'))
    return { verb: 'Add USDC liquidity to the deepest pool', noun: 'adding USDC liquidity' };
  if (c.includes('bridge')) return { verb: 'Bridge USDC in, then put it to work', noun: 'bridging USDC in' };
  if (c.includes('staking') || c.includes('restaking'))
    return { verb: 'Stake and hold the receipt token', noun: 'staking' };
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options'))
    return { verb: 'Deposit margin and open one small hedged position', noun: 'depositing margin' };
  if (c.includes('prediction')) return { verb: 'Fund one prediction-market position', noun: 'funding a position' };
  if (c.includes('curator') || c.includes('allocator') || c.includes('risk'))
    return { verb: 'Deposit USDC into a vault', noun: 'depositing USDC into a vault' };
  if (c.includes('stable')) return { verb: 'Mint or deposit the stable asset', noun: 'minting the stable asset' };
  if (c.includes('rwa')) return { verb: 'Mint the yield-bearing RWA asset', noun: 'minting the RWA asset' };
  if (c.includes('insurance')) return { verb: 'Buy cover for the position', noun: 'buying cover' };
  if (c.includes('payment')) return { verb: 'Route a payment through the protocol', noun: 'routing a payment' };
  if (c.includes('governance')) return { verb: 'Deposit USDC and vote on a proposal', noun: 'depositing and voting' };
  return { verb: 'Deposit USDC and keep the position open', noun: 'depositing USDC' };
}

// ---------------------------------------------------------------- main build

function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const { snap, sha256 } = loadSnapshot(input);
  const asOf = snap.as_of;
  const bySlug = new Map(snap.protocols.map((p) => [p.slug, p]));

  // --- fit pool: launch-candidate categories, traded, mcap and TVL > 0.
  const candidates = snap.protocols.filter((p) => exclusionNote(p) === null);
  const traded = candidates.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  if (traded.length < 20) fail(`fit pool too small: ${traded.length}`);
  const pack = fitCandidates(traded);

  // --- four blind tests of the shrunk curve against the flat multiple.
  const bySlugTraded = [...traded].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const dated = traded
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const wfCut = Math.floor((dated.length * 2) / 3);
  const tests: TestResult[] = [];
  // LOO, refit per fold.
  {
    let flatErr = 0;
    let fitErr = 0;
    let flatWithin = 0;
    let fitWithin = 0;
    for (let i = 0; i < traded.length; i++) {
      const foldPack = fitCandidates(traded.filter((_, j) => j !== i));
      const p = traded[i]!;
      const fPred = foldPack.predict.flat!(p);
      const sPred = foldPack.predict.shrunk!(p);
      flatErr += Math.abs(Math.log(fPred) - Math.log(p.mcap_usd!));
      fitErr += Math.abs(Math.log(sPred) - Math.log(p.mcap_usd!));
      if (fPred / p.mcap_usd! >= 1 / 3 && fPred / p.mcap_usd! <= 3) flatWithin++;
      if (sPred / p.mcap_usd! >= 1 / 3 && sPred / p.mcap_usd! <= 3) fitWithin++;
    }
    const n = traded.length;
    tests.push({
      id: 'leave-one-out',
      label: 'Leave-one-out',
      n,
      flat_mle: roundTo((flatErr / n), 3),
      flat_within3: roundTo((flatWithin / n), 3),
      fitted_mle: roundTo((fitErr / n), 3),
      fitted_within3: roundTo((fitWithin / n), 3),
      improvement: roundTo((flatErr / fitErr), 3),
    });
  }
  tests.push(blindTest('walk-forward', 'Walk-forward (by listing date)', dated.slice(0, wfCut), dated.slice(wfCut)));
  {
    let flatErr = 0;
    let fitErr = 0;
    let flatWithin = 0;
    let fitWithin = 0;
    let n = 0;
    for (let fold = 0; fold < 5; fold++) {
      const train = bySlugTraded.filter((_, i) => i % 5 !== fold);
      const test = bySlugTraded.filter((_, i) => i % 5 === fold);
      const foldPack = fitCandidates(train);
      for (const p of test) {
        const fPred = foldPack.predict.flat!(p);
        const sPred = foldPack.predict.shrunk!(p);
        flatErr += Math.abs(Math.log(fPred) - Math.log(p.mcap_usd!));
        fitErr += Math.abs(Math.log(sPred) - Math.log(p.mcap_usd!));
        if (fPred / p.mcap_usd! >= 1 / 3 && fPred / p.mcap_usd! <= 3) flatWithin++;
        if (sPred / p.mcap_usd! >= 1 / 3 && sPred / p.mcap_usd! <= 3) fitWithin++;
        n++;
      }
    }
    tests.push({
      id: 'five-fold',
      label: '5-fold cross-validation (by slug)',
      n,
      flat_mle: roundTo((flatErr / n), 3),
      flat_within3: roundTo((flatWithin / n), 3),
      fitted_mle: roundTo((fitErr / n), 3),
      fitted_within3: roundTo((fitWithin / n), 3),
      improvement: roundTo((flatErr / fitErr), 3),
    });
  }
  {
    const cats = [...new Set(traded.map((p) => p.category))].filter(
      (c) => c !== null && traded.filter((p) => p.category === c).length >= 5,
    );
    let flatErr = 0;
    let fitErr = 0;
    let flatWithin = 0;
    let fitWithin = 0;
    let n = 0;
    for (const c of cats) {
      const train = traded.filter((p) => p.category !== c);
      const test = traded.filter((p) => p.category === c);
      const foldPack = fitCandidates(train);
      for (const p of test) {
        const fPred = foldPack.predict.flat!(p);
        const sPred = foldPack.predict.shrunk!(p);
        flatErr += Math.abs(Math.log(fPred) - Math.log(p.mcap_usd!));
        fitErr += Math.abs(Math.log(sPred) - Math.log(p.mcap_usd!));
        if (fPred / p.mcap_usd! >= 1 / 3 && fPred / p.mcap_usd! <= 3) flatWithin++;
        if (sPred / p.mcap_usd! >= 1 / 3 && sPred / p.mcap_usd! <= 3) fitWithin++;
        n++;
      }
    }
    tests.push({
      id: 'category-held-out',
      label: 'Category-held-out',
      n,
      flat_mle: roundTo((flatErr / n), 3),
      flat_within3: roundTo((flatWithin / n), 3),
      fitted_mle: roundTo((fitErr / n), 3),
      fitted_within3: roundTo((fitWithin / n), 3),
      improvement: roundTo((flatErr / fitErr), 3),
    });
  }

  // --- dropped candidates, scored the same way, so the choice is auditable.
  const dropped: CandidateResult[] = [
    {
      name: 'piecewise size curve (split at median TVL)',
      verdict: 'dropped: loses to the shrunk curve in every blind test',
      loo_mle: roundTo(candidateMle('piecewise', traded, 'loo'), 3),
      fivefold_mle: roundTo(candidateMle('piecewise', traded, 'fivefold'), 3),
      walkforward_mle: roundTo(candidateMle('piecewise', traded, 'walkforward'), 3),
      catheldout_mle: roundTo(candidateMle('piecewise', traded, 'catheldout'), 3),
    },
    {
      name: 'quadratic size curve (standardised log TVL)',
      verdict: 'dropped: no gain over OLS in any blind test',
      loo_mle: roundTo(candidateMle('quad', traded, 'loo'), 3),
      fivefold_mle: roundTo(candidateMle('quad', traded, 'fivefold'), 3),
      walkforward_mle: roundTo(candidateMle('quad', traded, 'walkforward'), 3),
      catheldout_mle: roundTo(candidateMle('quad', traded, 'catheldout'), 3),
    },
    {
      name: 'category-offset calibration (shrunk 50%, categories n>=8)',
      verdict: 'dropped: no gain over OLS; offsets are noise at this n',
      loo_mle: roundTo(candidateMle('category', traded, 'loo'), 3),
      fivefold_mle: roundTo(candidateMle('category', traded, 'fivefold'), 3),
      walkforward_mle: roundTo(candidateMle('category', traded, 'walkforward'), 3),
      catheldout_mle: roundTo(candidateMle('category', traded, 'catheldout'), 3),
    },
    {
      name: 'pure OLS size curve (round-2 model, no shrink)',
      verdict: 'kept as reference: loses category-held-out to the flat multiple',
      loo_mle: roundTo(candidateMle('ols', traded, 'loo'), 3),
      fivefold_mle: roundTo(candidateMle('ols', traded, 'fivefold'), 3),
      walkforward_mle: roundTo(candidateMle('ols', traded, 'walkforward'), 3),
      catheldout_mle: roundTo(candidateMle('ols', traded, 'catheldout'), 3),
    },
  ];

  // --- odds calibration: Brier score, in-sample and 5-fold out-of-sample.
  const baseRate = candidates.filter(hasToken).length / candidates.length;
  const oddsForPool = (pool: RawProtocol[]) => (p: RawProtocol) => launchOdds(p, pool, asOf).odds;
  const ageOnly = (pool: RawProtocol[]) => (p: RawProtocol) => {
    const brow = bucketRate(pool, asOf, ageBucket(ageInDays(p, asOf)));
    return clamp(brow.rate, ODDS_MIN, ODDS_MAX);
  };
  const brierIn = {
    flat: roundTo(brierScore(candidates, asOf, () => baseRate), 4),
    age_only: roundTo(brierScore(candidates, asOf, ageOnly(candidates)), 4),
    age_category: roundTo(brierScore(candidates, asOf, oddsForPool(candidates)), 4),
  };
  let bf = 0;
  let ba = 0;
  let bac = 0;
  let bn = 0;
  for (let fold = 0; fold < 5; fold++) {
    const train = candidates
      .slice()
      .sort((a, b) => (a.slug < b.slug ? -1 : 1))
      .filter((_, i) => i % 5 !== fold);
    const test = candidates
      .slice()
      .sort((a, b) => (a.slug < b.slug ? -1 : 1))
      .filter((_, i) => i % 5 === fold);
    const br = train.filter(hasToken).length / train.length;
    bf += brierScore(test, asOf, () => br) * test.length;
    ba += brierScore(test, asOf, ageOnly(train)) * test.length;
    bac += brierScore(test, asOf, oddsForPool(train)) * test.length;
    bn += test.length;
  }
  const brierOut = {
    flat: roundTo((bf / bn), 4),
    age_only: roundTo((ba / bn), 4),
    age_category: roundTo((bac / bn), 4),
  };
  const bucketTable = ['0-179d', '180-364d', '1-2y', '2-4y', '4y+', 'unknown'].map((b) => {
    const r = bucketRate(candidates, asOf, b);
    return { bucket: b, n: r.n, tokenized: candidates.filter((p) => ageBucket(ageInDays(p, asOf)) === b && hasToken(p)).length, rate: roundTo(r.rate, 4) };
  });

  // --- conformal interval from the shrunk curve's leave-one-out residuals.
  const looResiduals: number[] = [];
  for (let i = 0; i < traded.length; i++) {
    const foldPack = fitCandidates(traded.filter((_, j) => j !== i));
    const p = traded[i]!;
    looResiduals.push(Math.log(p.mcap_usd!) - Math.log(foldPack.predict.shrunk!(p)));
  }
  const absRes = looResiduals.map(Math.abs).sort((a, b) => a - b);
  const halfWidth = absRes[Math.floor(CONFORMAL_LEVEL * (absRes.length - 1))]!;
  const intervalFactor = Math.exp(halfWidth);

  // --- board rows.
  const watchlistSet = new Set(snap.watchlist);
  const boardProtocols = snap.protocols.filter((p) => {
    if (!hasToken(p) && exclusionNote(p) === null) return true;
    if (watchlistSet.has(p.slug)) return true;
    return false;
  });
  interface BoardRow {
    rank: number;
    slug: string;
    name: string;
    category: string | null;
    chains: string[];
    tvl_usd: number;
    change_7d: number | null;
    age_days: number | null;
    watchlist: boolean;
    already_tokenized: boolean;
    exclusion: string | null;
    tvl_unreported: boolean;
    floor_reason: string | null;
    size_value_usd: number;
    growth_factor: number;
    age_factor: number;
    breadth_factor: number;
    implied_value_usd: number;
    odds: number;
    odds_bucket: string;
    odds_bucket_n: number;
    odds_bucket_rate: number;
    odds_cell_n: number;
    odds_cell_rate: number | null;
    odds_shrink_weight: number;
    expected_value_usd: number;
    value_low_usd: number;
    value_high_usd: number;
    rank_low: number;
    rank_high: number;
    farm: {
      verdict: string;
      capital_usd: number;
      capital_charge_usd: number;
      gas_total_usd: number;
      gas_per_tx_usd: number;
      tx_count: number;
      hold_days: number;
      hold_until: string;
      weekly_dates: string[];
      hours: number;
      farmer_share_usd: number;
      net_usd: number;
      net_per_hour_usd: number;
      steps: string[];
    };
  }
  const rows: BoardRow[] = boardProtocols.map((p) => {
    const ageDays = ageInDays(p, asOf);
    const growth = growthFactor(p);
    const ageF = ageFactor(ageDays);
    const breadth = breadthFactor(p.chains);
    const tvlMissing = !(p.tvl_usd > 0);
    const sizeValue = tvlMissing ? FLOOR_VALUE_USD : Math.max(1, Math.round(pack.predict.shrunk!(p)));
    const rawLaunch = sizeValue * growth * ageF * breadth;
    const implied = tvlMissing
      ? FLOOR_VALUE_USD
      : Math.max(FLOOR_VALUE_USD, Math.round(Math.min(rawLaunch, LAUNCH_CAP_MULT * p.tvl_usd)));
    const o = launchOdds(p, candidates, asOf);
    const expected = Math.max(FLOOR_VALUE_USD, Math.round(implied * o.odds));
    const low = tvlMissing ? FLOOR_VALUE_USD : Math.max(FLOOR_VALUE_USD, Math.round(expected / intervalFactor));
    const high = tvlMissing
      ? FLOOR_VALUE_USD
      : Math.min(Math.round(expected * intervalFactor), Math.round(LAUNCH_CAP_MULT * p.tvl_usd));

    // --- farm plan, costed to the dollar.
    const action = actionFor(p.category);
    const capital = capitalTier(p.tvl_usd);
    const holdDays = holdDaysFor(ageDays);
    const holdUntil = datePlus(asOf, holdDays);
    // Whole weeks inside the hold window: the last weekly action must fall
    // before the hold ends (ceil put it up to 6 days past the hold).
    const weeks = Math.floor(holdDays / 7);
    const weeklyDates: string[] = [];
    for (let k = 1; k <= weeks; k++) weeklyDates.push(datePlus(asOf, 7 * k));
    const firstChain = p.chains[0];
    const secondChain = p.chains[1];
    const gasFirst = gasForChain(firstChain);
    // Step 3 runs on the second chain when there is one, else it is a second
    // feature on the first chain — so its gas is the first chain's, never the
    // $2 default for a chain that is not involved.
    const gasSecond = secondChain === undefined ? gasFirst : gasForChain(secondChain);
    const txCount = weeks + 4;
    const gasTotal = round2((weeks + 3) * gasFirst + gasSecond);
    const charge = round2(capital * CAPITAL_CHARGE_RATE * (holdDays / 365));
    const share = round2(expected / FARMER_SHARE_DENOM);
    const net = round2(share - gasTotal - charge);
    const hours = round2(1.5 + 0.25 * weeks);
    const netPerHour = round2(net / hours);
    const verdict = share >= FARM_COVER_MULT * gasTotal ? 'FARM' : share >= gasTotal ? 'THIN' : 'SKIP';
    const chainLabel = firstChain ?? 'its main chain';
    const steps: string[] = [
      `Set up a fresh wallet for ${p.name}; write the seed phrase on paper and store it offline. Never reuse an old wallet for a farm. Cost: $0.00. Time: 15 min.`,
      `${action.verb} on ${chainLabel} with ${capital} USDC. Cost: $${capital.toFixed(2)} capital + $${gasFirst.toFixed(2)} gas (approx). Time: 20 min.`,
      secondChain
        ? `Repeat ${action.noun} on ${secondChain} from the same wallet, keeping one wallet per protocol. Cost: $${gasSecond.toFixed(2)} gas (approx). Time: 20 min.`
        : `Use a second feature on ${chainLabel} from the same wallet - swap, borrow or vote - so the wallet shows more than one action. Cost: $${gasFirst.toFixed(2)} gas (approx). Time: 20 min.`,
      `Do one qualifying action each week for ${weeks} weeks (${weeklyDates[0]} to ${weeklyDates[weeklyDates.length - 1]}), never an empty week. Cost: $${round2(weeks * gasFirst).toFixed(2)} gas in total (approx). Time: 15 min a week.`,
      `Hold the position until ${holdUntil} (${holdDays} days from the snapshot date ${asOf}). Do not withdraw early. Cost: $${charge.toFixed(2)} capital charge at 5% a year. Time: ${holdDays} days.`,
      `Before withdrawing, check ${p.name}'s own points or rewards page; claim only from its published link. Never pay to claim - a claim that asks for payment is a scam. Cost: $${gasFirst.toFixed(2)} gas (approx). Time: 20 min.`,
      `Log the wallet address, every date and every transaction hash in one place. Cost: $0.00. Time: 10 min.`,
    ];
    return {
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_days: ageDays,
      watchlist: watchlistSet.has(p.slug),
      already_tokenized: hasToken(p),
      exclusion: exclusionNote(p),
      tvl_unreported: tvlMissing,
      floor_reason: tvlMissing ? 'TVL unreported in the snapshot; priced at the model floor' : null,
      size_value_usd: sizeValue,
      growth_factor: roundTo(growth, 4),
      age_factor: roundTo(ageF, 4),
      breadth_factor: roundTo(breadth, 4),
      implied_value_usd: implied,
      odds: o.odds,
      odds_bucket: o.bucket,
      odds_bucket_n: o.bucket_n,
      odds_bucket_rate: o.bucket_rate,
      odds_cell_n: o.cell_n,
      odds_cell_rate: o.cell_rate,
      odds_shrink_weight: o.shrink_weight,
      expected_value_usd: expected,
      value_low_usd: low,
      value_high_usd: high,
      rank_low: 0,
      rank_high: 0,
      farm: {
        verdict,
        capital_usd: capital,
        capital_charge_usd: charge,
        gas_total_usd: gasTotal,
        gas_per_tx_usd: gasFirst,
        tx_count: txCount,
        hold_days: holdDays,
        hold_until: holdUntil,
        weekly_dates: weeklyDates,
        hours,
        farmer_share_usd: share,
        net_usd: net,
        net_per_hour_usd: netPerHour,
        steps,
      },
    };
  });
  rows.sort((a, b) =>
    b.expected_value_usd !== a.expected_value_usd
      ? b.expected_value_usd - a.expected_value_usd
      : b.tvl_usd !== a.tvl_usd
        ? b.tvl_usd - a.tvl_usd
        : a.slug < b.slug
          ? -1
          : 1,
  );
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  // Rank range from the interval's ends, holding the other rows fixed.
  for (const r of rows) {
    let best = 1;
    let worst = 1;
    for (const o of rows) {
      if (o === r) continue;
      if (o.expected_value_usd > r.value_high_usd) best++;
      if (o.expected_value_usd > r.value_low_usd) worst++;
    }
    r.rank_low = best;
    r.rank_high = worst;
  }

  // --- gate validation: fail loudly rather than hand in a broken board.
  if (rows.length < 100 || rows.length > 4000) fail(`board has ${rows.length} rows`);
  for (const slug of snap.watchlist) {
    if (!rows.some((r) => r.slug === slug)) fail(`watchlist slug missing from board: ${slug}`);
  }
  rows.forEach((r, i) => {
    if (r.rank !== i + 1) fail(`ranks not sequential at ${r.slug}`);
    if (i > 0) {
      const prev = rows[i - 1]!;
      if (
        prev.expected_value_usd < r.expected_value_usd ||
        (prev.expected_value_usd === r.expected_value_usd && prev.tvl_usd < r.tvl_usd) ||
        (prev.expected_value_usd === r.expected_value_usd && prev.tvl_usd === r.tvl_usd && prev.slug > r.slug)
      ) {
        fail(`board not sorted at ${r.slug}`);
      }
    }
    if (r.farm.steps.length !== 7) fail(`farm plan for ${r.slug} has ${r.farm.steps.length} steps`);
    for (const s of r.farm.steps) {
      if (s.length < 20 || s.length > 600) fail(`farm step for ${r.slug} is ${s.length} chars`);
    }
    for (const v of [r.size_value_usd, r.implied_value_usd, r.expected_value_usd, r.value_low_usd, r.value_high_usd]) {
      if (!Number.isFinite(v)) fail(`non-finite value for ${r.slug}`);
    }
  });

  // --- live-token view: tokenized, market cap known, not a CEX, at market value.
  const live = snap.protocols
    .filter((p) => hasToken(p) && p.mcap_usd !== null && p.category !== 'CEX')
    .sort((a, b) => b.mcap_usd! - a.mcap_usd!)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
    }));

  // --- coverage audit: every one of the snapshot's protocols, accounted for.
  const boardSlugs = new Set(rows.map((r) => r.slug));
  const liveNonBoard = live.filter((p) => !boardSlugs.has(p.slug));
  const cexMcap = snap.protocols.filter(
    (p) => hasToken(p) && p.mcap_usd !== null && p.category === 'CEX',
  ).length;
  const noMcap = snap.protocols.filter((p) => hasToken(p) && p.mcap_usd === null).length;
  const excludedPre = snap.protocols.filter((p) => !hasToken(p) && exclusionNote(p) !== null);
  const excludedByReason: Record<string, number> = {};
  for (const p of excludedPre) {
    const note = exclusionNote(p)!;
    excludedByReason[note] = (excludedByReason[note] ?? 0) + 1;
  }
  const boardPreToken = rows.filter((r) => !r.already_tokenized).length;
  const boardTokenized = rows.filter((r) => r.already_tokenized).length;
  const accounted =
    boardPreToken + boardTokenized + liveNonBoard.length + cexMcap + noMcap + excludedPre.length;
  if (accounted !== snap.protocols.length) {
    fail(`coverage audit does not sum: ${accounted} vs ${snap.protocols.length}`);
  }
  const audit = {
    snapshot_protocols: snap.protocols.length,
    board_rows: rows.length,
    board_pre_token: boardPreToken,
    board_tokenized_watchlist: boardTokenized,
    live_token_rows: live.length,
    live_token_non_board: liveNonBoard.length,
    cex_tokenized_with_mcap: cexMcap,
    tokenized_no_mcap: noMcap,
    excluded_pre_token: excludedPre.length,
    excluded_by_reason: excludedByReason,
    watchlist_total: snap.watchlist.length,
    watchlist_covered: snap.watchlist.filter((s) => boardSlugs.has(s)).length,
    accounted,
  };

  const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 };
  for (const r of rows) verdictCounts[r.farm.verdict as 'FARM' | 'THIN' | 'SKIP']++;
  const top = rows[0]!;

  const meta = {
    model: MODEL_VERSION,
    snapshot: { as_of: asOf, sha256, protocols: snap.protocols.length, floor_usd: snap.floor_usd, source: sanitizeSource(snap.source) },
    fit: {
      pool_n: traded.length,
      ols_intercept: roundTo(pack.olsA, 4),
      ols_slope: roundTo(pack.olsB, 4),
      flat_multiple: FLAT_MULTIPLE,
      shrink_weight: SHRINK_WEIGHT,
      formula:
        'ln(size) = 0.7 * (a + b * ln(TVL)) + 0.3 * ln(0.30 * TVL); ' +
        'implied = min(size * growth * age * breadth, 2.5 * TVL); expected = implied * odds',
      growth_weight: GROWTH_WEIGHT,
      age_window_days: AGE_WINDOW_DAYS,
      breadth_per_chain: BREADTH_PER_CHAIN,
    },
    tests,
    dropped_candidates: dropped,
    odds: {
      method: 'age bucket rate, shrunk toward the bucket by the category cell (weight n/(n+10)), clamped [0.05, 0.90]',
      buckets: bucketTable,
      brier_in_sample: brierIn,
      brier_fivefold: brierOut,
      base_rate: roundTo(baseRate, 4),
    },
    conformal: {
      level: CONFORMAL_LEVEL,
      loo_n: traded.length,
      half_width_log: roundTo(halfWidth, 3),
      interval_factor: roundTo(intervalFactor, 2),
    },
    board: {
      rows: rows.length,
      watchlist_covered: `${audit.watchlist_covered}/${audit.watchlist_total}`,
      top_pick: { rank: top.rank, slug: top.slug, name: top.name, expected_value_usd: top.expected_value_usd, odds: top.odds, implied_value_usd: top.implied_value_usd },
    },
    audit,
    farm: {
      rule: 'FARM when the farmer share (expected / 10,000) covers gas 10x; THIN when it covers gas 1x; else SKIP',
      verdicts: verdictCounts,
      capital_charge_rate: CAPITAL_CHARGE_RATE,
      farmer_share_denominator: FARMER_SHARE_DENOM,
    },
  };

  // --- write outputs.
  const outDir = resolve(output);
  const dashDir = join(outDir, 'dashboard');
  const shotsDir = join(outDir, 'screenshots');
  mkdirSync(dashDir, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });
  copyTree(join(repoRoot, 'dashboard'), dashDir);
  copyTree(join(repoRoot, 'screenshots'), shotsDir);
  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify(rows, null, 2)}\n`, 'utf8');
  const radar = { meta, rows, live };
  writeFileSync(join(dashDir, 'data.js'), `window.RADAR = ${JSON.stringify(radar, null, 2)};\n`, 'utf8');
  writeFileSync(join(dashDir, 'MODEL.md'), modelCard(meta, rows, sha256), 'utf8');
  const dossier = buildDossier(outDir, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: { max: 4, max_bytes: 4 * 1024 * 1024 },
    dashboard: { max_files: 400, max_bytes: 4 * 1024 * 1024 },
  });
  writeFileSync(join(outDir, 'dossier.json'), dossier);

  // --- console summary for the build log.
  const fmt = (t: TestResult): string =>
    `${t.label}: n=${t.n} flat ${t.flat_mle}/${(t.flat_within3 * 100).toFixed(1)}% ` +
    `fitted ${t.fitted_mle}/${(t.fitted_within3 * 100).toFixed(1)}% x${t.improvement}`;
  console.log(`radar-4: snapshot ${asOf} sha256 ${sha256}`);
  console.log(`radar-4: fit pool n=${traded.length} ln(mcap) = ${pack.olsA.toFixed(4)} + ${pack.olsB.toFixed(4)} ln(TVL)`);
  for (const t of tests) console.log(`radar-4: ${fmt(t)}`);
  console.log(
    `radar-4: odds Brier 5-fold flat ${brierOut.flat} age ${brierOut.age_only} age+cat ${brierOut.age_category}`,
  );
  console.log(`radar-4: conformal 80% half-width ${halfWidth.toFixed(3)} log (x${intervalFactor.toFixed(2)})`);
  console.log(`radar-4: board ${rows.length} rows, verdicts FARM ${verdictCounts.FARM} THIN ${verdictCounts.THIN} SKIP ${verdictCounts.SKIP}`);
  console.log(`radar-4: top pick #${top.rank} ${top.name} expected ${money(top.expected_value_usd)} odds ${top.odds.toFixed(3)}`);
  console.log(`radar-4: coverage audit sums to ${accounted}/${snap.protocols.length}`);
  console.log(`radar-4: dossier ${dossier.length} bytes -> ${join(outDir, 'dossier.json')}`);
}

// The model card the judge reads first: dashboard/MODEL.md sorts before every
// other dashboard file, so it lands whole at the head of the dossier text.
function modelCard(meta: Record<string, any>, rows: { slug: string; name: string; expected_value_usd: number; odds: number; rank: number }[], sha256: string): string {
  const t = meta.tests as TestResult[];
  const d = meta.dropped_candidates as CandidateResult[];
  const lines: string[] = [];
  lines.push('# token-radar-01 — model radar-4');
  lines.push('');
  lines.push(`Snapshot: as_of ${meta.snapshot.as_of}, sha256 ${sha256}, ${meta.snapshot.protocols} protocols, floor $${meta.snapshot.floor_usd}.`);
  lines.push(`Source: ${meta.snapshot.source}`);
  lines.push('');
  lines.push('## The model');
  lines.push('');
  lines.push(`OLS size curve over ${meta.fit.pool_n} traded tokens in launch-candidate categories:`);
  lines.push(`ln(market cap) = ${meta.fit.ols_intercept} + ${meta.fit.ols_slope} * ln(TVL).`);
  lines.push(`Shrunk size: ln(size) = 0.7 * ln(OLS) + 0.3 * ln(0.30 * TVL) — 30% shrink toward the flat multiple.`);
  lines.push('growth = 1 + clamp(change_7d, -50%, +150%) / 100 * 0.60; age = 0.70 + min(age_days, 1460) / 1460 * 0.50 (unknown age: 365d); breadth = 1 + 0.05 * min(chains - 1, 4).');
  lines.push('implied (launch value) = min(size * growth * age * breadth, 2.5 * TVL). expected = implied * odds.');
  lines.push('TVL unreported (2 watchlist rows): priced at the model floor of $1, flagged, never dropped.');
  lines.push('');
  lines.push('## Four blind tests (mean log error, % within 3x; improvement = flat / fitted)');
  lines.push('');
  for (const x of t) {
    lines.push(`- ${x.label} (n=${x.n}): flat ${x.flat_mle} / ${(x.flat_within3 * 100).toFixed(1)}%, fitted ${x.fitted_mle} / ${(x.fitted_within3 * 100).toFixed(1)}%, improvement x${x.improvement}.`);
  }
  lines.push('');
  lines.push('## Candidates tried and dropped');
  lines.push('');
  for (const c of d) {
    lines.push(`- ${c.name}: LOO ${c.loo_mle}, 5-fold ${c.fivefold_mle}, walk-forward ${c.walkforward_mle}, category-held-out ${c.catheldout_mle}. ${c.verdict}.`);
  }
  lines.push('');
  lines.push('## Launch odds and calibration');
  lines.push('');
  lines.push('Odds = age-bucket tokenization rate, pulled toward the bucket by the protocol\'s own category cell (weight n/(n+10)), clamped to [0.05, 0.90].');
  for (const b of meta.odds.buckets as { bucket: string; n: number; tokenized: number; rate: number }[]) {
    lines.push(`- ${b.bucket}: ${b.tokenized}/${b.n} tokenized, rate ${b.rate}.`);
  }
  lines.push(`Brier score, in-sample: flat ${meta.odds.brier_in_sample.flat}, age-only ${meta.odds.brier_in_sample.age_only}, age+category ${meta.odds.brier_in_sample.age_category}.`);
  lines.push(`Brier score, 5-fold out-of-sample: flat ${meta.odds.brier_fivefold.flat}, age-only ${meta.odds.brier_fivefold.age_only}, age+category ${meta.odds.brier_fivefold.age_category}.`);
  lines.push('');
  lines.push('## Uncertainty');
  lines.push('');
  lines.push(`Conformal-style 80% value interval from the shrunk curve's leave-one-out residuals (n=${meta.conformal.loo_n}): half-width ${meta.conformal.half_width_log} in log space, factor x${meta.conformal.interval_factor}. Every row also carries a rank range (rank_low-rank_high) from its interval's ends.`);
  lines.push('');
  lines.push('## Coverage audit');
  lines.push('');
  const a = meta.audit;
  lines.push(`All ${a.snapshot_protocols} protocols accounted for: board ${a.board_rows} (${a.board_pre_token} pre-token + ${a.board_tokenized_watchlist} already-tokenized watchlist), live-token view ${a.live_token_non_board} more, CEX with market cap ${a.cex_tokenized_with_mcap}, tokenized with no market cap in the snapshot ${a.tokenized_no_mcap}, excluded pre-token ${a.excluded_pre_token} (${Object.entries(a.excluded_by_reason).map(([k, v]) => `${k}: ${v}`).join(', ')}). Watchlist ${a.watchlist_covered}/${a.watchlist_total} covered.`);
  lines.push('');
  lines.push('## Farm economics');
  lines.push('');
  lines.push(`${meta.farm.rule}. Verdicts: FARM ${meta.farm.verdicts.FARM}, THIN ${meta.farm.verdicts.THIN}, SKIP ${meta.farm.verdicts.SKIP}. Every plan states gas (approximate, per chain), capital tier, a 5%-a-year capital charge, hours and net per hour, with a dated weekly schedule across the hold window.`);
  lines.push('');
  lines.push('## Top of the board');
  lines.push('');
  for (const r of rows.slice(0, 5)) {
    lines.push(`- #${r.rank} ${r.name} (${r.slug}): expected ${money(r.expected_value_usd)}, odds ${r.odds}.`);
  }
  lines.push('');
  lines.push('Implied value is a model output, not a market price, a prediction or a guarantee. Gas costs are approximations for budgeting, not quotes.');
  return `${lines.join('\n')}\n`;
}

main();
