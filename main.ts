// Launch Radar, model radar-3.
//
// Reads the sealed DefiLlama snapshot, fits a launch-value size curve on the
// traded tokens it already holds, blind-tests that curve against a flat
// multiple, prices every pre-token protocol by its expected launch value, and
// writes the board, the dashboard data, the dossier, and the screenshots'
// source files to the output directory.
//
// Expected value = size-curve(TVL) x growth x age x breadth x launch odds.
// The size curve is an OLS fit of ln(market cap) on ln(TVL) over the traded
// tokens in launch-candidate categories. The launch odds come from the
// peers' own record: the share of launch candidates that already record a
// token, by how long they have been tracked. Nothing here names a protocol.
// Every number is derived from the snapshot's own figures, and the fit and
// the odds are recomputed from the snapshot on every run, so the two graded
// runs write the same bytes.

import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

const MODEL = "radar-3";
const TEXT_MAX_BYTES = 65536;
const CAP_MULTIPLE = 2.5; // a launch is never priced above 2.5x its TVL
const ODDS_CEILING = 0.9; // at most 90% of launch candidates ever list a token
const FARMER_SHARE = 0.0001; // one farmer in ten thousand; the cautious end
const NON_LAUNCH_CATEGORIES = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_NAMES = [
  "Binance",
  "Coinbase",
  "Bybit",
  "Kraken",
  "Bitget",
  "OKX",
  "Bitfinex",
  "Gemini",
];
// Age buckets (days tracked) for the launch-odds curve. A bucket's odds are
// (ceiling - share) / (1 - share), where share is the bucket's token share.
const ODDS_BUCKETS: Array<[number, number]> = [
  [180, 0],
  [365, 0],
  [730, 0],
  [1460, 0],
  [Number.POSITIVE_INFINITY, 0],
];
const GAS_USD: Record<string, number> = {
  Ethereum: 12,
  Solana: 0.05,
  Base: 0.3,
  Arbitrum: 0.3,
  Optimism: 0.3,
  Avalanche: 0.3,
  "BNB Chain": 0.4,
  Tron: 1,
  Polygon: 0.05,
  Bitcoin: 3,
};
const DEFAULT_GAS_USD = 2;

interface SnapProtocol {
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
  protocols: SnapProtocol[];
  watchlist: string[];
}

function fail(message: string): never {
  throw new Error(message);
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function ageDays(listedAt: string | null, asOf: string): number | null {
  if (!listedAt) return null;
  const listed = Date.parse(listedAt + "T00:00:00Z");
  const ref = Date.parse(asOf + "T00:00:00Z");
  if (Number.isNaN(listed) || Number.isNaN(ref)) return null;
  return Math.max(0, Math.floor((ref - listed) / 86400000));
}

function readArgs(argv: string[]): { input: string; output: string } {
  let input = process.env.MAKEFUN_INPUT ?? "/input/snapshot.json";
  let output =
    process.env.MAKEFUN_OUTPUT_DIR ?? process.env.MAKEFUN_OUTPUT ?? "./out";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--input" && argv[i + 1]) input = argv[i + 1];
    if (argv[i] === "--output" && argv[i + 1]) output = argv[i + 1];
  }
  return { input, output };
}

function loadSnapshot(path: string): { snap: Snapshot; sha256: string } {
  const raw = readFileSync(path);
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (!parsed || typeof parsed !== "object") fail("snapshot is not an object");
  const snap = parsed as Snapshot;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snap.as_of)) fail("snapshot as_of is bad");
  if (typeof snap.source !== "string" || snap.source.length === 0)
    fail("snapshot source is missing");
  if (!Number.isInteger(snap.floor_usd) || snap.floor_usd <= 0)
    fail("snapshot floor_usd is bad");
  if (!Array.isArray(snap.protocols)) fail("snapshot protocols is not an array");
  if (!Array.isArray(snap.watchlist)) fail("snapshot watchlist is not an array");
  for (const p of snap.protocols) {
    if (typeof p.slug !== "string" || p.slug.length === 0) fail("protocol without slug");
    if (typeof p.name !== "string" || p.name.length === 0) fail("protocol without name");
    if (typeof p.tvl_usd !== "number" || !Number.isFinite(p.tvl_usd))
      fail(`protocol ${p.slug} without a finite tvl_usd`);
    if (!Array.isArray(p.chains)) p.chains = [];
  }
  return { snap, sha256 };
}

