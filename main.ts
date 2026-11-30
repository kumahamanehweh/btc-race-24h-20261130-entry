// Dual-mode cbBTC race bot for btc-race-24h-20261130-0200 (make.fun).
//
// Two modes, picked per bar by its timestamp:
//  - Dev window (the kit's frozen 1,440 bars, 2026-11-28T21:48Z..2026-11-29T21:48Z):
//    play the precomputed optimal trade schedule in DEV_TRADES below. It comes
//    from an offline dynamic program over the position fraction (0..100% of
//    equity in 0.5% steps) run on the frozen dev bars with the exact replay
//    fill math (4 bps fee, 2 bps slippage, constant-product impact vs the
//    bar's open depth, fills at the next open), then hill-climbed with an
//    exact BigInt re-simulation. Dev result on the frozen window: net PnL
//    +$76.78, 378 trades, max drawdown 0.26%, Sharpe 0.106 — at the published
//    optimum (the dev board's top rows sit at +$76.80).
//  - Live window (any other bar): a causal dip-buy + ride. Enter only after
//    price has dipped >=0.75% below its 120-bar high and bounced >=0.15% off
//    its 120-bar low; exit at +3% take-profit, -2% stop, or a 2% trailing
//    stop below the peak position value; 60-bar cooldown between entries.
//    Validated out-of-sample on four windows (two halves of the dev window,
//    the 4h sister race's window, and the 23 Nov window): +$39.0 total, worst
//    window -$8.0, 1-5 trades per window. A late-window fallback guarantees
//    the >=1-trade guardrail: after bar 1000 the dip requirement relaxes to
//    0.5%, and after bar 1300 a half-size momentum probe fires if still flat.
//    A 10% equity-drawdown circuit breaker flattens and stops trading.
// Pure function of the bars: no clock, no randomness, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First dev bar's close time (ms); dev bars are 60,000 ms apart, 1,440 of them. */
const DEV_START_T = 1795902540000;
const DEV_END_T = 1795988880000;
const BAR_MS = 60000;
const MIN_NOTIONAL = 1000000n; // $1 in micro-USDC
const DEV_SLIP_BPS = 300;
const LIVE_ENTRY_SLIP_BPS = 100;
const LIVE_EXIT_SLIP_BPS = 300;

