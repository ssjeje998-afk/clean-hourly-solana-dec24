// Clean hourly Solana paper bot (variant C): momentum with inverse-vol sizing.
// Paper money only. Deterministic: no network, no wall clock, no randomness.
// Speaks agent-fun/bars-replay/v1 over stdin/stdout, one reply per batch.
// Decisions use closes already received; the harness fills them at the next
// bar's open, so nothing here can see the future.
//
// How it trades:
//  - Starts with a 21% equal basket across the universe for immediate,
//    diversified exposure while the signal warms up.
//  - Every 8 bars it scores each name by 16-bar return per unit of hourly
//    volatility and keeps the best 4 that are up more than 0.9% over the
//    window. The rest of the book sits in cash; there are no shorts.
//  - Position sizes are inverse to volatility (calmer names get more),
//    inside a 95% gross budget with a 24% single-name cap.
//  - Trades only fire outside a 3%-of-equity band around target, which
//    keeps turnover low against the modelled 15 bps a side in costs.
//    Exits are sent a bar ahead of entries so proceeds fund the buys.

import { createInterface } from 'node:readline';

const PARAMS = {
  lookback: 16,
  every: 8,
  keep: 4,
  hurdle: 0.009,
  starterBasket: 0.21,
  gross: 0.95,
  nameCap: 0.24,
  band: 0.03,
  // Bound on gap + slippage + impact versus the latest close.
  slippageBps: 300,
} as const;

interface Meta { symbol: string; price_scale: number; qty_scale: number }
interface Account {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: { symbol: string; qty: string }[];
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const bot = {
  metas: [] as Meta[],
  warmupBars: 0,
  quoteScale: 6,
  history: new Map<string, number[]>(),
  lastClose: new Map<string, number>(),
  barCount: -1,
  started: false,
  deferredBuys: null as Map<string, number> | null,
  counter: 0,
};

const usd = (raw: string): number => Number(raw) / 10 ** bot.quoteScale;

function book(account: Account): Map<string, { qty: bigint; value: number }> {
  const out = new Map<string, { qty: bigint; value: number }>();
  for (const p of account.positions) {
    const meta = bot.metas.find((m) => m.symbol === p.symbol);
    if (!meta) continue;
    const qty = BigInt(p.qty);
    out.set(p.symbol, {
      qty,
      value: (Number(qty) / 10 ** meta.qty_scale) * (bot.lastClose.get(p.symbol) ?? 0),
    });
  }
  return out;
}

function buy(symbol: string, dollars: number, cash: number): Order | null {
  const units = BigInt(Math.floor(Math.min(dollars, cash * 0.995) * 10 ** bot.quoteScale));
  if (units < 1_000_000n) return null;
  bot.counter += 1;
  return {
    side: 'buy',
    client_id: `c${bot.counter}`,
    symbol,
    notional_quote_units: units.toString(),
    max_slippage_bps: PARAMS.slippageBps,
  };
}

function sell(symbol: string, qty: bigint): Order | null {
  if (qty <= 0n) return null;
  bot.counter += 1;
  return { side: 'sell', client_id: `c${bot.counter}`, symbol, qty: qty.toString(), max_slippage_bps: PARAMS.slippageBps };
}

interface Signal { symbol: string; ret: number; vol: number; score: number }

function signals(): Signal[] {
  const out: Signal[] = [];
  for (const meta of bot.metas) {
    const hist = bot.history.get(meta.symbol) ?? [];
    if (hist.length <= PARAMS.lookback) continue;
    const window = hist.slice(hist.length - PARAMS.lookback - 1);
    const ret = window[window.length - 1]! / window[0]! - 1;
    const steps: number[] = [];
    for (let i = 1; i < window.length; i++) steps.push(Math.log(window[i]! / window[i - 1]!));
    const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
    const vol = Math.sqrt(steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length);
    out.push({ symbol: meta.symbol, ret, vol, score: ret / Math.max(vol, 0.001) });
  }
  return out;
}

/** Inverse-volatility weights for the qualifying names, cash elsewhere. */
function targetWeights(): Map<string, number> {
  const chosen = signals()
    .filter((s) => s.ret > PARAMS.hurdle)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, PARAMS.keep);
  const weights = new Map<string, number>(bot.metas.map((m) => [m.symbol, 0]));
  if (chosen.length === 0) return weights;
  const inverse = chosen.map((s) => 1 / Math.max(s.vol, 0.002));
  const totalInverse = inverse.reduce((a, b) => a + b, 0);
  chosen.forEach((s, i) => {
    weights.set(s.symbol, Math.min(PARAMS.nameCap, (PARAMS.gross * inverse[i]!) / totalInverse));
  });
  return weights;
}