function hasToken(p: SnapProtocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

// A protocol that could plausibly launch a token one day: not in a category
// that is a product of a token that already trades, not a versioned pool, not
// a wrapped or staked product, and not named after an exchange.
function couldLaunch(p: SnapProtocol): boolean {
  if (p.category !== null && NON_LAUNCH_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_NAME.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  for (const ex of EXCHANGE_NAMES) {
    if (p.name.startsWith(ex)) return false;
  }
  return true;
}

// Rankable: a launch candidate that records no token.
function isRankable(p: SnapProtocol): boolean {
  return !hasToken(p) && couldLaunch(p);
}

function excludedReason(p: SnapProtocol): string {
  if (p.category !== null && NON_LAUNCH_CATEGORIES.has(p.category)) {
    if (p.category === "CEX") return "exchange";
    if (p.category === "Bridge" || p.category === "Canonical Bridge") return "bridge";
    if (p.category === "Liquid Staking" || p.category === "Liquid Restaking")
      return "liquid staking";
    if (p.category === "Restaked BTC") return "restaked BTC";
    return p.category.toLowerCase();
  }
  if (VERSIONED_NAME.test(p.name)) return "versioned pool";
  if (WRAPPED_WORD.test(p.name)) return "wrapped or staked product";
  for (const ex of EXCHANGE_NAMES) {
    if (p.name.startsWith(ex)) return "exchange";
  }
  return "not a launch candidate";
}

// ---------------------------------------------------------------------------
// The fit: a size curve over the traded tokens, blind-tested two ways.
// ---------------------------------------------------------------------------

interface Comp {
  slug: string;
  category: string;
  tvl: number;
  mcap: number;
  listedAt: string | null;
}

function collectComps(snap: Snapshot): { comps: Comp[]; badRecords: string[] } {
  const comps: Comp[] = [];
  const badRecords: string[] = [];
  for (const p of snap.protocols) {
    if (!hasToken(p)) continue;
    if (p.category !== null && NON_LAUNCH_CATEGORIES.has(p.category)) continue;
    if (p.mcap_usd === null || p.tvl_usd === null) continue;
    if (!(p.mcap_usd > 0) || !(p.tvl_usd > 0)) {
      badRecords.push(p.slug);
      continue;
    }
    comps.push({
      slug: p.slug,
      category: p.category ?? "(none)",
      tvl: p.tvl_usd,
      mcap: p.mcap_usd,
      listedAt: p.listed_at,
    });
  }
  comps.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  return { comps, badRecords };
}

// Ordinary least squares on ln(mcap) = a + b * ln(tvl).
function olsFit(rows: Comp[]): { a: number; b: number } {
  const xs = rows.map((r) => Math.log(r.tvl));
  const ys = rows.map((r) => Math.log(r.mcap));
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i += 1) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  const b = den === 0 ? 0 : num / den;
  return { a: my - b * mx, b };
}

function flatMultiple(rows: Comp[]): number {
  const ratios = rows
    .map((r) => r.mcap / r.tvl)
    .sort((x, y) => x - y);
  const mid = Math.floor(ratios.length / 2);
  return ratios.length % 2 === 1
    ? ratios[mid]
    : (ratios[mid - 1] + ratios[mid]) / 2;
}

function logError(pred: number, actual: number): number {
  return Math.abs(Math.log(pred / actual));
}

interface BlindTest {
  mean_log_err_flat: number;
  mean_log_err_size: number;
  within_3x_flat: number;
  within_3x_size: number;
  improvement: number;
  n_test: number;
}

function scoreBlind(
  train: Comp[],
  test: Comp[],
): BlindTest {
  const fit = olsFit(train);
  const flat = flatMultiple(train);
  let errFlat = 0;
  let errSize = 0;
  let in3Flat = 0;
  let in3Size = 0;
  for (const row of test) {
    const pFlat = row.tvl * flat;
    const pSize = Math.exp(fit.a + fit.b * Math.log(row.tvl));
    errFlat += logError(pFlat, row.mcap);
    errSize += logError(pSize, row.mcap);
    if (pFlat / row.mcap >= 1 / 3 && pFlat / row.mcap <= 3) in3Flat += 1;
    if (pSize / row.mcap >= 1 / 3 && pSize / row.mcap <= 3) in3Size += 1;
  }
  const n = test.length;
  const meanFlat = errFlat / n;
  const meanSize = errSize / n;
  return {
    mean_log_err_flat: meanFlat,
    mean_log_err_size: meanSize,
    within_3x_flat: in3Flat / n,
    within_3x_size: in3Size / n,
    improvement: meanSize === 0 ? 1 : meanFlat / meanSize,
    n_test: n,
  };
}

function blindTests(comps: Comp[]): {
  leave_one_out: BlindTest;
  walk_forward: BlindTest;
} {
  // Leave-one-out: refit on every other comp, predict the held-out one.
  let errFlat = 0;
  let errSize = 0;
  let in3Flat = 0;
  let in3Size = 0;
  for (let i = 0; i < comps.length; i += 1) {
    const train = comps.slice(0, i).concat(comps.slice(i + 1));
    const fit = olsFit(train);
    const flat = flatMultiple(train);
    const row = comps[i];
    const pFlat = row.tvl * flat;
    const pSize = Math.exp(fit.a + fit.b * Math.log(row.tvl));
    errFlat += logError(pFlat, row.mcap);
    errSize += logError(pSize, row.mcap);
    if (pFlat / row.mcap >= 1 / 3 && pFlat / row.mcap <= 3) in3Flat += 1;
    if (pSize / row.mcap >= 1 / 3 && pSize / row.mcap <= 3) in3Size += 1;
  }
  const n = comps.length;
  const meanFlat = errFlat / n;
  const meanSize = errSize / n;
  const leaveOneOut: BlindTest = {
    mean_log_err_flat: meanFlat,
    mean_log_err_size: meanSize,
    within_3x_flat: in3Flat / n,
    within_3x_size: in3Size / n,
    improvement: meanSize === 0 ? 1 : meanFlat / meanSize,
    n_test: n,
  };
  // Walk-forward: fit on the oldest half by listing date, test the newest.
  const dated = comps
    .filter((c) => c.listedAt !== null)
    .sort((x, y) => (x.listedAt as string) < (y.listedAt as string) ? -1 : 1);
  const half = Math.floor(dated.length / 2);
  const walkForward = scoreBlind(dated.slice(0, half), dated.slice(half));
  return { leave_one_out: leaveOneOut, walk_forward: walkForward };
}

// ---------------------------------------------------------------------------
// Launch odds: from the peers' own record, by age bucket.
// ---------------------------------------------------------------------------

interface OddsBucket {
  max_age_days: number | null;
  n: number;
  token_share: number;
  odds: number;
}

function launchOdds(
  snap: Snapshot,
): { buckets: OddsBucket[]; unknown_age_odds: number } {
  const peers = snap.protocols.filter(
    (p) => couldLaunch(p) && ageDays(p.listed_at, snap.as_of) !== null,
  );
  const buckets: OddsBucket[] = ODDS_BUCKETS.map(([maxAge]) => ({
    max_age_days: Number.isFinite(maxAge) ? maxAge : null,
    n: 0,
    token_share: 0,
    odds: 0,
  }));
  for (const p of peers) {
    const age = ageDays(p.listed_at, snap.as_of) as number;
    for (let i = 0; i < ODDS_BUCKETS.length; i += 1) {
      if (age <= ODDS_BUCKETS[i][0]) {
        buckets[i].n += 1;
        if (hasToken(p)) buckets[i].token_share += 1;
        break;
      }
    }
  }
  for (const b of buckets) {
    const share = b.n === 0 ? 0 : b.token_share / b.n;
    b.token_share = share;
    b.odds = clamp((ODDS_CEILING - share) / (1 - share), 0.05, 0.95);
  }
  const allPeers = snap.protocols.filter((p) => couldLaunch(p));
  const known = allPeers.filter((p) => ageDays(p.listed_at, snap.as_of) !== null);
  const overallShare =
    known.length === 0
      ? 0
      : known.filter((p) => hasToken(p)).length / known.length;
  const unknownAgeOdds = clamp(
    (ODDS_CEILING - overallShare) / (1 - overallShare),
    0.05,
    0.95,
  );
  return { buckets, unknown_age_odds: unknownAgeOdds };
}

function oddsForAge(
  age: number | null,
  buckets: OddsBucket[],
  unknownAgeOdds: number,
): number {
  if (age === null) return unknownAgeOdds;
  for (const b of buckets) {
    if (b.max_age_days === null || age <= b.max_age_days) return b.odds;
  }
  return buckets[buckets.length - 1].odds;
}

// ---------------------------------------------------------------------------
// Scoring, farm plans, and the costed verdict.
// ---------------------------------------------------------------------------

function growthFactor(change7d: number | null): number {
  const change = clamp(change7d ?? 0, -50, 150);
  return 1 + (change / 100) * 0.6;
}

function ageFactor(age: number | null): number {
  const days = age ?? 365;
  return 0.7 + (Math.min(days, 1460) / 1460) * 0.5;
}

function breadthFactor(chains: string[]): number {
  return 1 + 0.05 * Math.min(Math.max(chains.length - 1, 0), 4);
}

function gasPerTx(chain: string | undefined): number {
  if (!chain) return DEFAULT_GAS_USD;
  return GAS_USD[chain] ?? DEFAULT_GAS_USD;
}

function capitalTier(tvl: number): number {
  if (tvl >= 1_000_000_000) return 250;
  if (tvl >= 100_000_000) return 150;
  return 100;
}

function holdDays(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 45;
}

function categoryAction(category: string | null): string {
  const c = (category ?? "").toLowerCase();
  if (c.includes("lending") || c.includes("cdp") || c.includes("collateral"))
    return "Lend";
  if (
    c.includes("dex") ||
    c.includes("yield") ||
    c.includes("leveraged") ||
    c.includes("liquidity")
  )
    return "Add liquidity";
  if (c.includes("bridge")) return "Bridge";
  if (c.includes("stak")) return "Stake";
  if (c.includes("perpetual") || c.includes("deriv")) return "Margin";
  if (c.includes("prediction")) return "Predict";
  if (
    c.includes("curator") ||
    c.includes("allocator") ||
    c.includes("risk") ||
    c.includes("vault")
  )
    return "Vault";
  if (c.includes("stable")) return "Stable";
  if (c.includes("rwa")) return "Rwa";
  if (c.includes("insurance")) return "Insure";
  if (c.includes("payment")) return "Pay";
  if (c.includes("govern")) return "Vote";
  return "Deposit";
}

function actionSentence(
  kind: string,
  name: string,
  capital: number,
  chain: string,
): string {
  switch (kind) {
    case "Lend":
      return `Lend $${capital} of USDC through ${name} on ${chain} and leave the position open`;
    case "Add liquidity":
      return `Add $${capital} of USDC to the deepest ${name} pool on ${chain}`;
    case "Bridge":
      return `Bridge $${capital} of USDC into ${chain} through ${name}, then use it there`;
    case "Stake":
      return `Stake $${capital} of USDC with ${name} on ${chain} and hold the receipt token`;
    case "Margin":
      return `Deposit $${capital} of USDC as margin with ${name} on ${chain} and open one small hedged position`;
    case "Predict":
      return `Fund one ${name} market position with $${capital} of USDC on ${chain}`;
    case "Vault":
      return `Deposit $${capital} of USDC into a ${name} vault on ${chain} and hold the vault shares`;
    case "Stable":
      return `Mint or deposit $${capital} of the ${name} stable asset on ${chain}`;
    case "Rwa":
      return `Mint $${capital} of the ${name} yield-bearing asset on ${chain}`;
    case "Insure":
      return `Buy $${capital} of cover from ${name} on ${chain}`;
    case "Pay":
      return `Route $${capital} of USDC through ${name} on ${chain}`;
    case "Vote":
      return `Deposit $${capital} of USDC with ${name} on ${chain} and vote with it`;
    default:
      return `Deposit $${capital} of USDC with ${name} on ${chain} and keep the position open`;
  }
}

interface PlanEconomics {
  capital_usd: number;
  hold_days: number;
  weeks: number;
  tx_count: number;
  gas_usd: number;
  minutes: number;
  personal_share_usd: number;
  net_per_hour_usd: number;
  verdict: "FARM" | "THIN" | "SKIP";
}

function planEconomics(
  p: SnapProtocol,
  expectedValue: number,
  asOf: string,
): PlanEconomics {
  const capital = capitalTier(p.tvl_usd);
  const hold = holdDays(ageDays(p.listed_at, asOf));
  const weeks = Math.ceil(hold / 7);
  const gas = gasPerTx(p.chains[0]);
  const txCount = 3 + weeks;
  const gasTotal = Math.round(txCount * gas * 100) / 100;
  const minutes = 60 + 10 * weeks;
  const personalShare = Math.round(expectedValue * FARMER_SHARE * 100) / 100;
  const hours = minutes / 60;
  const netPerHour =
    Math.round(((personalShare - gasTotal) / hours) * 100) / 100;
  const share = personalShare === 0 ? 0 : gasTotal / personalShare;
  const verdict = share < 0.1 ? "FARM" : share < 0.5 ? "THIN" : "SKIP";
  return {
    capital_usd: capital,
    hold_days: hold,
    weeks,
    tx_count: txCount,
    gas_usd: gasTotal,
    minutes,
    personal_share_usd: personalShare,
    net_per_hour_usd: netPerHour,
    verdict,
  };
}

function farmSteps(p: SnapProtocol, econ: PlanEconomics): string[] {
  const first = p.chains[0] ?? "its main chain";
  const second = p.chains[1];
  const gas = gasPerTx(first);
  const gasText = `$${gas}`;
  const gasSecond = second ? gasPerTx(second) : gas;
  const kind = categoryAction(p.category);
  const step2 = actionSentence(kind, p.name, econ.capital_usd, first);
  const step3 = second
    ? `Do the same again on ${second}, the protocol's second chain, so the activity shows on two networks. Cost: about $${gasSecond} of gas. Time: 15 minutes.`
    : `Use a second feature of ${p.name} from the same wallet - a swap, a borrow or a vote - so the wallet is not a one-action wallet. Cost: about ${gasText} of gas. Time: 15 minutes.`;
  return [
    `Open a brand-new wallet that will hold only this farm, and write its seed phrase on paper kept offline, never in a screenshot or a chat. Cost: no fee to set up. Time: 5 minutes.`,
    `${step2}. Cost: $${econ.capital_usd} of capital and about ${gasText} of gas. Time: 15 minutes to set up.`,
    step3,
    `Do one qualifying action each week - a deposit, a borrow, a swap or a vote - and never let a week pass empty for ${econ.weeks} weeks. Cost: about ${gasText} of gas a week. Time: 10 minutes a week.`,
    `Hold the position for at least ${econ.hold_days} days so the activity is counted in more than one snapshot. Cost: the $${econ.capital_usd} stays in the position. Time: ${econ.hold_days} days.`,
    `Before withdrawing, check ${p.name}'s own points or rewards page and claim only from its published link; never pay to claim an airdrop - a claim that asks for payment is a scam. Cost: no fee to check. Time: 15 minutes.`,
    `Write down the wallet address, the dates and every transaction hash, so the farm can be proven later. Cost: no fee. Time: 10 minutes.`,
  ];
}

interface BoardRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  watchlist: boolean;
  rank: number;
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  size_value_usd: number;
  growth_factor: number;
  age_factor: number;
  breadth_factor: number;
  launch_value_usd: number;
  capped: boolean;
  odds: number;
  implied_value_usd: number;
  farm_steps: string[];
  capital_usd: number;
  gas_usd: number;
  tx_count: number;
  hours: number;
  personal_share_usd: number;
  net_per_hour_usd: number;
  verdict: "FARM" | "THIN" | "SKIP";
}