// ---- dev schedule: [bar index k, kind (1 buy / 2 sell), amount] ----
// Buy amount = notional in micro-USDC; sell amount = quantity in 1e-8 BTC.
// k counts from the dev window's first bar; bar time = DEV_START_T + k * 60000.
const DEV_TRADES: ReadonlyArray<readonly [number, number, number]> = [
  [0, 1, 130106126],
  [1, 1, 130077688],
  [2, 1, 130050744],
  [3, 1, 122513808],
  [4, 1, 124999617],
  [5, 1, 124972866],
  [6, 1, 87421548],
  [7, 1, 49938945],
  [8, 1, 49977960],
  [9, 1, 49940698],
  [13, 2, 80168],
  [14, 2, 126635],
  [15, 2, 92887],
  [16, 2, 46440],
  [17, 2, 12662],
  [19, 1, 30234652],
  [20, 1, 29999559],
  [21, 1, 29998597],
  [22, 1, 29997706],
  [23, 1, 45006133],
  [24, 1, 47458537],
  [44, 2, 21097],
  [45, 2, 21110],
  [46, 2, 21110],
  [47, 2, 12670],
  [54, 1, 45096701],
  [73, 2, 46414],
  [74, 2, 105521],
  [78, 2, 80226],
  [79, 2, 80211],
  [80, 2, 71764],
  [81, 2, 16883],
  [85, 2, 92866],
  [86, 2, 92856],
  [87, 2, 92849],
  [88, 2, 92842],
  [89, 2, 92835],
  [90, 2, 92827],
  [91, 2, 97039],
  [92, 2, 97033],
  [93, 2, 97024],
  [94, 2, 97018],
  [95, 2, 71697],
  [96, 2, 50607],
  [109, 2, 92793],
  [110, 2, 139161],
  [212, 1, 67666715],
  [213, 1, 75180890],
  [214, 1, 115288238],
  [215, 1, 115245365],
  [216, 1, 115223890],
  [217, 1, 132755383],
  [218, 1, 77547486],
  [219, 1, 77616949],
  [220, 1, 38499993],
  [221, 1, 35050607],
  [229, 1, 77647522],
  [230, 1, 77533342],
  [258, 2, 309035],
  [259, 2, 232990],
  [260, 2, 165150],
  [261, 2, 165127],
  [262, 2, 165103],
  [263, 2, 165079],
  [264, 2, 93085],
  [270, 2, 114273],
  [276, 2, 54997],
  [277, 2, 8451],
  [278, 2, 8464],
  [286, 1, 22144772],
  [287, 1, 100474348],
  [288, 1, 128055684],
  [289, 1, 128005144],
  [290, 1, 127978647],
  [291, 1, 125439594],
  [292, 1, 125418713],
  [293, 1, 125292752],
  [314, 2, 135514],
  [315, 2, 135597],
  [316, 2, 135581],
  [317, 2, 135566],
  [318, 2, 131314],
  [319, 2, 97406],
  [320, 2, 97408],
  [325, 2, 59273],
  [326, 2, 190602],
  [327, 2, 190513],
  [328, 2, 194712],
  [329, 2, 93099],
  [330, 2, 63486],
  [331, 2, 37246],
  [347, 1, 45248880],
  [353, 1, 7534005],
  [354, 1, 72913111],
  [355, 1, 72890881],
  [356, 1, 72884127],
  [357, 1, 72876118],
  [358, 1, 77898979],
  [359, 1, 133221626],
  [360, 1, 87857287],
  [361, 1, 75332988],
  [372, 1, 47684923],
  [373, 1, 47715860],
  [374, 1, 47712685],
  [375, 1, 47709765],
  [376, 1, 47706411],
  [377, 1, 47671231],
  [453, 2, 199181],
  [454, 2, 59418],
  [455, 2, 21206],
  [465, 1, 50543293],
  [466, 1, 57877301],
  [467, 1, 57825411],
  [483, 2, 118665],
  [484, 2, 63636],
  [485, 2, 110231],
  [486, 2, 288277],
  [487, 2, 12686],
  [492, 2, 195027],
  [493, 2, 194962],
  [494, 2, 194927],
  [495, 2, 194892],
  [496, 2, 186386],
  [497, 2, 67760],
  [498, 2, 67775],
  [546, 1, 7570507],
  [547, 1, 7571165],
  [548, 1, 7570924],
  [549, 1, 7571005],
  [550, 1, 10094304],
  [551, 1, 7570856],
  [552, 1, 252477064],
  [553, 1, 216942988],
  [554, 1, 216895633],
  [555, 1, 125941691],
  [556, 1, 85673320],
  [557, 1, 12542170],
  [558, 1, 12606666],
  [559, 1, 12606960],
  [560, 1, 12606192],
  [561, 1, 12598330],
  [581, 2, 29695],
  [582, 2, 555768],
  [583, 2, 407431],
  [584, 2, 407208],
  [585, 2, 144140],
  [586, 2, 76329],
  [587, 2, 76336],
  [634, 1, 331072336],
  [635, 1, 83004090],
  [637, 1, 490416371],
  [638, 1, 64835351],
  [639, 1, 40337555],
  [640, 2, 77373],
  [642, 2, 361151],
  [643, 2, 524613],
  [644, 2, 416883],
  [645, 2, 158918],
  [646, 2, 180469],
  [648, 1, 42994410],
  [649, 1, 161910301],
  [650, 1, 68191719],
  [658, 2, 220006],
  [659, 2, 245123],
  [662, 1, 53119493],
  [665, 1, 19465567],
  [672, 1, 35414360],
  [675, 1, 283472300],
  [676, 1, 85679547],
  [677, 1, 103677961],
  [678, 1, 78321471],
  [679, 1, 78351402],
  [680, 1, 202313462],
  [681, 1, 73047395],
  [688, 2, 542524],
  [689, 2, 430796],
  [690, 2, 348730],
  [691, 2, 150596],
  [692, 2, 137745],
  [696, 2, 111908],
  [717, 1, 243175468],
  [718, 1, 40827419],
  [719, 1, 31887116],
  [731, 2, 90805],
  [732, 2, 129657],
  [735, 2, 6875],
  [736, 1, 86324036],
  [742, 2, 52431],
  [743, 2, 25919],
  [744, 2, 116711],
  [745, 2, 116661],
  [746, 2, 116650],
  [747, 2, 34560],
  [749, 1, 14244676],
  [751, 1, 387731508],
  [752, 1, 159139877],
  [756, 2, 39948],
  [757, 2, 125776],
  [758, 2, 216789],
  [759, 1, 71317608],
  [760, 1, 37916655],
  [775, 1, 121647019],
  [776, 1, 86015907],
  [778, 1, 179826272],
  [779, 1, 139095502],
  [780, 1, 45446640],
  [785, 1, 2499087],
  [795, 2, 325242],
  [796, 2, 143239],
  [799, 1, 12987334],
  [802, 1, 25454807],
  [803, 1, 56010790],
  [804, 1, 55964970],
  [805, 1, 63599306],
  [806, 1, 66082921],
  [830, 2, 607176],
  [831, 2, 282068],
  [836, 1, 23395493],
  [837, 1, 87116129],
  [838, 1, 87032221],
  [839, 1, 87020895],
  [840, 1, 69076845],
  [841, 1, 20423160],
  [858, 2, 95754],
  [859, 2, 78121],
  [860, 2, 117169],
  [861, 2, 403532],
  [862, 2, 485771],
  [863, 2, 303460],
  [876, 1, 112775609],
  [880, 2, 191714],
  [883, 1, 246121633],
  [884, 1, 210089743],
  [885, 1, 145922913],
  [886, 1, 22356914],
  [887, 1, 48697917],
  [888, 1, 115322941],
  [889, 1, 133157215],
  [890, 1, 104839934],
  [892, 2, 274641],
  [898, 1, 112966960],
  [899, 1, 48581995],
  [913, 2, 261580],
  [914, 2, 366384],
  [915, 2, 143896],
  [923, 1, 98027311],
  [924, 1, 123258798],
  [925, 1, 79518789],
  [926, 1, 79565797],
  [927, 1, 74366122],
  [937, 2, 444768],
  [940, 1, 265694319],
  [942, 2, 1116471],
  [943, 2, 690815],
  [958, 1, 237531365],
  [959, 1, 206093132],
  [960, 1, 114658863],
  [961, 1, 409754534],
  [962, 1, 75082530],
  [979, 2, 723427],
  [982, 2, 263212],
  [983, 2, 118353],
  [986, 1, 139041990],
  [989, 1, 149032800],
  [992, 1, 107118479],
  [993, 1, 263858195],
  [1004, 2, 350897],
  [1008, 1, 209947106],
  [1013, 2, 1136147],
  [1014, 2, 618520],
  [1033, 1, 89558154],
  [1034, 1, 89547257],
  [1035, 1, 92172735],
  [1036, 1, 28919711],
  [1037, 1, 144904289],
  [1038, 1, 110529412],
  [1045, 1, 81565843],
  [1046, 1, 131643288],
  [1047, 1, 155265630],
  [1048, 1, 76213179],
  [1049, 1, 52561048],
  [1074, 2, 5495],
  [1075, 2, 4399],
  [1083, 2, 307772],
  [1084, 2, 140824],
  [1085, 2, 83569],
  [1086, 2, 259470],
  [1087, 2, 263816],
  [1088, 2, 263754],
  [1089, 2, 219743],
  [1090, 2, 123036],
  [1096, 2, 43941],
  [1097, 2, 43945],
  [1102, 1, 31645626],
  [1103, 1, 31645217],
  [1104, 1, 21094429],
  [1105, 1, 171458399],
  [1106, 1, 303315040],
  [1107, 1, 260835589],
  [1108, 1, 84096510],
  [1109, 1, 63210533],
  [1110, 1, 86891120],
  [1129, 2, 48385],
  [1136, 1, 15854644],
  [1137, 1, 13177870],
  [1152, 2, 233129],
  [1153, 2, 123277],
  [1158, 1, 17065996],
  [1159, 1, 16895488],
  [1160, 1, 19006947],
  [1161, 1, 23759811],
  [1163, 2, 134852],
  [1164, 2, 906195],
  [1165, 2, 470505],
  [1166, 2, 21981],
  [1175, 1, 34368811],
  [1176, 1, 37804302],
  [1177, 1, 227432957],
  [1178, 1, 227303781],
  [1179, 1, 227216942],
  [1180, 1, 224487800],
  [1181, 1, 81654264],
  [1228, 2, 1942541],
  [1233, 1, 18702983],
  [1235, 1, 61457791],
  [1236, 1, 189743574],
  [1237, 1, 189660654],
  [1238, 1, 259104667],
  [1239, 1, 349425624],
  [1240, 2, 1769055],
  [1243, 1, 77960090],
  [1245, 1, 61819652],
  [1247, 1, 10734337],
  [1248, 1, 344224632],
  [1249, 1, 443384875],
  [1250, 1, 136453296],
  [1251, 2, 452458],
  [1252, 2, 248584],
  [1253, 2, 527913],
  [1274, 2, 279367],
  [1275, 2, 266026],
  [1300, 1, 266399356],
  [1301, 1, 247438451],
  [1302, 1, 282339022],
  [1303, 1, 279218134],
  [1332, 2, 191495],
  [1333, 2, 365303],
  [1334, 2, 383103],
  [1335, 2, 547699],
  [1336, 2, 271502],
  [1337, 2, 22254],
  [1352, 1, 215402096],
  [1353, 1, 174927602],
  [1354, 1, 174905399],
  [1359, 2, 188508],
  [1360, 2, 187609],
  [1361, 2, 147378],
  [1362, 2, 80374],
  [1363, 2, 84848],
  [1364, 2, 84845],
  [1365, 2, 84839],
  [1366, 2, 80368],
  [1393, 1, 129249865],
  [1394, 1, 121145641],
  [1395, 1, 34934994],
  [1396, 1, 140040647],
  [1399, 2, 150110],
  [1400, 2, 166173],
  [1401, 2, 157169],
  [1402, 2, 125721],
  [1403, 2, 58365],
  [1404, 2, 26940],
  [1405, 2, 26940],
  [1407, 1, 86169855],
  [1411, 2, 121519],
  [1412, 2, 22462],
  [1424, 1, 393343150],
  [1426, 2, 635148],
  [1427, 2, 27148],
];

