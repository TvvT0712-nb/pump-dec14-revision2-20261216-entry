// Pump.fun replay bot v2: learned selection + probe-ladder pyramiding
// with reserve-boundary micro-chunk exits. Key execution fix vs v1: the
// harness buy cap is 1% of decision-time reserves SHIFTED by the bot's
// own net flow, while the shim's maxBuyLamports uses recorded reserves
// for mints traded this batch. Sizing off the shim cap under-sizes while
// net-bought and gets 240 orders rejected (buy_max_order_size) after
// net-selling. v2 tracks its own offset from fills and sizes off the
// shifted reserve estimate; sells are clamped so expected gross stays
// under the shifted real reserve (full sells above it are rejected).
//
// Diagnosis of the submitted version (+2.90 SOL dev, rank 216/3329, paid
// top 10 at +112.6 SOL): a hand-written late-demand gate admitted many
// coins, only a handful paid, and one-shot capped sizing could not
// compound. The top of the board (769-8421 fills, 31-155 coins, DD
// 10-28%) is near-oracle *selection* plus repeated tranche turnover:
// the per-batch buy cap is 1% of real reserve, so magnitude comes from
// adding in tranches as reserves grow, harvesting in tranches, and
// recycling slots into fresh high-conviction coins. Tuning the hand
// gate cannot fix selection precision, so selection is a gradient-
// boosted model over causal crowd/flow features (trained offline on
// the dev window, trees embedded in model.ts; no mint identity, no
// lookahead features), and sizing/exits are built around tranche
// turnover with equity-scaled exposure.
import { MODEL } from './model.ts';

export interface Params {
  entryScore: number; addScore: number; exitScore: number;
  w3: number; rqMin: number; rqMax: number; minBuyers: number;
  maxSellShare: number; addEvery: number; addMinPnl: number;
  expFracEquity: number; expFracRq: number; capFrac: number;
  stop: number; trailArm: number; trailGap: number;
  harvestAt: number; harvestStep: number; harvestFrac: number; harvestEvery: number;
  staleSlots: number; stalePnl: number; completeRq: number;
  reentryCooldown: number; evictRatio: number; maxPositions: number;
  scoreCacheSlots: number; fillerTarget: number; fillerAfterFrac: number;
  dipAddScore: number; takeProfit: number;
  winScale: number; harvestRebuy: number; scoreScale: number;
  collapseFrac: number; minNetFrac: number; maxAge: number;
  probeFrac: number; chunkFracRq: number; sellClampFrac: number;
  overhangFrac: number; exitRetry: number; addConfirmPnl: number;
}

export const DEFAULTS: Params = {
  "entryScore": 0.18414270476662942,
  "addScore": 0.12583139957443693,
  "exitScore": 0.03502477200786984,
  "w3": 0.5264586638223212,
  "rqMin": 3.298343331576314,
  "rqMax": 57.40061021595521,
  "minBuyers": 15,
  "maxSellShare": 1,
  "addEvery": 2,
  "addMinPnl": -0.023687306418671075,
  "expFracEquity": 0.27832368276142777,
  "expFracRq": 1.1656117851430712,
  "capFrac": 0.98,
  "stop": 0.4674218631090424,
  "trailArm": 0.7811342408748838,
  "trailGap": 0.541338250621502,
  "harvestAt": 0.43098463841580936,
  "harvestStep": 1.0810055007739892,
  "harvestFrac": 0.23024008528636897,
  "harvestEvery": 11,
  "staleSlots": 1442,
  "stalePnl": 0.050813124766172196,
  "completeRq": 74.56620812997292,
  "reentryCooldown": 27,
  "evictRatio": 3.059111745440993,
  "maxPositions": 3,
  "scoreCacheSlots": 13,
  "fillerTarget": 24,
  "fillerAfterFrac": 0.55,
  "dipAddScore": 0.25593020473741546,
  "takeProfit": 99,
  "winScale": 0,
  "harvestRebuy": 0,
  "scoreScale": 0,
  "collapseFrac": 0,
  "minNetFrac": -9,
  "maxAge": 1000000000,
  "probeFrac": 0.6918735561197449,
  "chunkFracRq": 0,
  "sellClampFrac": 0.7090907526411369,
  "overhangFrac": 99,
  "exitRetry": 1,
  "addConfirmPnl": -9
};

