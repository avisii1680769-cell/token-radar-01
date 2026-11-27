// Snapshot-relative valuation; neither a launch forecast nor a price target.
// Every category price and reference scale is recalculated from the input.
// Coefficients are conservative assumptions, not evidence of future growth.

export type SnapshotProtocol = {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
};
export type Snapshot = {
  as_of: string; source: string; floor_usd: number;
  protocols: SnapshotProtocol[]; watchlist: string[];
};
export const MODEL = Object.freeze({
  category_prior: 8,
  winsor_tail: 0.10,
  momentum_weight: 0.35,
  momentum_width: 0.50,
  momentum_age_days: 90,
  shock_weight: 0.20,
  shock_threshold: 0.35,
  growth_min_pct: -80,
  growth_max_pct: 200,
  maturity_min: 0.55,
  maturity_gain: 0.45,
  diversity_weight: 0.10,
  diversity_min: 0.85,
  diversity_max: 1.20,
  scale_exponent: -0.12,
  scale_min: 0.65,
  scale_max: 1.45,
  missing_age_discount: 0.90,
  missing_growth_discount: 0.95,
  dispersion_scale: 1.4826,
  interval_log_cap: 3,
});
export type ModelConstants = typeof MODEL;
export const MODEL_VERSION = 'radar-v1-snapshot-peers';
export const BOARD_ROWS = 240;
const VALUE_LIMIT = 100_000_000_000_000;
const DAY = 86_400_000;
const lexical = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const bound = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));
const money = (x: number): number => bound(Math.round(x), 1, VALUE_LIMIT);
const uniqueChains = (p: SnapshotProtocol): string[] => [...new Set(p.chains)].sort(lexical);
const categoryKey = (p: SnapshotProtocol): string => p.category ?? 'Unclassified';