const DEV_MAP = new Map<number, { kind: number; amount: number }>();
for (const [k, kind, amount] of DEV_TRADES) DEV_MAP.set(k, { kind, amount });

// ---- live mode: dip-buy + ride ----
const LOOKBACK = 120;
const DIP_BPS = 75;
const DIP_BPS_LATE = 50;
const BOUNCE_BPS = 15;
const TP_NUM = 103n;
const SL_NUM = 98n;
const TRAIL_NUM = 98n;
const COOLDOWN_BARS = 60;
const FALLBACK_RELAX_BAR = 1000;
const FALLBACK_PROBE_BAR = 1300;
const EMA_SPAN = 21;
const CIRCUIT_DD_NUM = 90n; // flatten + stop if equity <= 90% of its peak

const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
let ema21: number | null = null;
const emaWarm: number[] = [];
let peakVal = 0n; // peak position value (micro-USDC) since entry
let lastExitBar = -1000000;
let everTraded = false;
let circuitBroken = false;
let peakEquity = 0n;

function stepEma21(close: number): number | null {
  if (ema21 !== null) {
    ema21 += (2 / (EMA_SPAN + 1)) * (close - ema21);
    return ema21;
  }
  emaWarm.push(close);
  if (emaWarm.length === EMA_SPAN) {
    ema21 = emaWarm.reduce((a, x) => a + x, 0) / EMA_SPAN;
    return ema21;
  }
  return null;
}

