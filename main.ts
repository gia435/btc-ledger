// BTC Ledger entry (agent-fun/btc-ledger/v1): conservative trend-following on 15-minute candles
// quoted in BTC. Score is final BTC x (1 - worst drawdown) and every trade pays 0.3%, so the bot
// trades rarely: it buys a fixed 20% of total holdings only when a fast EMA of closes is clearly
// above a slow EMA, sells the whole position when the trend breaks or a stop is hit, and otherwise
// holds. Deterministic: no network, no clock, no randomness; prices are compared as BigInt and
// ratios are computed from exact integers scaled to fixed point.
//
// Protocol: one JSON candle line in on stdin, exactly one JSON decision line out on stdout,
// lockstep, until stdin ends. Any line it cannot read is answered with a hold.
//
// Portfolio tracking mirrors the replay rules so orders are not sent blind:
//   - an order decided on a candle fills at the open of the asset's next candle, but only when
//     that candle is the very next step (t + 15 min); otherwise it was rejected (no_candle);
//   - a buy of N% spends floor(E x N / 100) of total holdings E (BTC balance + positions at
//     latest closes), pays the 0.3% fee inside the fill, and is rejected when the spend exceeds
//     the BTC balance less other buys still waiting;
//   - a sell of N% sells floor(floor(E x N / 100) x 10^12 / latest close) units, or the whole
//     position when that is as much or more, and fills at the next open less the fee.
// Quantities are kept in 10^-12 units and values as floor(q x p / 10^12) pBTC, all BigInt.

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const FAST = 8; // fast EMA length in candles (2 h)
const SLOW = 32; // slow EMA length in candles (8 h)
const WARMUP = 32; // candles of history required before any buy
const COOLDOWN = 16; // candles to wait after a sell before buying the same asset again
const STOP_BPS = 250; // exit when the position is down 2.5% from its fill price
const MARGIN_BPS = 40; // fast EMA must beat slow EMA by 0.40% to count as an uptrend
const HOLD = { action: 'hold' } as const;
const SCALE = 10n ** 12n; // quantities are in 10^-12 units; value(q,p) = q*p/SCALE
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

interface Pending {
  side: 'buy' | 'sell';
  pct: number;
  t: number; // t of the candle the order was decided on
  spend: bigint; // buy: pBTC spent at fill; sell: units to sell (recomputed at fill if whole)
  whole: boolean; // sell: close the whole position
}

interface AssetView {
  closes: bigint[]; // recent closes, newest last, capped
  emaFast: bigint; // EMA scaled by SCALE, 0 until seeded
  emaSlow: bigint;
  qty: bigint; // units held (10^-12 units), 0 when flat
  entry: bigint; // fill price (pBTC per unit) of the open position, 0 when flat
  latestClose: bigint;
  pending: Pending | null;
  cooldown: number; // candles left before a new buy is allowed
}

const views = new Map<string, AssetView>();
let btc = 1_000_000_000_000n; // 1 BTC in pBTC

/** Total holdings E: BTC balance plus every position at its latest close (pending buys still count as BTC). */
function totalHoldings(): bigint {
  let e = btc;
  for (const v of views.values()) {
    if (v.qty > 0n && v.latestClose > 0n) e += (v.qty * v.latestClose) / SCALE;
  }
  return e;
}

/** BTC still free for a new buy: balance less the spend of buys waiting to fill. */
function freeBtc(): bigint {
  let free = btc;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') free -= v.pending.spend;
  }
  return free;
}

/** Apply the pending order of this asset at this candle's open, if it fills (next step only). */
function applyPending(v: AssetView, t: number, open: bigint): void {
  const p = v.pending;
  v.pending = null;
  if (p === null || t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    if (p.spend > btc) return; // rejected: insufficient BTC
    const qty = ((p.spend * FEE_NUM) / FEE_DEN) * SCALE / open;
    if (qty === 0n) return; // rejected: zero quantity
    btc -= p.spend;
    v.qty += qty;
    v.entry = open;
  } else {
    if (v.qty === 0n) return; // rejected: no position
    const qty = p.whole || p.spend >= v.qty ? v.qty : p.spend;
    if (qty === 0n) return;
    const proceeds = ((qty * open) / SCALE) * FEE_NUM / FEE_DEN;
    btc += proceeds;
    v.qty -= qty;
    if (v.qty === 0n) v.entry = 0n;
  }
}

/** EMA update in fixed point: ema += (x - ema) * 2 / (n + 1), x and ema both scaled by SCALE. */
function emaNext(ema: bigint, x: bigint, n: number): bigint {
  if (ema === 0n) return x;
  return ema + ((x - ema) * 2n) / BigInt(n + 1);
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (o === 0n || k === 0n) return HOLD;

  let v = views.get(asset);
  if (v === undefined) {
    views.set(
      asset,
      (v = {
        closes: [],
        emaFast: 0n,
        emaSlow: 0n,
        qty: 0n,
        entry: 0n,
        latestClose: 0n,
        pending: null,
        cooldown: 0,
      }),
    );
  }

  // The order decided on the previous candle fills at this candle's open.
  applyPending(v, tNum, o);
  v.latestClose = k;
  v.closes.push(k);
  if (v.closes.length > SLOW * 2) v.closes.shift();
  const ks = k * SCALE;
  v.emaFast = emaNext(v.emaFast, ks, FAST);
  v.emaSlow = emaNext(v.emaSlow, ks, SLOW);
  if (v.cooldown > 0) v.cooldown -= 1;

  const held = v.qty > 0n;
  const warmed = v.closes.length >= WARMUP;
  // Uptrend: fast EMA above slow EMA by the margin, and the close itself above the slow EMA.
  const uptrend =
    warmed && v.emaFast * 10000n > v.emaSlow * BigInt(10000 + MARGIN_BPS) && ks > v.emaSlow;
  const downtrend = warmed && v.emaFast < v.emaSlow;

  if (held) {
    const stopped = v.entry > 0n && k * 10000n < v.entry * BigInt(10000 - STOP_BPS);
    if (downtrend || stopped) {
      v.pending = { side: 'sell', pct: SELL_PCT, t: tNum, spend: v.qty, whole: true };
      v.cooldown = COOLDOWN;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  if (uptrend && v.cooldown === 0) {
    const spend = (totalHoldings() * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= freeBtc()) {
      v.pending = { side: 'buy', pct: BUY_PCT, t: tNum, spend, whole: false };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