export class SnapshotError extends Error {
  constructor(reason: string) { super(reason); this.name = 'SnapshotError'; }
}
function dayStamp(text: unknown): number | null {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const stamp = Date.parse(text + 'T00:00:00.000Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === text ? stamp : null;
}
export function ageDays(asOf: string, listedAt: string | null): number | null {
  const end = dayStamp(asOf), start = dayStamp(listedAt);
  return end === null || start === null ? null : Math.max(0, Math.floor((end - start) / DAY));
}
function quantile(numbers: number[], fraction: number): number {
  if (!numbers.length) throw new SnapshotError('no observations for calibration');
  const sorted = [...numbers].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const left = Math.floor(position), right = Math.ceil(position);
  return sorted[left]! + (sorted[right]! - sorted[left]!) * (position - left);
}
const median = (numbers: number[]): number => quantile(numbers, 0.5);
const mad = (numbers: number[]): number => {
  const center = median(numbers);
  return median(numbers.map(x => Math.abs(x - center)));
};
export function isPreToken(protocol: SnapshotProtocol): boolean {
  return protocol.mcap_usd === null && protocol.gecko_id === null && protocol.symbol === null;
}
export function isRankable(protocol: SnapshotProtocol): boolean {
  return isPreToken(protocol) && protocol.category !== 'CEX';
}
type References = { tvl: number; age: number; diversity: number };
type Factors = {
  age: number | null; effective_age: number; growth_pct: number;
  growth_multiplier: number; maturity_multiplier: number; diversity_multiplier: number;
  scale_multiplier: number; observation_multiplier: number; product: number;
};
type CategoryFit = { count: number; weight: number; multiple: number; dispersion: number };
export type Calibration = {
  references: References; peer_count: number; global_multiple: number;
  residual_low: number; residual_high: number; global_dispersion: number;
  categories: Record<string, CategoryFit>;
};

function factors(p: SnapshotProtocol, asOf: string, reference: References, m: ModelConstants): Factors {
  const age = ageDays(asOf, p.listed_at);
  const effectiveAge = age ?? reference.age;
  // The input is PERCENT, not a fraction; a single week cannot prove persistence.
  const growth = bound(p.change_7d ?? 0, m.growth_min_pct, m.growth_max_pct);
  const logGrowth = Math.log1p(growth / 100);
  const reliability = effectiveAge / (effectiveAge + m.momentum_age_days);
  const momentum = Math.exp(m.momentum_weight * reliability * Math.tanh(logGrowth / m.momentum_width)
    - m.shock_weight * Math.max(0, Math.abs(logGrowth) - m.shock_threshold));
  const maturity = m.maturity_min + m.maturity_gain * (1 - Math.exp(-effectiveAge / reference.age));
  const diversity = bound(1 + m.diversity_weight * (Math.log1p(uniqueChains(p).length) - reference.diversity), m.diversity_min, m.diversity_max);
  const scale = bound(Math.pow(p.tvl_usd / reference.tvl, m.scale_exponent), m.scale_min, m.scale_max);
  const observation = (age === null ? m.missing_age_discount : 1) * (p.change_7d === null ? m.missing_growth_discount : 1);
  return {
    age, effective_age: effectiveAge, growth_pct: growth,
    growth_multiplier: momentum, maturity_multiplier: maturity,
    diversity_multiplier: diversity, scale_multiplier: scale,
    observation_multiplier: observation, product: momentum * maturity * diversity * scale * observation,
  };
}

export function calibrate(snapshot: Snapshot, m: ModelConstants = MODEL): Calibration {
  const universe = snapshot.protocols.filter(p => p.category !== 'CEX' && p.tvl_usd > 0);
  const ages = universe.map(p => ageDays(snapshot.as_of, p.listed_at)).filter((a): a is number => a !== null && a > 0);
  const reference = {
    tvl: median(universe.map(p => p.tvl_usd)),
    age: ages.length ? Math.max(1, median(ages)) : 365,
    diversity: median(universe.map(p => Math.log1p(uniqueChains(p).length))),
  };
  const peers = universe.filter(p => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0);
  if (!peers.length) throw new SnapshotError('no positive market-cap peers for snapshot calibration');
  // Residualizing removes double counting of the factors already reflected in peer prices.
  const observations = peers.map(p => ({
    category: categoryKey(p),
    residual: Math.log(p.mcap_usd! / (p.tvl_usd * factors(p, snapshot.as_of, reference, m).product)),
  }));
  const lo = quantile(observations.map(o => o.residual), m.winsor_tail);
  const hi = quantile(observations.map(o => o.residual), 1 - m.winsor_tail);
  const trimmed = observations.map(o => ({ ...o, residual: bound(o.residual, lo, hi) }));
  const pooled = trimmed.map(o => o.residual);
  const globalLog = median(pooled), globalDispersion = mad(pooled);
  const categories: Record<string, CategoryFit> = Object.create(null);
  for (const key of [...new Set(universe.map(categoryKey))].sort(lexical)) {
    const local = trimmed.filter(o => o.category === key).map(o => o.residual);
    const weight = local.length / (local.length + m.category_prior);
    categories[key] = {
      count: local.length, weight,
      multiple: Math.exp(weight * (local.length ? median(local) : globalLog) + (1 - weight) * globalLog),
      dispersion: weight * (local.length ? mad(local) : globalDispersion) + (1 - weight) * globalDispersion,
    };
  }
  return {
    references: reference, peer_count: peers.length, global_multiple: Math.exp(globalLog),
    residual_low: lo, residual_high: hi, global_dispersion: globalDispersion, categories,
  };
}

export function impliedValue(p: SnapshotProtocol, asOf: string, fit: Calibration, m: ModelConstants = MODEL) {
  const f = factors(p, asOf, fit.references, m);
  const category = fit.categories[categoryKey(p)] ?? {
    count: 0, weight: 0, multiple: fit.global_multiple, dispersion: fit.global_dispersion,
  };
  const raw = p.tvl_usd * category.multiple * f.product;
  // This scenario range describes peer dispersion; it is NOT a confidence interval.
  const spread = Math.min(m.interval_log_cap, m.dispersion_scale * category.dispersion
    + (1 - category.weight) * 0.25 + (f.age === null ? 0.20 : 0) + (p.change_7d === null ? 0.10 : 0));
  return {
    implied: money(raw), model: {
      version: MODEL_VERSION,
      category_multiple: category.multiple, global_multiple: fit.global_multiple,
      category_peers: category.count, category_weight: category.weight, calibration_peers: fit.peer_count,
      reference_tvl_usd: fit.references.tvl, reference_age_days: fit.references.age,
      reference_log_chains: fit.references.diversity,
      age_days: f.age, effective_age_days: f.effective_age, growth_pct: f.growth_pct,
      growth_multiplier: f.growth_multiplier, maturity_multiplier: f.maturity_multiplier,
      diversity_multiplier: f.diversity_multiplier, scale_multiplier: f.scale_multiplier,
      observation_multiplier: f.observation_multiplier,
      low_value_usd: money(raw * Math.exp(-spread)), high_value_usd: money(raw * Math.exp(spread)),
      peer_log_dispersion: category.dispersion, scenario_log_spread: spread,
      capped: raw > VALUE_LIMIT,
    },
  };
}

export type FarmStep = { text: string; cost: string; time: string };
export function stepText(step: FarmStep): string {
  const result = `${step.text.trim()} Cost: ${step.cost}. Time: ${step.time}.`;
  if (result.length < 20 || result.length > 600) throw new SnapshotError('farm step outside 20..600 characters');
  return result;
}
type Workflow = { check: string; enter: string; review: string; exit: string; exposure: string };

// Category workflows are conditional: the snapshot does not establish actual app features.
function workflow(category: string, capital: number, trial: number, small: number): Workflow {
  const c = category.toLowerCase();
  if (/uncollateralized/.test(c)) return {
    check: 'Read borrower underwriting, default waterfall, lender eligibility and withdrawal notice; unsecured credit is not a collateralized money market',
    enter: `If eligible, test a $${trial} lender subscription; allocate up to $${capital} only after verifying the credit pool and redemption process`,
    review: 'Review borrower concentration, overdue loans and pool cash; never borrow merely to manufacture activity',
    exit: 'Submit lender redemption before its notice deadline; record pending credit recovery separately from liquid balances',
    exposure: 'unsecured credit, default and withdrawal queues',
  };
  if (/cdp|collateral markets|collateral management/.test(c)) return {
    check: 'Check supported collateral, oracle, minimum debt, stability fee and liquidation ratio; skip minting when the minimum exceeds this budget',
    enter: `If affordable, post up to $${capital} of accepted collateral and mint at most 20% of its value as debt; otherwise only test a $${trial} collateral deposit if supported`,
    review: 'Read debt balance, accrued fees and liquidation price; add no leverage and keep repayment assets available',
    exit: 'Repay every minted unit plus accrued fees before releasing collateral; test the close operation and revoke unused approvals',
    exposure: 'collateral drawdown, depeg, oracle failure and liquidation',
  };
  if (/lend/.test(c)) return {
    check: 'Check supplied asset, collateral defaults, utilization, available withdrawal cash and market minimum; prefer supply-only activity',
    enter: `Supply $${trial} of an asset actually supported by this market and test a small withdrawal; only then increase supply to $${capital} with borrowing disabled`,
    review: 'Record supply shares, utilization and redeemable balance; avoid recursive borrowing and stop adding when withdrawal liquidity falls',
    exit: 'Redeem supply shares into the original asset, check receipt and remaining balance, then revoke unused spending allowances',
    exposure: 'bad debt, asset depeg and withdrawal liquidity',
  };
  if (/rwa|otc|cedefi|card/.test(c)) return {
    check: 'Verify jurisdiction, KYC, investor restrictions, minimum order, issuer custody and redemption windows; stop if not eligible',
    enter: /card/.test(c)
      ? `If eligible and the card is active, load only $${trial} and make one needed merchant purchase; keep the balance below $${capital}, with no circular spending`
      : `If eligible and the minimum fits, test a $${trial} subscription or quoted purchase; keep issuer exposure below $${capital} and save the settlement receipt`,
    review: 'Track settlement status, redemption cutoffs and issuer disclosures; a token balance does not establish a legally redeemable claim',
    exit: 'Request redemption or withdraw the unused balance through the verified issuer flow; allow the stated business-day settlement window',
    exposure: 'custody, issuer credit, legal eligibility and settlement delay',
  };
  if (/prediction/.test(c)) return {
    check: 'Read resolution source, outcome wording, trading cutoff and dispute process; skip ambiguous or ineligible markets',
    enter: `If a suitable market exists, fund no more than $${capital} but buy at most $${small} of one outcome using a limit price; the stake can be lost completely`,
    review: 'Track resolution date, spread and exit liquidity; do not wash trade, buy both sides for points, or increase the stake after a loss',
    exit: 'Sell at an acceptable limit price or redeem after final resolution; withdraw unused funds and record the realized loss or gain',
    exposure: `up to the full $${small} stake, spread and resolution risk`,
  };
  if (/options vault|basis trading|yield|allocator|curator|farm|liquidity manager|indexes/.test(c)) return {
    check: 'Inspect vault mandate, underlying assets, manager permissions, performance fee and withdrawal queue; reject opaque leverage or an unaffordable minimum',
    enter: `If a suitable vault is open, test $${trial}, note share price and preview redemption; scale to at most $${capital} only after a successful withdrawal test`,
    review: 'Compare redeemable assets per share, fees and queue depth; read actual strategy exposure rather than treating advertised APY as guaranteed',
    exit: 'Request redemption before the epoch cutoff if applicable; collect underlying assets after the published queue and close residual approvals',
    exposure: 'strategy loss, manager risk, share-price changes and queued exits',
  };
  if (/interest rate|derivative|perpetual|options/.test(c)) return {
    check: 'Inspect settlement asset, expiry, minimum order, funding or premium, liquidation rules and close fees; skip unless they fit a small loss budget',
    enter: `If supported, test $${trial} of isolated margin; one useful trade may use at most $${small} maximum loss and 1x notional; otherwise remain in observation mode`,
    review: 'Monitor mark price, funding, premium decay and margin; avoid repeated turnover and do not assume a stop order guarantees an exit price',
    exit: 'Close before expiry or funding exceeds the planned loss budget, settle outstanding charges, and withdraw unused margin',
    exposure: `liquidation, funding and gaps; intended loss budget $${small} is not a guaranteed cap`,
  };
  if (/dex/.test(c)) return {
    check: 'Check supported pools, asset contracts, fee tier, price impact and concentrated liquidity rules; do not assume a stable pair exists',
    enter: `Quote one useful $${small} swap, reject slippage above 0.5%, and test settlement; optionally supply up to $${capital} total to a documented pool after understanding both assets`,
    review: 'Record token amounts, fees and range status if applicable; compare with holding the assets and stop adding on depeg or widening spreads',
    exit: 'Remove liquidity if supplied, collect available fees and swap back only at an acceptable quote; account for impermanent loss and revoke allowances',
    exposure: 'slippage, impermanent loss, depeg and pool contract risk',
  };
  if (/bridge/.test(c)) return {
    check: 'Confirm supported source/destination pairs, destination asset, finality, challenge period and recovery instructions before moving funds',
    enter: `If two endpoints can be confirmed, bridge only $${trial} first and reconcile the amount received; never send the full $${capital} budget before settlement`,
    review: 'Track source confirmation and destination delivery by transaction hash; a delayed message is no reason to resend or sign a recovery link',
    exit: 'Use the published return route only if needed after finality; keep both-chain gas reserves and record fees, delays and residual balances',
    exposure: 'bridge custody, message verification, finality and destination asset risk',
  };
  if (/stak|anchor btc|decentralized btc/.test(c)) return {
    check: 'Read accepted staking/collateral assets, receipt conversion rate, slashing conditions, operator choice and redemption delay',
    enter: `If a documented route accepts this budget, stake or lock only $${trial} first; increase to $${capital} only after confirming receipt ownership and the exit preview`,
    review: 'Track underlying units per receipt, operator exposure and withdrawal queue; do not recursively restake receipts for activity',
    exit: 'Request unstaking or redemption through the official queue; wait the stated cooldown and reconcile underlying received instead of assuming instant liquidity',
    exposure: 'slashing, receipt depeg, operator failure and unbonding delay',
  };
  if (/stable/.test(c)) return {
    check: 'Read backing, reserve reports, mint/redeem eligibility, depeg exposure and fees; a wrapper is not evidence of a future protocol token',
    enter: `If a retail route fits the budget, test minting or wrapping $${trial}; keep backing-asset exposure below $${capital} and verify received units`,
    review: 'Compare redeemable underlying with market value and monitor backing changes; do not lever the stable asset for extra turnover',
    exit: 'Redeem or unwrap through the verified route, inspect fees and settlement delay, then reconcile original assets and remaining approval',
    exposure: 'depeg, backing impairment, issuer and redemption restrictions',
  };
  if (/insurance/.test(c)) return {
    check: 'Identify a real position needing cover; read covered events, exclusions, deductible, evidence and coverage dates before paying a premium',
    enter: `Only if cover is useful, request a quote with premium below $${small}; buy a policy only after confirming its scope and issuer`,
    review: 'Save policy ID, covered position and expiry; prepare evidence only for a genuine covered event without buying extra cover for activity',
    exit: 'Let unneeded cover expire and stop renewal; claim only a valid covered loss through the documented dispute process',
    exposure: `nonrefundable premium up to $${small}, exclusions and claim denial`,
  };
  if (/chain|payments|governance/.test(c)) return {
    check: 'Confirm public service access, one necessary transfer or documented governance action, supported assets and finality',
    enter: `If relevant, test a $${trial} transfer to an address you control or use an existing eligible voting balance; never buy influence for hypothetical rewards`,
    review: 'Verify finality, recipient balance and proposal execution conditions; use real needs instead of repeated self-transfers',
    exit: 'Recover unneeded service balances through documented withdrawals; verify recipient settlement and leave only a required network reserve',
    exposure: 'settlement failure, chain finality and service permissions',
  };
  return {
    check: 'The category does not establish a retail workflow; inspect supported actions, eligibility and exit mechanics before committing capital',
    enter: `Keep the $${capital} budget uncommitted until one supported action and reversal are documented; if verified, test at most $${trial}, otherwise take no transaction`,
    review: 'Save evidence of supported actions, contract permissions and withdrawal terms; missing information means remaining in observation mode',
    exit: 'Reverse any test through the verified route and reconcile original assets; otherwise close research with no funds deployed',
    exposure: 'unknown product mechanics; observation is the default',
  };
}

export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chains = uniqueChains(p), primary = chains[0] ?? 'an app-confirmed supported chain';
  const effectiveAge = age ?? 90;
  const capital = Math.round(bound(25 * Math.pow(p.tvl_usd / 5_000_000, 0.25)
    * (0.6 + 0.4 * effectiveAge / (effectiveAge + 180)), 25, 250) / 5) * 5;
  const trial = Math.max(5, Math.round(capital / 10));
  const small = Math.max(1, Math.round(capital * 0.02));
  const hold = age === null ? 45 : Math.ceil(14 + 28 * 180 / (Math.max(0, age) + 180));
  const gasCap = Math.max(3, Math.round(capital * 0.04));
  const category = p.category ?? 'Unclassified';
  const route = workflow(category, capital, trial, small);
  const positionCost = `$${capital} maximum principal at risk, not a fee; $${gasCap} per-transaction fee ceiling; skip if unaffordable`;
  const steps: FarmStep[] = [
    {
      text: `Research ${p.name} as a ${category} product: ${route.check}. Snapshot TVL is $${p.tvl_usd}; ${age === null ? 'listing age is unknown' : `listing age is ${age} days`}. Neither proves safety, an airdrop or a points scheme.`,
      cost: '$0 research; later amounts are planning limits, not observed fee quotes', time: '15-25 minutes before any transaction',
    },
    {
      text: `Use ${primary} only after app confirmation. ${chains.length ? `The record lists ${chains.length} distinct chain(s), not TVL shares or cheapest fees.` : 'No chain is recorded; stop unless documentation resolves this.'} Fund at most $${capital} plus a $${gasCap * 4} total fee reserve; check existing balances before any bridge.`,
      cost: `$0 to inspect; at most $${gasCap} for a required transfer, cancel above that quote`, time: '5-15 minutes plus documented network finality',
    },
    {
      text: `${p.name} on ${primary}: ${route.enter}. Use exact-amount allowances and simulate if supported.`,
      cost: positionCost, time: '10-20 minutes plus documented settlement',
    },
    {
      text: `${route.review}. Review ${p.name} on day 1 and weekly over ${hold} days; listing age is a history proxy, never reward eligibility.`,
      cost: `$0 read-only checks; no paid churn; capital exposure up to $${capital}`, time: `5-10 minutes per review over ${hold} days; exit earlier if conditions deteriorate`,
    },
  ];
  if (chains.length > 1) steps.push({
    text: `Compare the documented ${category} workflow on ${chains[1]} with ${primary}. Do not assume matching pools or rewards. Move only if the required route and net benefit are verified; share the original $${capital} cap across chains.`,
    cost: `$0 comparison; any move must fit the original $${gasCap * 4} fee reserve`, time: '10 minutes once; no additional activity merely for transaction count',
  });
  steps.push({
    text: `${p.name}: ${route.exit}. Main exposure: ${route.exposure}. The ${hold}-day window does not override locks or justify extra spending.`,
    cost: `reserve up to $${gasCap * 2} of the original fee budget for exit; principal can be lost`, time: '10-20 minutes to request; settlement follows verified product terms',
  }, {
    text: `Log ${p.name}'s chains, transaction hashes, assets recovered and fees. Check rewards only if the verified app publishes a page; ignore unsolicited claims. The snapshot establishes no launch date, allocation or entitlement.`,
    cost: '$0 reconciliation or eligibility checks; a legitimate claim may require network gas, verify before signing', time: '10 minutes after exit; optional monthly read-only review',
  });
  return steps;
}