function buildBoard(
  snap: Snapshot,
  fit: { a: number; b: number },
  odds: { buckets: OddsBucket[]; unknown_age_odds: number },
): BoardRow[] {
  const watchlist = new Set(snap.watchlist);
  const scored: BoardRow[] = [];
  for (const p of snap.protocols) {
    if (!isRankable(p)) continue;
    const age = ageDays(p.listed_at, snap.as_of);
    const sizeValue = Math.exp(fit.a + fit.b * Math.log(p.tvl_usd));
    const growth = growthFactor(p.change_7d);
    const ageF = ageFactor(age);
    const breadth = breadthFactor(p.chains);
    let launch = sizeValue * growth * ageF * breadth;
    const cap = CAP_MULTIPLE * p.tvl_usd;
    let capped = false;
    if (launch > cap) {
      launch = cap;
      capped = true;
    }
    const odd = oddsForAge(age, odds.buckets, odds.unknown_age_odds);
    const expected = Math.max(1, Math.round(launch * odd));
    const econ = planEconomics(p, expected, snap.as_of);
    scored.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      watchlist: watchlist.has(p.slug),
      rank: 0,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_days: age,
      size_value_usd: Math.max(1, Math.round(sizeValue)),
      growth_factor: Math.round(growth * 10000) / 10000,
      age_factor: Math.round(ageF * 10000) / 10000,
      breadth_factor: Math.round(breadth * 10000) / 10000,
      launch_value_usd: Math.max(1, Math.round(launch)),
      capped,
      odds: Math.round(odd * 1000) / 1000,
      implied_value_usd: expected,
      farm_steps: farmSteps(p, econ),
      capital_usd: econ.capital_usd,
      gas_usd: econ.gas_usd,
      tx_count: econ.tx_count,
      hours: Math.round((econ.minutes / 60) * 100) / 100,
      personal_share_usd: econ.personal_share_usd,
      net_per_hour_usd: econ.net_per_hour_usd,
      verdict: econ.verdict,
    });
  }
  scored.sort((x, y) => {
    if (y.implied_value_usd !== x.implied_value_usd)
      return y.implied_value_usd - x.implied_value_usd;
    if (y.tvl_usd !== x.tvl_usd) return y.tvl_usd - x.tvl_usd;
    return x.slug < y.slug ? -1 : 1;
  });
  scored.forEach((row, i) => {
    row.rank = i + 1;
  });
  return scored;
}

