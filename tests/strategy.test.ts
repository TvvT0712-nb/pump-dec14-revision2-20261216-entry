// Tests: features, model score, shifted-cap sizing, sell clamp.
// Run: node tests/strategy.test.ts
import assert from 'node:assert';
import { Tracker, features, modelScore, makeStrategy, N_FEATURES } from '../strategy.ts';

const mint = 'TestMint1111111111111111111111111111111111';
const user = (i: number) => 'User' + i + '111111111111111111111111111111';
function trade(slot: number, u: string, buy: boolean, sol: number, rq: number) {
  const vq = 30 + rq;
  return {
    event: 'TradeEvent', mint, slot, user: u, is_buy: buy,
    quote_amount: String(Math.floor(sol * 1e9)),
    real_quote_reserves: String(Math.floor(rq * 1e9)),
    real_token_reserves: String(Math.floor(7.93e14 * 30 / vq)),
    virtual_quote_reserves: String(Math.floor(vq * 1e9)),
    virtual_token_reserves: String(Math.floor(3.219e16 / vq)),
  };
}
const create = { event: 'CreateEvent', mint, slot: 100, creator: user(0), name: 'Test Coin', symbol: 'TEST',
  virtual_quote_reserves: '30000000000', virtual_token_reserves: '1073000000000000',
  real_token_reserves: '793100000000000' };

const tracker = new Tracker();
tracker.ingest([create]);
const batch: any[] = [];
for (let i = 0; i < 40; i++) batch.push(trade(110 + i, user(i % 25), i % 7 !== 6, 0.4, 4 + i * 0.35));
tracker.ingest(batch);
const m = tracker.mints.get(mint)!;
const x = features(m, 150, tracker);
assert.ok(x, 'features present');
assert.equal(x!.length, N_FEATURES);
assert.equal(N_FEATURES, 54);
assert.ok(x!.every(v => Number.isFinite(v)), 'features finite');
const s = modelScore(x!, 0.55);
assert.ok(s >= 0 && s <= 1, 'score in [0,1]: ' + s);

function fakeState(over: any = {}) {
  return {
    cash: 10_000_000_000n,
    positions: new Map(),
    pending: new Map(),
    freeCashLamports: () => 10_000_000_000n,
    maxBuyLamports: () => 200_000_000n,
    committedPositionCount: () => 0,
    ...over,
  };
}
// entry order bounded by shifted-reserve cap (1% of rq ~17.65 -> 0.176 SOL)
{
  const strat = makeStrategy({ entryScore: 0.0, addScore: 0.0, minBuyers: 1, rqMin: 1, rqMax: 90 });
  const orders = strat.onBatch(fakeState() as any, { slot: 150, events: [create, ...batch], marks: [], fills: [] });
  const buys = orders.filter(o => o.side === 'buy');
  assert.ok(buys.length >= 1, 'entry buy emitted');
  for (const o of buys) assert.ok(Number(o.quote_lamports) / 1e9 <= 0.19, 'buy within shifted cap: ' + Number(o.quote_lamports) / 1e9);
}
// after a net sell fill, cap must shrink below recorded-reserve cap:
// recorded rq 17.65 (cap 0.1765) but own offset -10 SOL -> cap ~0.0765
{
  const strat = makeStrategy({ entryScore: 0.0, addScore: 0.0, minBuyers: 1, rqMin: 1, rqMax: 90, expFracEquity: 5, expFracRq: 5 });
  const sellFill = { mint, side: 'sell', status: 'filled', quote_lamports: '9900000000', fee_lamports: '100000000', token_amount: '100000000000' };
  const orders = strat.onBatch(fakeState() as any, { slot: 150, events: [create, ...batch], marks: [], fills: [sellFill] });
  const buys = orders.filter(o => o.side === 'buy');
  for (const o of buys) assert.ok(Number(o.quote_lamports) / 1e9 <= 0.085, 'buy respects shifted cap after net sell: ' + Number(o.quote_lamports) / 1e9);
}
// full exit sell is clamped so expected gross stays under shifted reserve
{
  const strat = makeStrategy({ entryScore: 9, stop: 0.01 });
  const pos = new Map([[mint, { token_amount: 280_000_000_000_000n, cost_lamports: 20_000_000_000n }]]);
  const orders = strat.onBatch(fakeState({ positions: pos, committedPositionCount: () => 1 }) as any,
    { slot: 150, events: [create, ...batch], marks: [], fills: [] });
  const sells = orders.filter(o => o.side === 'sell');
  assert.ok(sells.length >= 1, 'exit sell emitted');
  assert.ok(Number(sells[0].token_amount) < 280_000_000_000_000, 'sell clamped below full position');
}
// empty batch is a no-op reply, not a crash
{
  const strat = makeStrategy();
  assert.deepEqual(strat.onBatch(fakeState() as any, { slot: 200, events: [], marks: [], fills: [] }), []);
}
console.log('strategy tests passed, score', s.toFixed(4));