export type BoardRow = SnapshotProtocol & {
  rank: number; token_status: 'pre-token'; age_days: number | null; is_watchlist: boolean;
  implied_value_usd: number; model: ReturnType<typeof impliedValue>['model']; farm_steps: string[];
};
export type RadarRow = BoardRow & { growth_multiplier: number; maturity_multiplier: number };
export type LiveRow = SnapshotProtocol & {
  token_status: 'recorded-token'; age_days: number | null;
  market_cap_status: 'available' | 'missing' | 'invalid';
};

function assemble(snapshot: Snapshot, fit: Calibration, m: ModelConstants): BoardRow[] {
  const index = new Map(snapshot.protocols.map(p => [p.slug, p]));
  const watched = new Set(snapshot.watchlist);
  for (const slug of watched) {
    const p = index.get(slug);
    if (!p) throw new SnapshotError(`watchlist slug missing from snapshot: ${slug}`);
    if (!isPreToken(p)) throw new SnapshotError(`watchlist token conflict: ${slug}`);
  }
  const scored = snapshot.protocols.filter(p => watched.has(p.slug) || isRankable(p)).map(p => {
    const result = impliedValue(p, snapshot.as_of, fit, m);
    return { ...p, chains: uniqueChains(p), implied_value_usd: result.implied, model: result.model };
  }).sort((a, b) => b.implied_value_usd - a.implied_value_usd || lexical(a.slug, b.slug));
  const selected = new Set(watched);
  for (const row of scored) {
    if (selected.size >= Math.max(BOARD_ROWS, watched.size)) break;
    selected.add(row.slug);
  }
  return scored.filter(row => selected.has(row.slug)).map((row, i) => ({
    ...row, rank: i + 1, token_status: 'pre-token', age_days: row.model.age_days, is_watchlist: watched.has(row.slug),
    farm_steps: farmSteps(row, row.model.age_days).map(stepText),
  }));
}
export function buildBoard(snapshot: Snapshot, m: ModelConstants = MODEL): BoardRow[] {
  return assemble(snapshot, calibrate(snapshot, m), m);
}
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols.filter(p => !isPreToken(p)).sort((a, b) =>
    (b.mcap_usd ?? -1) - (a.mcap_usd ?? -1) || b.tvl_usd - a.tvl_usd || lexical(a.slug, b.slug))
    .map(p => ({ ...p, chains: uniqueChains(p), token_status: 'recorded-token',
      age_days: ageDays(snapshot.as_of, p.listed_at),
      market_cap_status: p.mcap_usd === null ? 'missing' : p.mcap_usd > 0 ? 'available' : 'invalid',
    }));
}
export function radarRow(row: BoardRow): RadarRow {
  return { ...row, growth_multiplier: row.model.growth_multiplier, maturity_multiplier: row.model.maturity_multiplier };
}
export function buildRadar(snapshot: Snapshot, m: ModelConstants = MODEL) {
  const fit = calibrate(snapshot, m), board = assemble(snapshot, fit, m), live = liveRows(snapshot);
  return {
    board,
    radar: {
      as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
      model_version: MODEL_VERSION,
      model: { ...m },
      calibration: fit,
      methodology: 'TVL * category residual multiple * damped weekly momentum * saturating maturity * centered chain diversity * sublinear scale * missing-observation discounts. Category log medians shrink toward pooled winsorized peer medians. Ranges describe dispersion, not forecast confidence. No launch or rewards are established.',
      watchlist_size: snapshot.watchlist.length, board_size: board.length,
      outside_watchlist_size: board.filter(row => !row.is_watchlist).length,
      below_floor_size: board.filter(row => row.tvl_usd < snapshot.floor_usd).length,
      // Retained for existing data consumers; this means outside watchlist, not below floor.
      early_size: board.filter(row => !snapshot.watchlist.includes(row.slug)).length,
      live_size: live.length, rows: board.map(radarRow), live,
    },
  };
}
export type RadarData = ReturnType<typeof buildRadar>['radar'];
export function dataScript(radar: RadarData): string {
  return 'window.RADAR=' + JSON.stringify(radar).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + ';\n';
}