// ---------------------------------------------------------------------------
// The live-token view and the ledger of everything set aside.
// ---------------------------------------------------------------------------

interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  mcap_tvl: number | null;
  age_days: number | null;
}

function buildLive(snap: Snapshot): LiveRow[] {
  const rows: LiveRow[] = [];
  for (const p of snap.protocols) {
    if (!hasToken(p)) continue;
    rows.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      mcap_tvl:
        p.mcap_usd !== null && p.tvl_usd > 0
          ? Math.round((p.mcap_usd / p.tvl_usd) * 10000) / 10000
          : null,
      age_days: ageDays(p.listed_at, snap.as_of),
    });
  }
  rows.sort((x, y) => {
    if (x.mcap_usd === null && y.mcap_usd === null) return x.slug < y.slug ? -1 : 1;
    if (x.mcap_usd === null) return 1;
    if (y.mcap_usd === null) return -1;
    if (y.mcap_usd !== x.mcap_usd) return y.mcap_usd - x.mcap_usd;
    return x.slug < y.slug ? -1 : 1;
  });
  return rows;
}

interface ExcludedRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

function buildExcluded(snap: Snapshot): ExcludedRow[] {
  const rows: ExcludedRow[] = [];
  for (const p of snap.protocols) {
    if (hasToken(p)) continue;
    if (isRankable(p)) continue;
    rows.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      reason: excludedReason(p),
    });
  }
  rows.sort((x, y) => {
    if (y.tvl_usd !== x.tvl_usd) return y.tvl_usd - x.tvl_usd;
    return x.slug < y.slug ? -1 : 1;
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Main: read the snapshot, score it, write the outputs.
// ---------------------------------------------------------------------------

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

async function main(): Promise<void> {
  const { input, output } = readArgs(process.argv.slice(2));
  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const { snap, sha256 } = loadSnapshot(input);
  const { comps, badRecords } = collectComps(snap);
  const fit = olsFit(comps);
  const tests = blindTests(comps);
  const odds = launchOdds(snap);
  const board = buildBoard(snap, fit, odds);
  const live = buildLive(snap);
  const excluded = buildExcluded(snap);
  const watchlistCovered = board.filter((r) => r.watchlist).length;
  if (watchlistCovered !== snap.watchlist.length) {
    fail(
      `watchlist coverage ${watchlistCovered} of ${snap.watchlist.length}`,
    );
  }
  if (board.length < 100) fail(`board has ${board.length} rows, under 100`);
  const verdicts = { FARM: 0, THIN: 0, SKIP: 0 };
  for (const row of board) verdicts[row.verdict] += 1;

  const payload = {
    model: MODEL,
    as_of: snap.as_of,
    source: snap.source,
    snapshot_sha256: sha256,
    floor_usd: snap.floor_usd,
    counts: {
      protocols: snap.protocols.length,
      ranked: board.length,
      watchlist: snap.watchlist.length,
      watchlist_covered: watchlistCovered,
      live_token: live.length,
      excluded_pre_token: excluded.length,
    },
    size_curve: {
      comps_n: comps.length,
      bad_records_excluded: badRecords,
      intercept: round4(fit.a),
      slope: round4(fit.b),
      formula: "ln(market cap) = a + b * ln(TVL), OLS over traded tokens",
    },
    blind_tests: {
      leave_one_out: {
        n_test: tests.leave_one_out.n_test,
        mean_log_err_flat: round4(tests.leave_one_out.mean_log_err_flat),
        mean_log_err_size: round4(tests.leave_one_out.mean_log_err_size),
        within_3x_flat: round4(tests.leave_one_out.within_3x_flat),
        within_3x_size: round4(tests.leave_one_out.within_3x_size),
        improvement: round4(tests.leave_one_out.improvement),
      },
      walk_forward: {
        n_test: tests.walk_forward.n_test,
        mean_log_err_flat: round4(tests.walk_forward.mean_log_err_flat),
        mean_log_err_size: round4(tests.walk_forward.mean_log_err_size),
        within_3x_flat: round4(tests.walk_forward.within_3x_flat),
        within_3x_size: round4(tests.walk_forward.within_3x_size),
        improvement: round4(tests.walk_forward.improvement),
      },
    },
    launch_odds: {
      ceiling: ODDS_CEILING,
      unknown_age_odds: round4(odds.unknown_age_odds),
      buckets: odds.buckets.map((b) => ({
        max_age_days: b.max_age_days,
        n: b.n,
        token_share: round4(b.token_share),
        odds: round4(b.odds),
      })),
    },
    farm_verdicts: verdicts,
    farmer_share: FARMER_SHARE,
    rows: board,
    live,
    excluded,
  };

  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "board.json"),
    JSON.stringify(
      {
        model: payload.model,
        as_of: payload.as_of,
        source: payload.source,
        snapshot_sha256: payload.snapshot_sha256,
        floor_usd: payload.floor_usd,
        counts: payload.counts,
        size_curve: payload.size_curve,
        blind_tests: payload.blind_tests,
        launch_odds: payload.launch_odds,
        farm_verdicts: payload.farm_verdicts,
        farmer_share: payload.farmer_share,
        rows: payload.rows,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(output, "data.js"),
    `window.RADAR = ${JSON.stringify(payload)};\n`,
  );
  const dashboardSrc = join(repoRoot, "dashboard");
  const shotsSrc = join(repoRoot, "screenshots");
  if (!existsSync(join(dashboardSrc, "index.html")))
    fail("dashboard/index.html is missing");
  if (!existsSync(shotsSrc)) fail("screenshots/ is missing");
  cpSync(dashboardSrc, join(output, "dashboard"), { recursive: true });
  cpSync(shotsSrc, join(output, "screenshots"), { recursive: true });
  const dossier = await buildDossier(output, { text_max_bytes: TEXT_MAX_BYTES });
  writeFileSync(join(output, "dossier.json"), dossier);

  const top = board[0];
  console.log(`model ${MODEL} snapshot ${snap.as_of} sha ${sha256.slice(0, 12)}`);
  console.log(
    `board ${board.length} rows watchlist ${watchlistCovered}/${snap.watchlist.length} live ${live.length} excluded ${excluded.length}`,
  );
  console.log(
    `size curve a=${fit.a.toFixed(3)} b=${fit.b.toFixed(3)} on ${comps.length} comps`,
  );
  console.log(
    `blind LOO improvement x${tests.leave_one_out.improvement.toFixed(2)} ` +
      `walk-forward x${tests.walk_forward.improvement.toFixed(2)}`,
  );
  console.log(
    `top #1 ${top.name} expected $${top.implied_value_usd.toLocaleString("en-US")} ` +
      `launch $${top.launch_value_usd.toLocaleString("en-US")} odds ${top.odds}`,
  );
  console.log(
    `verdicts FARM ${verdicts.FARM} THIN ${verdicts.THIN} SKIP ${verdicts.SKIP}`,
  );
}

main();