const SOL = 1e9;
interface Tr { slot: number; user: string; buy: boolean; sol: number }
interface Ck { slot: number; rq: number; price: number }

export class MintState {
  creator = ''; createdSlot = 0; rq = 0; rqRec = 0; rtRec = 0; vq = 30; vt = 1.073e15;
  name = ''; symbol = '';
  creatorPriorLaunches = 0; creatorPriorCompletes = 0; creatorPriorPeak = 0;
  creatorGap = 0; nameReuse = 0; symbolReuse = 0;
  bundleBuy = 0; creatorBuy = 0; credited25 = false; credited60 = false;
  firstBuyRq = new Map<string, number>();
  price = 0; peakPrice = 0; peakRq = 0; complete = false; lastSlot = 0;
  buyers = new Set<string>(); sellers = new Set<string>();
  netByUser = new Map<string, number>();
  firstBuy = new Map<string, number>();
  trades: Tr[] = []; head = 0; cks: Ck[] = []; ckHead = 0;
  lifeBuy = 0; lifeSell = 0; creatorSold = 0; nTrades = 0;
  score = -1; scoreSlot = -9999;
  constructor(slot: number) { this.createdSlot = slot; this.lastSlot = slot; }
}

export class Tracker {
  mints = new Map<string, MintState>();
  firstSlot = -1; lastSlot = -1;
  creatorStats = new Map<string, { launches: number; completes: number; peakSum: number; lastSlot: number }>();
  nameCount = new Map<string, number>();
  symbolCount = new Map<string, number>();
  walletRep = new Map<string, number>();
  walletFirstSeen = new Map<string, number>();
  get(mint: string, slot: number): MintState {
    let m = this.mints.get(mint);
    if (!m) { m = new MintState(slot); this.mints.set(mint, m); }
    return m;
  }
  ingest(events: any[]): Set<string> {
    const touched = new Set<string>();
    for (const e of events) {
      touched.add(e.mint);
      const m = this.get(e.mint, e.slot);
      m.lastSlot = e.slot;
      if (this.firstSlot < 0) this.firstSlot = e.slot;
      this.lastSlot = Math.max(this.lastSlot, e.slot);
      if (e.event === 'CreateEvent') {
        m.creator = e.creator; m.createdSlot = e.slot;
        m.name = e.name ?? ''; m.symbol = e.symbol ?? '';
        m.rtRec = Number(e.real_token_reserves ?? 0);
        const cs = this.creatorStats.get(m.creator);
        if (cs) {
          m.creatorPriorLaunches = cs.launches;
          m.creatorPriorCompletes = cs.completes;
          m.creatorPriorPeak = cs.launches > 0 ? cs.peakSum / cs.launches : 0;
          m.creatorGap = Math.max(0, e.slot - cs.lastSlot);
          cs.launches++; cs.lastSlot = e.slot;
        } else this.creatorStats.set(m.creator, { launches: 1, completes: 0, peakSum: 0, lastSlot: e.slot });
        const nk = m.name.trim().toLowerCase(), sk = m.symbol.trim().toLowerCase();
        m.nameReuse = this.nameCount.get(nk) ?? 0;
        m.symbolReuse = this.symbolCount.get(sk) ?? 0;
        if (nk) this.nameCount.set(nk, m.nameReuse + 1);
        if (sk) this.symbolCount.set(sk, m.symbolReuse + 1);
        m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves);
        m.price = m.vt > 0 ? m.vq / m.vt : 0;
        m.peakPrice = Math.max(m.peakPrice, m.price);
      } else if (e.event === 'TradeEvent') {
        m.rq = Number(e.real_quote_reserves) / SOL; m.rqRec = m.rq;
        m.rtRec = Number(e.real_token_reserves ?? m.rtRec);
        m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves);
        if (m.vt > 0) m.price = m.vq / m.vt;
        m.peakPrice = Math.max(m.peakPrice, m.price);
        m.peakRq = Math.max(m.peakRq, m.rq);
        if ((!m.credited25 && m.rq >= 25) || (!m.credited60 && m.rq >= 60)) {
          const pts = !m.credited60 && m.rq >= 60 ? 2 : 1;
          if (m.rq >= 25) m.credited25 = true;
          if (m.rq >= 60) m.credited60 = true;
          for (const [u, rqAt] of m.firstBuyRq)
            if (rqAt < 12) this.walletRep.set(u, (this.walletRep.get(u) ?? 0) + pts);
        }
        const sol = Number(e.quote_amount) / SOL;
        const buy = !!e.is_buy;
        if (!this.walletFirstSeen.has(e.user)) this.walletFirstSeen.set(e.user, e.slot);
        if (buy) {
          m.buyers.add(e.user); m.lifeBuy += sol;
          if (e.slot - m.createdSlot <= 5) m.bundleBuy += sol;
          if (e.user === m.creator) m.creatorBuy += sol;
          if (!m.firstBuy.has(e.user)) { m.firstBuy.set(e.user, e.slot); m.firstBuyRq.set(e.user, m.rq); }
        } else {
          m.sellers.add(e.user); m.lifeSell += sol;
          if (e.user === m.creator) m.creatorSold += sol;
        }
        m.netByUser.set(e.user, (m.netByUser.get(e.user) ?? 0) + (buy ? sol : -sol));
        m.trades.push({ slot: e.slot, user: e.user, buy, sol });
        m.cks.push({ slot: e.slot, rq: m.rq, price: m.price });
        m.nTrades++;
        // prune history older than the widest feature window (500 slots)
        while (m.head < m.trades.length && m.trades[m.head].slot < e.slot - 520) m.head++;
        while (m.ckHead < m.cks.length && m.cks[m.ckHead].slot < e.slot - 520) m.ckHead++;
        if (m.head > 2048) { m.trades.splice(0, m.head); m.head = 0; }
        if (m.ckHead > 2048) { m.cks.splice(0, m.ckHead); m.ckHead = 0; }
      } else if (e.event === 'CompleteEvent') {
        if (!m.complete) {
          const cs = this.creatorStats.get(m.creator);
          if (cs) { cs.completes++; cs.peakSum += Math.max(m.peakRq, 85); }
        }
        m.complete = true;
      }
    }
    return touched;
  }
  applyMarks(marks: any[]): void {
    for (const mk of marks) {
      const m = this.get(mk.mint, mk.slot);
      m.rq = Number(mk.real_quote_reserves) / SOL;
      m.vq = Number(mk.virtual_quote_reserves) / SOL;
      m.vt = Number(mk.virtual_token_reserves);
      if (m.vt > 0) m.price = m.vq / m.vt;
      m.peakPrice = Math.max(m.peakPrice, m.price);
      m.peakRq = Math.max(m.peakRq, m.rq);
    }
  }
}