export function parseSnapshot(text: string): Snapshot {
  let input: unknown;
  try { input = JSON.parse(text); } catch { throw new SnapshotError('invalid snapshot JSON'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SnapshotError('snapshot must be an object');
  const raw = input as Record<string, unknown>;
  if (dayStamp(raw.as_of) === null) throw new SnapshotError('invalid snapshot as_of date');
  if (typeof raw.source !== 'string' || !Number.isSafeInteger(raw.floor_usd) || (raw.floor_usd as number) <= 0) throw new SnapshotError('invalid snapshot metadata');
  if (!Array.isArray(raw.protocols) || raw.protocols.length === 0 || !Array.isArray(raw.watchlist)) throw new SnapshotError('snapshot needs protocols and watchlist arrays');
  const seen = new Set<string>();
  const protocols = raw.protocols.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SnapshotError('invalid protocol object');
    const p = entry as Record<string, unknown>;
    if (typeof p.slug !== 'string' || !/^\S{1,128}$/.test(p.slug) || typeof p.name !== 'string' || !p.name.trim()) throw new SnapshotError('invalid protocol slug/name');
    if (seen.has(p.slug)) throw new SnapshotError(`duplicate protocol slug: ${p.slug}`);
    seen.add(p.slug);
    if (!Number.isSafeInteger(p.tvl_usd) || (p.tvl_usd as number) <= 0) throw new SnapshotError(`invalid TVL: ${p.slug}`);
    for (const key of ['change_7d', 'mcap_usd']) {
      if (p[key] !== null && (typeof p[key] !== 'number' || !Number.isFinite(p[key]))) throw new SnapshotError(`invalid ${key}: ${p.slug}`);
    }
    // The sealed data contains a -1 market-cap sentinel: preserve the token marker,
    // but calibrate() deliberately uses only strictly positive market-cap observations.
    if (p.mcap_usd !== null && !Number.isSafeInteger(p.mcap_usd)) throw new SnapshotError(`invalid market cap: ${p.slug}`);
    for (const key of ['category', 'gecko_id', 'symbol']) {
      if (p[key] !== null && (typeof p[key] !== 'string' || !(p[key] as string).trim())) throw new SnapshotError(`invalid ${key}: ${p.slug}`);
    }
    if (p.listed_at !== null && dayStamp(p.listed_at) === null) throw new SnapshotError(`invalid listing date: ${p.slug}`);
    if (!Array.isArray(p.chains) || p.chains.some(c => typeof c !== 'string' || !c.trim())) throw new SnapshotError(`invalid chains: ${p.slug}`);
    return { ...p, chains: [...new Set(p.chains as string[])].sort(lexical) } as SnapshotProtocol;
  });
  const watchlist = raw.watchlist as unknown[];
  if (watchlist.some(s => typeof s !== 'string' || !seen.has(s)) || new Set(watchlist).size !== watchlist.length) throw new SnapshotError('invalid or duplicate watchlist slug');
  return { as_of: raw.as_of as string, source: raw.source as string, floor_usd: raw.floor_usd as number, protocols, watchlist: [...watchlist as string[]].sort(lexical) };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return 'board needs 100..4000 rows';
  const known = new Set(snapshot.protocols.map(p => p.slug)), seen = new Set<string>();
  const ranked = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i]!;
    if (!known.has(r.slug) || seen.has(r.slug)) return `unknown or duplicate slug: ${r.slug}`;
    seen.add(r.slug);
    if (!r.name.trim() || !isPreToken(r)) return `invalid name or recorded token on board: ${r.slug}`;
    if (r.rank !== i + 1) return `nonconsecutive rank: ${r.slug}`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd < 1 || r.implied_value_usd > VALUE_LIMIT) return `invalid value: ${r.slug}`;
    if (i && r.implied_value_usd > ranked[i - 1]!.implied_value_usd) return `value order violation: ${r.slug}`;
    if (!Array.isArray(r.farm_steps) || r.farm_steps.length < 3 || r.farm_steps.length > 12) return `invalid farm step count: ${r.slug}`;
    if (r.farm_steps.some(s => typeof s !== 'string' || s.trim().length < 20 || s.trim().length > 600)) return `invalid farm step length: ${r.slug}`;
  }
  if (new Set(board.map(r => r.implied_value_usd)).size < 2) return 'all implied values are equal';
  if (snapshot.watchlist.some(slug => !seen.has(slug))) return 'watchlist coverage incomplete';
  return null;
}