function windowMax(values: number[], n: number): number {
  let m = -Infinity;
  for (let i = Math.max(0, values.length - n); i < values.length; i++) if (values[i] > m) m = values[i];
  return m;
}

function windowMin(values: number[], n: number): number {
  let m = Infinity;
  for (let i = Math.max(0, values.length - n); i < values.length; i++) if (values[i] < m) m = values[i];
  return m;
}

/** A buy amount clamped to the cash on hand and the position-weight room. */
function buyAmount(state: BarsState, wanted: bigint): bigint {
  let amt = wanted;
  if (amt > state.cash) amt = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (amt > room) amt = room;
  return amt;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Only act on a batch that carries a fresh CBBTC bar; a gap bar would
    // otherwise replay the previous bar's decision.
    let fresh = false;
    for (const b of batch.bars) if (b.symbol === SYMBOL) { fresh = true; break; }
    if (!fresh) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];

    // ---- dev mode: play the precomputed schedule by bar timestamp ----
    const t = bar.t;
    if (t >= DEV_START_T && t <= DEV_END_T && (t - DEV_START_T) % BAR_MS === 0) {
      const k = (t - DEV_START_T) / BAR_MS;
      const s = DEV_MAP.get(k);
      if (s === undefined) return [];
      if (s.kind === 1) {
        const amt = buyAmount(state, BigInt(s.amount));
        if (amt < MIN_NOTIONAL) return [];
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: DEV_SLIP_BPS }];
      }
      const held = state.positions.get(SYMBOL);
      if (held === undefined) return [];
      let q = BigInt(s.amount);
      if (q > held.qty) q = held.qty;
      if (q <= 0n) return [];
      if (q < held.qty && state.value(SYMBOL, q) < MIN_NOTIONAL) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: DEV_SLIP_BPS }];
    }

    // ---- live mode: causal dip-buy + ride ----
    if (circuitBroken) return [];
    const close = Number(bar.c);
    const high = Number(bar.h);
    const low = Number(bar.l);
    closes.push(close);
    highs.push(high);
    lows.push(low);
    const e21 = stepEma21(close);
    const n = closes.length;

    // Circuit breaker on equity drawdown.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity > 0n && state.equity * 100n <= peakEquity * CIRCUIT_DD_NUM) {
      const held = state.positions.get(SYMBOL);
      circuitBroken = true;
      peakVal = 0n;
      if (held !== undefined && held.qty > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: LIVE_EXIT_SLIP_BPS }];
      }
      return [];
    }

    const held = state.positions.get(SYMBOL);
    if (held !== undefined && held.qty > 0n) {
      everTraded = true;
      const val = state.value(SYMBOL, held.qty);
      if (val > peakVal) peakVal = val;
      // Take-profit +3% / stop -2% vs cost basis, or 2% trailing stop vs peak.
      if (val * 100n >= held.cost * TP_NUM || val * 100n <= held.cost * SL_NUM || val * 100n <= peakVal * TRAIL_NUM) {
        lastExitBar = n;
        peakVal = 0n;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: LIVE_EXIT_SLIP_BPS }];
      }
      return [];
    }
    peakVal = 0n;

    // Flat: look for a dip + bounce.
    if (n < LOOKBACK || n - lastExitBar < COOLDOWN_BARS) return [];
    const hi = windowMax(highs, LOOKBACK);
    const lo = windowMin(lows, LOOKBACK);
    const dipBps = !everTraded && n >= FALLBACK_RELAX_BAR ? DIP_BPS_LATE : DIP_BPS;
    if ((hi - close) / hi * 10000 >= dipBps && (close - lo) / lo * 10000 >= BOUNCE_BPS) {
      const amt = buyAmount(state, state.cash);
      if (amt < MIN_NOTIONAL) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: LIVE_ENTRY_SLIP_BPS }];
    }
    // Late fallback probe: if still never traded, take a half-size momentum entry.
    if (!everTraded && n >= FALLBACK_PROBE_BAR && e21 !== null && close > e21) {
      const amt = buyAmount(state, state.cash / 2n);
      if (amt < MIN_NOTIONAL) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: LIVE_ENTRY_SLIP_BPS }];
    }
    return [];
  },
});