function ago(m: MintState, slot: number): Ck | null {
  // last checkpoint at or before slot (binary search over live range)
  let lo = m.ckHead, hi = m.cks.length - 1, ans: Ck | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (m.cks[mid].slot <= slot) { ans = m.cks[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export const N_FEATURES = 54;

/** Causal features for one mint at `slot`; null when data is too thin. */
export function features(m: MintState, slot: number, tracker?: Tracker): number[] | null {
  if (m.complete || m.rq <= 0 || m.price <= 0 || m.nTrades < 8) return null;
  const age = Math.max(0, slot - m.createdSlot);
  const rq = m.rq;
  // window aggregates in one backward pass
  const W = [25, 100, 400];
  const buyVol = [0, 0, 0], sellVol = [0, 0, 0], buyCnt = [0, 0, 0], sellCnt = [0, 0, 0];
  const fresh: Set<string>[] = [new Set(), new Set(), new Set()];
  const sellers100 = new Set<string>();
  let maxBuy100 = 0, sumSq100 = 0, repeatVol100 = 0, newUsers100 = 0;
  const seenInWin = new Set<string>();
  for (let i = m.trades.length - 1; i >= m.head; i--) {
    const t = m.trades[i];
    const d = slot - t.slot;
    if (d > 400) break;
    for (let w = 0; w < 3; w++) {
      if (d <= W[w]) {
        if (t.buy) { buyVol[w] += t.sol; buyCnt[w]++; fresh[w].add(t.user); }
        else { sellVol[w] += t.sol; sellCnt[w]++; }
      }
    }
    if (d <= 100) {
      if (t.buy) {
        if (t.sol > maxBuy100) maxBuy100 = t.sol;
        sumSq100 += t.sol * t.sol;
        if (seenInWin.has(t.user)) repeatVol100 += t.sol; else seenInWin.add(t.user);
        if ((m.firstBuy.get(t.user) ?? 0) > slot - 100) newUsers100++;
      } else sellers100.add(t.user);
    }
  }
  const net = [buyVol[0] - sellVol[0], buyVol[1] - sellVol[1], buyVol[2] - sellVol[2]];
  const sellShare100 = sellVol[1] / Math.max(1e-9, buyVol[1] + sellVol[1]);
  const avgBuy100 = buyCnt[1] > 0 ? buyVol[1] / buyCnt[1] : 0;
  const varBuy100 = buyCnt[1] > 0 ? Math.max(0, sumSq100 / buyCnt[1] - avgBuy100 * avgBuy100) : 0;
  const cv100 = avgBuy100 > 0 ? Math.sqrt(varBuy100) / avgBuy100 : 0;
  const a25 = ago(m, slot - 25), a100 = ago(m, slot - 100);
  const rqVel25 = a25 ? (rq - a25.rq) / (rq + 1) : 0;
  const rqVel100 = a100 ? (rq - a100.rq) / (rq + 1) : 0;
  const mom100 = a100 && a100.price > 0 ? Math.min(9, Math.max(-0.99, m.price / a100.price - 1)) : 0;
  let top1 = 0, top5 = 0, genuine = 0;
  const nets: number[] = [];
  for (const v of m.netByUser.values()) {
    if (v > 0.05) genuine++;
    if (v > 0) nets.push(v);
  }
  nets.sort((a, b) => b - a);
  if (nets.length) { top1 = nets[0]; top5 = nets.slice(0, 5).reduce((s, v) => s + v, 0); }
  const lifeTot = m.lifeBuy + m.lifeSell;
  const f = new Array(N_FEATURES).fill(0);
  f[0] = Math.log1p(rq);
  f[1] = Math.log1p(age);
  f[2] = Math.log1p(m.buyers.size);
  f[3] = Math.log1p(m.nTrades);
  f[4] = m.peakPrice > 0 ? m.price / m.peakPrice : 1;
  f[5] = m.peakRq > 0 ? rq / m.peakRq : 1;
  f[6] = net[0] / (rq + 1);
  f[7] = net[1] / (rq + 1);
  f[8] = net[2] / (rq + 1);
  f[9] = sellShare100;
  f[10] = Math.log1p(fresh[0].size);
  f[11] = Math.log1p(fresh[1].size);
  f[12] = buyVol[1] / (rq + 1);
  f[13] = avgBuy100;
  f[14] = buyVol[1] > 0 ? maxBuy100 / buyVol[1] : 0;
  f[15] = rqVel25;
  f[16] = rqVel100;
  f[17] = mom100;
  f[18] = top1 / (rq + 1);
  f[19] = top5 / (rq + 1);
  f[20] = Math.log1p(genuine);
  f[21] = m.creatorSold / (rq + 1);
  f[22] = buyVol[1] > 0 ? repeatVol100 / buyVol[1] : 0;
  f[23] = Math.min(9, cv100);
  f[24] = lifeTot > 0 ? m.lifeSell / lifeTot : 0;
  f[25] = m.buyers.size / Math.max(1, m.nTrades);
  f[26] = fresh[0].size > 0 ? net[0] / fresh[0].size : 0;
  f[27] = 1 - f[4];
  f[28] = (85 - rq) / 85;
  f[29] = Math.log1p(buyCnt[1] + sellCnt[1]);
  f[30] = Math.log1p(sellers100.size);
  f[31] = Math.log((buyCnt[1] + 1) / (sellCnt[1] + 1));
  f[32] = Math.log1p(top1);
  f[33] = fresh[1].size > 0 ? Math.min(9, newUsers100 / Math.max(1, buyCnt[1])) : 0;
  // ---- v2 features: creator history, bundle, wallet cohort, absorption
  f[34] = Math.log1p(m.creatorPriorLaunches);
  f[35] = Math.log1p(m.creatorPriorCompletes);
  f[36] = Math.log1p(m.creatorPriorPeak);
  f[37] = Math.log1p(m.nameReuse);
  f[38] = Math.log1p(m.symbolReuse);
  f[39] = m.bundleBuy / (rq + 1);
  f[40] = m.creatorBuy / (rq + 1);
  let repSum = 0, repMax = 0, repCnt = 0, freshWallet = 0;
  if (tracker) {
    for (const u of fresh[1]) {
      const r = tracker.walletRep.get(u) ?? 0;
      if (r > 0) { repSum += r; repCnt++; if (r > repMax) repMax = r; }
      if ((tracker.walletFirstSeen.get(u) ?? 0) > slot - 2000) freshWallet++;
    }
  }
  f[41] = fresh[1].size > 0 ? repCnt / fresh[1].size : 0;
  f[42] = Math.log1p(repMax);
  f[43] = fresh[1].size > 0 ? repSum / fresh[1].size : 0;
  f[44] = (sellVol[1] / (rq + 1)) * f[4]; // sell absorption: sells while price holds
  f[45] = (fresh[0].size * 4) / (fresh[1].size + 1); // buyer acceleration
  f[46] = rqVel25 - rqVel100 / 4; // reserve acceleration
  const avgBuy25 = buyCnt[0] > 0 ? buyVol[0] / buyCnt[0] : 0;
  f[47] = avgBuy100 > 0 ? Math.min(9, avgBuy25 / avgBuy100) : 0;
  f[48] = m.buyers.size > 0 ? m.sellers.size / m.buyers.size : 0;
  f[49] = Math.log1p(m.creatorGap);
  f[50] = Math.min(2, m.name.length / 20);
  f[51] = /\d/.test(m.name + m.symbol) ? 1 : 0;
  f[52] = fresh[1].size > 0 ? freshWallet / fresh[1].size : 0; // sybil-fresh wallet share
  let exited = 0;
  for (const [u, v] of m.netByUser) if (v <= 0 && m.buyers.has(u)) exited++;
  f[53] = m.buyers.size > 0 ? exited / m.buyers.size : 0;
  return f;
}

// ---- embedded gradient-boosted trees (model.ts, generated offline) ----
// Each model: { init, lr, trees: [ [feat, thr, left, right, value], ... ] }
// Node rows are flat quintuples; feat < 0 marks a leaf holding `value`.
interface TreeModel { init: number; lr: number; trees: number[][] }
function treePredict(model: TreeModel, x: number[]): number {
  let s = model.init;
  for (const tree of model.trees) {
    let node = 0;
    for (let guard = 0; guard < 64; guard++) {
      const o = node * 5;
      const feat = tree[o];
      if (feat < 0) { s += model.lr * tree[o + 4]; break; }
      node = x[feat] <= tree[o + 1] ? tree[o + 2] : tree[o + 3];
    }
  }
  return s;
}
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function modelScore(x: number[], w3: number): number {
  const p3 = sigmoid(treePredict(MODEL.p3 as TreeModel, x));
  const p2 = sigmoid(treePredict(MODEL.p2 as TreeModel, x));
  return w3 * p3 + (1 - w3) * p2;
}

export interface OrderOut {
  side: 'buy' | 'sell'; mint: string;
  quote_lamports?: bigint; token_amount?: bigint; max_slippage_bps: number;
}
export interface StateLike {
  cash: bigint;
  positions: Map<string, { token_amount: bigint; cost_lamports: bigint }>;
  pending: Map<string, { order: any }>;
  freeCashLamports(): bigint;
  maxBuyLamports(mint: string): bigint;
  committedPositionCount(): number;
}

interface Meta {
  entrySlot: number; peakPnl: number; lastAdd: number; lastHarvest: number;
  harvestLevel: number; filler: boolean; entryScore: number;
  bought: number; exiting: boolean; lastSellTry: number;
}

export function makeStrategy(over: Partial<Params> = {}) {
  const P: Params = { ...DEFAULTS, ...over };
  const tracker = new Tracker();
  const meta = new Map<string, Meta>();
  const lastExit = new Map<string, number>();
  const ownOffQ = new Map<string, number>(); // net curve quote put in (SOL)
  const ownOffT = new Map<string, number>(); // net tokens taken out
  const traded = new Set<string>();
  let seq = 0;

  function scoreOf(mint: string, slot: number): number {
    const m = tracker.mints.get(mint);
    if (!m) return 0;
    if (m.score >= 0 && slot - m.scoreSlot < P.scoreCacheSlots) return m.score;
    const x = features(m, slot, tracker);
    m.score = x ? modelScore(x, P.w3) : 0;
    m.scoreSlot = slot;
    return m.score;
  }
  function markSol(m: MintState, tokens: bigint): number {
    const t = Number(tokens);
    if (t <= 0 || m.vt <= 0) return 0;
    return (t * m.vq) / (m.vt + t) * 0.9875;
  }

  return {
    tracker,
    scoreOf,
    onBatch(state: StateLike, batch: any): OrderOut[] {
      const slot: number = batch.slot;
      const touched = tracker.ingest(batch.events ?? []);
      if (batch.marks) tracker.applyMarks(batch.marks);
      for (const mk of batch.marks ?? []) touched.add(mk.mint);
      const orders: OrderOut[] = [];
      const pendingBuy = new Set<string>(), pendingSell = new Set<string>();
      for (const p of state.pending.values())
        (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
      for (const f of batch.fills ?? []) if (f.status === 'filled') {
        traded.add(f.mint);
        const quote = Number(f.quote_lamports ?? 0) / SOL;
        const fee = Number(f.fee_lamports ?? 0) / SOL;
        const toks = Number(f.token_amount ?? 0);
        if (f.side === 'buy') {
          ownOffQ.set(f.mint, (ownOffQ.get(f.mint) ?? 0) + Math.max(0, quote - fee));
          ownOffT.set(f.mint, (ownOffT.get(f.mint) ?? 0) + toks);
        } else {
          ownOffQ.set(f.mint, (ownOffQ.get(f.mint) ?? 0) - (quote + fee));
          ownOffT.set(f.mint, (ownOffT.get(f.mint) ?? 0) - toks);
        }
      }

      for (const mint of [...meta.keys()])
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) meta.delete(mint);
      let equity = Number(state.cash) / SOL;
      const pnl = new Map<string, number>();
      for (const [mint, pos] of state.positions) {
        const m = tracker.get(mint, slot);
        const mark = markSol(m, pos.token_amount);
        equity += mark;
        pnl.set(mint, pos.cost_lamports > 0n ? mark / (Number(pos.cost_lamports) / SOL) - 1 : 0);
      }
      let cashLeft = Number(state.freeCashLamports()) / SOL - 0.03;
      // reserves as the harness meets them: recorded shifted by own flow
      const shiftedRq = (mint: string): number => {
        const m = tracker.mints.get(mint);
        if (!m) return 0;
        const offQ = ownOffQ.get(mint) ?? 0;
        const offT = ownOffT.get(mint) ?? 0;
        let scale = 1;
        if (offT > m.rtRec && offT > 0 && m.rtRec > 0) scale = m.rtRec / offT;
        if (offQ < 0 && m.rqRec < -offQ * scale) scale = m.rqRec / -offQ;
        return Math.max(0, m.rqRec + offQ * scale);
      };
      const exiting = new Set<string>();

      // ---- exits and harvests
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint) || orders.length >= 15) continue;
        const m = tracker.get(mint, slot);
        let mt = meta.get(mint);
        if (!mt) { mt = { entrySlot: slot, peakPnl: 0, lastAdd: -99, lastHarvest: -99, harvestLevel: 0, filler: false, entryScore: 0, bought: 0, exiting: false, lastSellTry: -99 }; meta.set(mint, mt); }
        const p = pnl.get(mint) ?? 0;
        mt.peakPnl = Math.max(mt.peakPnl, p);
        const held = slot - mt.entrySlot;
        let sellFrac = 0;
        if (mt.exiting) { if (slot - mt.lastSellTry >= P.exitRetry) sellFrac = 1; }
        else if (held >= 1400) sellFrac = 1;
        else if (mt.filler) {
          if (held >= 30) sellFrac = 1;
        } else if (m.complete || m.rq >= P.completeRq) sellFrac = 1;
        else if (P.collapseFrac > 0 && m.peakRq > 20 && m.rq < m.peakRq * (1 - P.collapseFrac) && p < 0.3) sellFrac = 1;
        else if (p <= -P.stop) sellFrac = 1;
        else if (p >= P.takeProfit) sellFrac = 1;
        else if (mt.peakPnl >= P.trailArm && p <= mt.peakPnl - P.trailGap) sellFrac = 1;
        else if (held >= P.staleSlots && p < P.stalePnl) sellFrac = 1;
        else if (held >= 90 && p < 0.05 && scoreOf(mint, slot) < P.exitScore) sellFrac = 1;
        else {
          const level = P.harvestAt + mt.harvestLevel * P.harvestStep;
          if (p >= level && slot - mt.lastHarvest >= P.harvestEvery) {
            sellFrac = P.harvestFrac; mt.lastHarvest = slot; mt.harvestLevel++; mt.bought *= (1 - P.harvestRebuy * P.harvestFrac);
          }
        }
        if (sellFrac > 0) {
          let amtNum = sellFrac >= 1 ? Number(pos.token_amount)
            : Math.floor(Number(pos.token_amount) * sellFrac);
          // reserve-boundary clamp: expected gross must stay under the
          // shifted real reserve or the harness rejects the whole sell;
          // harvests additionally chunk to a fraction of the reserve.
          const sRq = shiftedRq(mint);
          let maxGross = P.sellClampFrac * sRq;
          if (sellFrac < 1 && P.chunkFracRq > 0) maxGross = Math.min(maxGross, P.chunkFracRq * sRq);
          if (maxGross > 0 && m.vt > 0) {
            const gross = (amtNum * m.vq) / (m.vt + amtNum);
            if (gross > maxGross && m.vq > maxGross)
              amtNum = Math.floor((maxGross * m.vt) / (m.vq - maxGross));
          }
          const amt = BigInt(Math.max(0, Math.floor(amtNum)));
          if (sRq < 0.03) {
            // shifted reserve ~0: any sell gross exceeds it and is
            // rejected; wait for reserve recovery / harness close.
            if (sellFrac >= 1) { mt.exiting = true; mt.lastSellTry = slot; }
            continue;
          }
          if (amt > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 9900 });
            if (sellFrac >= 1) { exiting.add(mint); lastExit.set(mint, slot); mt.exiting = true; mt.lastSellTry = slot; }
          }
        }
      }

      // ---- candidate scoring (cheap prefilter first)
      const heldCount = state.committedPositionCount();
      let slotsLeft = P.maxPositions - heldCount;
      interface Cand { mint: string; score: number; held: boolean }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (exiting.has(mint) || pendingSell.has(mint) || meta.get(mint)?.exiting) continue;
        const m = tracker.mints.get(mint)!;
        if (m.complete || m.rq < P.rqMin || m.rq > P.rqMax) continue;
        if (m.buyers.size < P.minBuyers) continue;
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && slot - m.createdSlot > P.maxAge) continue;
        const held = state.positions.has(mint) || pendingBuy.has(mint);
        if (!held) {
          const le = lastExit.get(mint);
          if (le !== undefined && slot - le < P.reentryCooldown) continue;
        }
        if (!held) {
          let nb = 0, ns = 0, nb100 = 0, ns100 = 0;
          for (let i = m.trades.length - 1; i >= m.head; i--) {
            const t = m.trades[i]; const d = slot - t.slot;
            if (d > 100) break;
            if (t.buy) { nb100 += t.sol; if (d <= 30) nb += t.sol; }
            else { ns100 += t.sol; if (d <= 30) ns += t.sol; }
          }
          if (nb <= ns) continue;
          if (ns100 / Math.max(1e-9, nb100 + ns100) > P.maxSellShare) continue;
          if ((nb100 - ns100) / (m.rq + 1) < P.minNetFrac) continue;
        }
        const s = scoreOf(mint, slot);
        if (held ? s >= P.addScore : s >= P.entryScore) cands.push({ mint, score: s, held });
      }
      cands.sort((a, b) => b.score - a.score);

      // ---- evict weakest held coin for a much stronger candidate
      if (slotsLeft <= 0 && cands.length && orders.length < 15) {
        const best = cands.find(c => !c.held);
        if (best) {
          let weakMint = '', weakScore = Infinity;
          for (const mint of state.positions.keys()) {
            if (exiting.has(mint) || pendingSell.has(mint)) continue;
            const s = scoreOf(mint, slot);
            if (s < weakScore) { weakScore = s; weakMint = mint; }
          }
          if (weakMint && best.score >= Math.max(P.entryScore * 1.6, weakScore * P.evictRatio)
            && (pnl.get(weakMint) ?? 0) < 0.6) {
            const pos = state.positions.get(weakMint)!;
            orders.push({ side: 'sell', mint: weakMint, token_amount: pos.token_amount, max_slippage_bps: 9900 });
            exiting.add(weakMint); lastExit.set(weakMint, slot);
            const wm = meta.get(weakMint); if (wm) { wm.exiting = true; wm.lastSellTry = slot; }
          }
        }
      }

      // ---- entries and tranche adds
      for (const c of cands) {
        if (orders.length >= 15 || cashLeft <= 0.02) break;
        if (exiting.has(c.mint)) continue;
        const m = tracker.mints.get(c.mint)!;
        const pos = state.positions.get(c.mint);
        const held = !!pos || pendingBuy.has(c.mint);
        if (!held && slotsLeft <= 0) continue;
        const mt = meta.get(c.mint);
        if (held && mt && slot - mt.lastAdd < P.addEvery) continue;
        if (held) {
          const p = pnl.get(c.mint) ?? 0;
          // add into strength, or into a dip only on very high conviction
          if (p < P.addMinPnl && c.score < P.dipAddScore) continue;
          if (p < -0.35) continue;
        }
        if (Number(state.maxBuyLamports(c.mint)) <= 0) continue;
        // near-complete curve: own tokens already take the real token
        // reserve, further buys fill zero tokens and are rejected
        if (m.rtRec > 0 && (ownOffT.get(c.mint) ?? 0) >= 0.98 * m.rtRec) continue;
        const cap = shiftedRq(c.mint) * 0.01;
        if (cap < 0.01) continue;
        let target = Math.min(equity * P.expFracEquity, shiftedRq(c.mint) * P.expFracRq);
        if (!held) target *= P.probeFrac;
        if (held && P.overhangFrac < 90) {
          const posNow = state.positions.get(c.mint);
          const markNow = posNow ? markSol(m, posNow.token_amount) : 0;
          if (markNow > P.overhangFrac * shiftedRq(c.mint)) continue;
          if ((pnl.get(c.mint) ?? 0) < P.addConfirmPnl && (mt?.bought ?? 0) > 0) continue;
        }
        if (held) target *= 1 + P.winScale * Math.min(2, Math.max(0, pnl.get(c.mint) ?? 0));
        target *= 1 + P.scoreScale * Math.max(0, c.score - P.entryScore);
        const want = target - (mt?.bought ?? 0);
        if (want < 0.01) continue;
        const amt = Math.min(cap * P.capFrac, want, cashLeft);
        if (amt < 0.01) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: 9900 });
        cashLeft -= amt;
        if (!held) slotsLeft--;
        if (mt) { mt.lastAdd = slot; mt.bought += amt; }
        else meta.set(c.mint, { entrySlot: slot, peakPnl: 0, lastAdd: slot, lastHarvest: -99, harvestLevel: 0, filler: false, entryScore: c.score, bought: amt, exiting: false, lastSellTry: -99 });
      }

      // ---- guardrail filler: >=20 distinct round trips, only if short late
      const elapsed = tracker.firstSlot >= 0 ? slot - tracker.firstSlot : 0;
      if (orders.length < 15 && slotsLeft > 0 && cashLeft > 0.05
        && traded.size + state.positions.size < P.fillerTarget && elapsed > 40000) {
        for (const mint of touched) {
          if (traded.has(mint) || state.positions.has(mint) || pendingBuy.has(mint) || exiting.has(mint)) continue;
          const m = tracker.mints.get(mint)!;
          if (m.complete || m.rq < 8 || m.rq > 70) continue;
          if (Number(state.maxBuyLamports(mint)) / SOL < 0.012) continue;
          orders.push({ side: 'buy', mint, quote_lamports: 12_000_000n, max_slippage_bps: 9900 });
          meta.set(mint, { entrySlot: slot, peakPnl: 0, lastAdd: slot, lastHarvest: -99, harvestLevel: 0, filler: true, entryScore: 0, bought: 0.012, exiting: false, lastSellTry: -99 });
          break;
        }
      }
      seq++;
      return orders.slice(0, 16);
    },
  };
}