function entryOrders(weights: Map<string, number>, account: Account): Order[] {
  const equity = usd(account.equity_quote_units);
  const held = book(account);
  let cash = usd(account.cash_quote_units);
  const orders: Order[] = [];
  for (const meta of bot.metas) {
    const shortfall = (weights.get(meta.symbol) ?? 0) * equity - (held.get(meta.symbol)?.value ?? 0);
    if (shortfall <= PARAMS.band * equity) continue;
    const order = buy(meta.symbol, shortfall, cash);
    if (order && order.side === 'buy') {
      orders.push(order);
      cash -= usd(order.notional_quote_units);
    }
  }
  return orders;
}

function decide(account: Account): Order[] {
  const equity = usd(account.equity_quote_units);
  if (bot.deferredBuys !== null) {
    const weights = bot.deferredBuys;
    bot.deferredBuys = null;
    return entryOrders(weights, account);
  }
  if (!bot.started) {
    bot.started = true;
    let cash = usd(account.cash_quote_units);
    const orders: Order[] = [];
    const slice = (PARAMS.starterBasket * equity) / Math.max(1, bot.metas.length);
    for (const meta of bot.metas) {
      if (!bot.lastClose.has(meta.symbol)) continue;
      const order = buy(meta.symbol, slice, cash);
      if (order && order.side === 'buy') {
        orders.push(order);
        cash -= usd(order.notional_quote_units);
      }
    }
    return orders;
  }
  if (bot.barCount < PARAMS.lookback || (bot.barCount - PARAMS.lookback) % PARAMS.every !== 0) return [];
  const weights = targetWeights();
  const held = book(account);
  const exits: Order[] = [];
  for (const meta of bot.metas) {
    const pos = held.get(meta.symbol);
    if (!pos || pos.value <= 0) continue;
    const excess = pos.value - (weights.get(meta.symbol) ?? 0) * equity;
    if (excess <= PARAMS.band * equity) continue;
    const fraction = Math.min(1, excess / pos.value);
    const qty = fraction >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
    const order = sell(meta.symbol, qty);
    if (order) exits.push(order);
  }
  if (exits.length > 0) {
    bot.deferredBuys = weights;
    return exits;
  }
  return entryOrders(weights, account);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (line.trim().length === 0) continue;
  const message = JSON.parse(line) as Record<string, unknown>;
  if (message.type === 'hello') {
    bot.metas = message.symbols as Meta[];
    bot.warmupBars = (message.warmup_bars as number | undefined) ?? 0;
    bot.quoteScale = (message.capital as { quote_scale: number }).quote_scale;
    for (const meta of bot.metas) bot.history.set(meta.symbol, []);
  } else if (message.type === 'batch') {
    bot.barCount += 1;
    for (const bar of message.bars as { symbol: string; c: string }[]) {
      const meta = bot.metas.find((m) => m.symbol === bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      bot.lastClose.set(bar.symbol, close);
      bot.history.get(bar.symbol)?.push(close);
    }
    const seq = message.seq as number;
    const orders = seq < bot.warmupBars ? [] : decide(message.account as Account);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (message.type === 'done') {
    break;
  }
}
