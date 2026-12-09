'use strict';
// Pipwise Market Structure engine, WS7.1 DEVELOPMENT COPY (not integrated into the Pipwise project, not deployed).
// Pure: no require, no clock, no randomness, no I/O. It reads closed candles and returns structural FACTS only.
// It never produces BUY, SELL or WAIT. Specification: WS7.1 v3.6 (NOT APPROVED for integration; gates G-ALIGN, G1, G1b, G2, G3 still open).
//
// PROVISIONAL ASSUMPTIONS (do not depend on timestamp evidence being final):
//  - Grid (G-ALIGN open): intraday candle open times are assumed to be multiples of the timeframe length in UTC. Real 1h/4h alignment is UNKNOWN.
//  - k for 1day, 1week, 1month is a PROVISIONAL placeholder (2). Those calendar specs exist for synthetic tests only (stage S1).
//  - staleGraceMs 15000 is a provisional default; its production suitability is UNKNOWN.

const ENGINE_VERSION = 'structure-1.0.0';
const MAX_CANDLES = 20000, CONFIRM = 2, DAY = 86400000, ITEM_CAP = 50, MISSING_CAP = 100000, FRESH_STEPS = 5000, FRESH_MISSING_CAP = 1000;

const TEXT = Object.freeze({
  errors: Object.freeze({
    off_grid: 'Candle times are not on the expected candle boundaries.',
    duplicate: 'Two candles have the same time.',
    out_of_order: 'Candle times are not in increasing order.',
    malformed: 'A candle has missing or inconsistent price values.',
    forming_candle: 'A candle that is still forming was supplied.',
    unsupported_timeframe: 'This timeframe is not supported.',
    too_many_candles: 'Too many candles were supplied.',
    data_unavailable: 'Price data is not available right now.',
    audit_mismatch: 'The candle checks disagreed, so no analysis was produced.',
    as_of_invalid: 'The decision time is not valid or moves backwards.',
    option_invalid: 'This setting cannot be changed in this version.',
  }),
});

class StructureInputError extends Error {
  constructor(code, detail) { super(TEXT.errors[code]); this.name = 'StructureInputError'; this.code = code; this.detail = detail || {}; }
}
function defineError(name, code) { return class extends StructureInputError { constructor(detail) { super(code, detail); this.name = name; } }; }
const UnsupportedTimeframe = defineError('UnsupportedTimeframe', 'unsupported_timeframe');
const OffGridTimestamp = defineError('OffGridTimestamp', 'off_grid');
const DuplicateTimestamp = defineError('DuplicateTimestamp', 'duplicate');
const OutOfOrder = defineError('OutOfOrder', 'out_of_order');
const FormingCandle = defineError('FormingCandle', 'forming_candle');
const MalformedCandle = defineError('MalformedCandle', 'malformed');
const TooManyCandles = defineError('TooManyCandles', 'too_many_candles');
const InvalidAsOf = defineError('InvalidAsOf', 'as_of_invalid');
const InvalidOption = defineError('InvalidOption', 'option_invalid');

const num = x => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const mod = (a, b) => ((a % b) + b) % b;

// ---- pure integer calendar arithmetic (no Date object); Howard Hinnant's civil-date algorithms
function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400), yoe = y - era * 400, doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
function civilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097), doe = z - era * 146097, yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100)), mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1, m = mp + (mp < 10 ? 3 : -9);
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}
const weekdayOf = days => mod(days + 3, 7); // Monday = 0; 1970-01-01 was a Thursday

// ---- timeframe specs
function fixedSpec(id, k, len) {
  return Object.freeze({ id, k, kind: 'fixed', lengthMs: len, isOpenTime: t => mod(t, len) === 0, closeOf: t => t + len, nextOpen: t => t + len, floorOpen: t => Math.floor(t / len) * len, prevOpen: t => t - len });
}
const daySpec = Object.freeze({ id: '1day', k: 2, kind: 'calendar', isOpenTime: t => mod(t, DAY) === 0, closeOf: t => t + DAY, nextOpen: t => t + DAY, floorOpen: t => Math.floor(t / DAY) * DAY, prevOpen: t => t - DAY });
const weekSpec = Object.freeze({
  id: '1week', k: 2, kind: 'calendar', isOpenTime: t => mod(t, DAY) === 0 && weekdayOf(t / DAY) === 0, closeOf: t => t + 7 * DAY, nextOpen: t => t + 7 * DAY,
  floorOpen: t => { const d = Math.floor(t / DAY); return (d - weekdayOf(d)) * DAY; }, prevOpen: t => t - 7 * DAY,
});
const monthStart = (y, m) => daysFromCivil(y, m, 1) * DAY;
const monthSpec = Object.freeze({
  id: '1month', k: 2, kind: 'calendar', isOpenTime: t => mod(t, DAY) === 0 && civilFromDays(t / DAY).d === 1,
  closeOf: t => { const c = civilFromDays(Math.floor(t / DAY)); return c.m === 12 ? monthStart(c.y + 1, 1) : monthStart(c.y, c.m + 1); },
  nextOpen: t => monthSpec.closeOf(t),
  floorOpen: t => { const c = civilFromDays(Math.floor(t / DAY)); return monthStart(c.y, c.m); },
  prevOpen: t => { const c = civilFromDays(Math.floor(t / DAY)); return c.m === 1 ? monthStart(c.y - 1, 12) : monthStart(c.y, c.m - 1); },
});
const SPECS = Object.freeze({ '15min': fixedSpec('15min', 3, 900000), '1h': fixedSpec('1h', 2, 3600000), '4h': fixedSpec('4h', 2, 14400000), '1day': daySpec, '1week': weekSpec, '1month': monthSpec });
const BUILTIN = new Set(Object.keys(SPECS).map(key => SPECS[key]));

function resolveSpec(tf) {
  if (typeof tf === 'string') { if (Object.prototype.hasOwnProperty.call(SPECS, tf)) return SPECS[tf]; throw new UnsupportedTimeframe({}); }
  if (tf !== null && typeof tf === 'object' && typeof tf.id === 'string' && Number.isInteger(tf.k) && tf.k >= 1 && tf.k <= 10 && ['isOpenTime', 'closeOf', 'nextOpen'].every(f => typeof tf[f] === 'function')) return tf; // injected by the caller; validated again on every candle
  throw new UnsupportedTimeframe({});
}

const DEFAULT_PARAMS = Object.freeze({ k: Object.freeze({ '15min': 3, '1h': 2, '4h': 2, '1day': 2, '1week': 2, '1month': 2 }), m: CONFIRM, protectedLow: 'before_hh', gridOffsetMs: 0, staleGraceMs: 15000 });

function checkKeys(obj, allowed) { for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new InvalidOption({}); }
function normParams(spec, params, topOffset) {
  const p = params === undefined ? {} : params;
  if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new InvalidOption({});
  checkKeys(p, ['k', 'm', 'protectedLow', 'gridOffsetMs']);
  const k = p.k === undefined ? spec.k : p.k; if (k !== 2 && k !== 3) throw new InvalidOption({});
  if (p.m !== undefined && p.m !== CONFIRM) throw new InvalidOption({});
  const pl = p.protectedLow === undefined ? 'before_hh' : p.protectedLow; if (pl !== 'before_hh' && pl !== 'latest_hl') throw new InvalidOption({});
  for (const g of [topOffset, p.gridOffsetMs]) { if (g === undefined) continue; if (!(BUILTIN.has(spec) && spec.kind === 'fixed') || g !== 0) throw new InvalidOption({}); } // reserved: only an explicit 0 on a fixed spec
  return Object.freeze({ k, m: CONFIRM, protectedLow: pl, gridOffsetMs: 0 });
}
function gapFn(f) { if (f === undefined) return () => false; if (typeof f !== 'function') throw new InvalidOption({}); return f; }

// ---- freshness (stale rule 5.11): stale exactly when the last closed candle is older than the latest candle that should have closed by D - grace
function freshness(tf, o) {
  const spec = resolveSpec(tf);
  if (typeof spec.floorOpen !== 'function' || typeof spec.prevOpen !== 'function') throw new InvalidOption({});
  if (o === null || typeof o !== 'object') throw new InvalidOption({});
  const last = o.lastClosedOpenT === undefined ? null : o.lastClosedOpenT, D = o.decisionT, G = o.graceMs === undefined ? DEFAULT_PARAMS.staleGraceMs : o.graceMs;
  const expectedFn = o.candleExpected === undefined ? () => true : o.candleExpected;
  if (!Number.isSafeInteger(D) || D < 0) throw new InvalidAsOf({});
  if (!Number.isSafeInteger(G) || G < 0 || typeof expectedFn !== 'function' || (last !== null && !Number.isSafeInteger(last))) throw new InvalidOption({});
  const limit = D - G; let open = spec.floorOpen(limit), guard = 0;
  while (spec.closeOf(open) > limit && guard++ < 5) open = spec.prevOpen(open);
  let steps = 0;
  while (!expectedFn(open)) { open = spec.prevOpen(open); if (++steps > FRESH_STEPS) return { stale: true, lastClosedOpenT: last, expectedLastOpenT: null, missingCandles: null, graceMs: G }; }
  const stale = last === null || last < open;
  let missing = 0, x = open, walked = 0;
  if (stale) while ((last === null || x > last) && missing < FRESH_MISSING_CAP && walked++ < FRESH_STEPS + FRESH_MISSING_CAP) { if (expectedFn(x)) missing++; x = spec.prevOpen(x); }
  return { stale, lastClosedOpenT: last, expectedLastOpenT: open, missingCandles: stale ? missing : 0, graceMs: G };
}

// ---- the tracker: forward-only, one candle at a time
function buildTracker(spec, params, isExpectedGap) {
  const k = params.k, builtin = BUILTIN.has(spec);
  const candles = [], times = new Set(), segOf = [], trendAt = [], swings = [], attempts = [], warnings = [], segments = [{ id: 0, startIdx: 0 }];
  let lastT = null, lastAsOf = null, segId = 0, segStart = 0, curHighs = [], curLows = [];

  function validate(candle, asOfT) { // every check runs BEFORE any state changes (atomic)
    const n = candles.length;
    if (!Number.isSafeInteger(asOfT) || asOfT < 0 || (lastAsOf !== null && asOfT < lastAsOf)) throw new InvalidAsOf({ asOfT: num(asOfT), previousAsOfT: lastAsOf });
    if (candle === null || typeof candle !== 'object' || Array.isArray(candle)) throw new MalformedCandle({ atIdx: n });
    const t = candle.t, o = candle.o, h = candle.h, l = candle.l, c = candle.c;
    if (![t, o, h, l, c].every(x => typeof x === 'number' && Number.isFinite(x)) || !(h >= Math.max(o, c, l)) || !(l <= Math.min(o, c, h))) throw new MalformedCandle({ atIdx: n, t: num(t) });
    if (!Number.isSafeInteger(t) || !spec.isOpenTime(t)) throw new OffGridTimestamp({ atIdx: n, t });
    if (times.has(t)) throw new DuplicateTimestamp({ atIdx: n, t });
    if (lastT !== null && t < lastT) throw new OutOfOrder({ atIdx: n, t, previousT: lastT });
    const close = spec.closeOf(t);
    if (!(Number.isFinite(close) && close > t)) throw new InvalidOption({ atIdx: n, t });
    if (!builtin && lastT !== null && spec.closeOf(lastT) > t) throw new OffGridTimestamp({ atIdx: n, t });
    if (close > asOfT) throw new FormingCandle({ atIdx: n, t, asOfT });
    if (n >= MAX_CANDLES) throw new TooManyCandles({ count: n });
    return { t, o, h, l, c };
  }

  function push(candle, asOfT) {
    const c = validate(candle, asOfT), j = candles.length, newSwings = [], resolved = [], created = [], pend = [];
    // step 0: gap check and segment break
    if (j > 0 && c.t !== spec.nextOpen(lastT) && !isExpectedGap(lastT, c.t)) {
      let missing = 0, x = spec.nextOpen(lastT); while (x < c.t && missing < MISSING_CAP) { missing++; x = spec.nextOpen(x); }
      warnings.push({ type: 'missing_candle', afterIdx: j - 1, atIdx: j, missing });
      segId++; segStart = j; segments.push({ id: segId, startIdx: j }); curHighs = []; curLows = [];
      for (const a of attempts) if (a.life.state === 'provisional') { settle(a, 'invalidated', j, c.t, 'data_gap'); a.life.trendAtResolution = 'unclear'; a.life.contextChanged = a.det.trendAtDetection !== 'unclear'; resolved.push(a.det.id); }
    }
    candles.push(c); times.add(c.t); segOf.push(segId); lastT = c.t;
    // step 1: resolve active attempts against their frozen levels (never on the detection candle)
    for (const a of attempts) {
      if (a.life.state !== 'provisional' || a.det.detectedIdx >= j) continue;
      const hold = a.det.dir === 'up' ? c.c > a.det.ref.price : c.c < a.det.ref.price;
      if (!hold) settle(a, 'invalidated', j, c.t, 'reversal');
      else if (++a.holds === CONFIRM) settle(a, 'confirmed', j, c.t, null);
      else continue;
      pend.push(a); resolved.push(a.det.id);
    }
    // step 2: the swing whose k-th later candle has just closed
    const s = j - k;
    if (s >= 0 && s - k >= segStart) {
      let hi = true, lo = true;
      for (let q = s - k; q <= j; q++) { if (q === s) continue; if (!(candles[q].h < candles[s].h)) hi = false; if (!(candles[q].l > candles[s].l)) lo = false; }
      const add = (type, price) => {
        const list = type === 'high' ? curHighs : curLows, prev = list.length ? list[list.length - 1] : null;
        let label = null, relation = null;
        if (prev) { if (price === prev.price) relation = 'equal'; else if (type === 'high') label = price > prev.price ? 'HH' : 'LH'; else label = price > prev.price ? 'HL' : 'LL'; }
        const rec = Object.freeze({ id: type + ':' + s + ':' + segId, type, eventIdx: s, eventT: candles[s].t, detectedIdx: j, detectedT: c.t, availableIdx: j, availableT: c.t, availableAt: spec.closeOf(c.t), price, label, relation, segmentId: segId, state: 'confirmed' });
        swings.push(rec); list.push(rec); newSwings.push(rec.id);
      };
      if (hi) add('high', candles[s].h);
      if (lo) add('low', candles[s].l);
    }
    // step 3: trend, then the context facts for attempts resolved on this candle
    let trend = 'unclear';
    if (curHighs.length >= 2 && curLows.length >= 2) {
      const h1 = curHighs[curHighs.length - 2].price, h2 = curHighs[curHighs.length - 1].price, l1 = curLows[curLows.length - 2].price, l2 = curLows[curLows.length - 1].price;
      trend = h2 > h1 && l2 > l1 ? 'bullish' : h2 < h1 && l2 < l1 ? 'bearish' : 'range';
    }
    const before = j > 0 && segOf[j - 1] === segId ? trendAt[j - 1] : null;
    trendAt.push({ trend, sinceIdx: trend === 'unclear' ? null : before && before.trend === trend ? before.sinceIdx : j });
    for (const a of pend) { a.life.trendAtResolution = trend; a.life.contextChanged = trend !== a.det.trendAtDetection; }
    // step 4: new attempts (only while the trend is directional)
    if (trend === 'bullish' || trend === 'bearish') {
      const up = trend === 'bullish', create = (kind, dir, ref) => {
        if (attempts.some(a => a.det.kind === kind && a.det.dir === dir && a.det.ref.swingId === ref.id && a.life.state !== 'invalidated')) return;
        const seq = attempts.filter(a => a.det.kind === kind && a.det.dir === dir && a.det.ref.swingId === ref.id).length + 1;
        const det = Object.freeze({ id: kind + ':' + dir + ':' + ref.eventIdx + ':' + seq, kind, dir, attemptSeq: seq, eventIdx: j, eventT: c.t, detectedIdx: j, detectedT: c.t, segmentId: segId,
          ref: Object.freeze({ swingId: ref.id, swingIdx: ref.eventIdx, price: ref.price }), windowEndIdx: j + CONFIRM, trendAtDetection: trend, params: Object.freeze({ m: CONFIRM, protectedLow: params.protectedLow }) });
        attempts.push({ det, holds: 0, life: { state: 'provisional', history: [{ idx: j, state: 'provisional', reason: null }], availableIdx: null, availableT: null, availableAt: null, invalidatedIdx: null, invalidatedT: null, invalidationReason: null, trendAtResolution: null, contextChanged: null } });
        created.push(det.id);
      };
      const bos = up ? curHighs[curHighs.length - 1] : curLows[curLows.length - 1];
      if (up ? c.c > bos.price : c.c < bos.price) create('bos', up ? 'up' : 'down', bos);
      let P;
      if (up) { if (params.protectedLow === 'before_hh') { const hh = curHighs[curHighs.length - 1]; for (let q = curLows.length - 1; q >= 0; q--) if (curLows[q].eventIdx < hh.eventIdx) { P = curLows[q]; break; } } else { for (let q = curLows.length - 1; q >= 0; q--) if (curLows[q].label === 'HL') { P = curLows[q]; break; } } }
      else { if (params.protectedLow === 'before_hh') { const ll = curLows[curLows.length - 1]; for (let q = curHighs.length - 1; q >= 0; q--) if (curHighs[q].eventIdx < ll.eventIdx) { P = curHighs[q]; break; } } else { for (let q = curHighs.length - 1; q >= 0; q--) if (curHighs[q].label === 'LH') { P = curHighs[q]; break; } } }
      if (P && (up ? c.c < P.price : c.c > P.price)) create('choch', up ? 'down' : 'up', P);
    }
    lastAsOf = asOfT; // written only after the whole push succeeded
    return { idx: j, newSwings, resolvedEvents: resolved, newEvents: created };
  }

  function settle(a, state, j, t, reason) { // write-once lifecycle
    if (a.life.state !== 'provisional') throw new Error('internal: attempt already resolved');
    a.life.state = state;
    if (state === 'confirmed') { a.life.availableIdx = j; a.life.availableT = t; a.life.availableAt = spec.closeOf(t); }
    else { a.life.invalidatedIdx = j; a.life.invalidatedT = t; a.life.invalidationReason = reason; }
    a.life.history.push({ idx: j, state, reason });
  }
  const snapshot = a => ({
    id: a.det.id, kind: a.det.kind, dir: a.det.dir, attemptSeq: a.det.attemptSeq, state: a.life.state,
    eventIdx: a.det.eventIdx, eventT: a.det.eventT, detectedIdx: a.det.detectedIdx, detectedT: a.det.detectedT,
    availableIdx: a.life.availableIdx, availableT: a.life.availableT, availableAt: a.life.availableAt,
    invalidatedIdx: a.life.invalidatedIdx, invalidatedT: a.life.invalidatedT, invalidationReason: a.life.invalidationReason,
    segmentId: a.det.segmentId, ref: { swingId: a.det.ref.swingId, swingIdx: a.det.ref.swingIdx, price: a.det.ref.price }, windowEndIdx: a.det.windowEndIdx,
    trendAtDetection: a.det.trendAtDetection, trendAtResolution: a.life.trendAtResolution, contextChanged: a.life.contextChanged,
    params: { m: a.det.params.m, protectedLow: a.det.params.protectedLow }, history: a.life.history.map(h => ({ idx: h.idx, state: h.state, reason: h.reason })),
  });

  function result(extra) {
    const e = extra || {}, count = candles.length;
    const warns = warnings.map(w => ({ type: w.type, afterIdx: w.afterIdx, atIdx: w.atIdx, missing: w.missing }));
    const last = count ? trendAt[count - 1].trend : 'unclear';
    if (last === 'unclear' && (curHighs.length < 2 || curLows.length < 2)) warns.push({ type: 'insufficient_history', afterIdx: count - 1, atIdx: count - 1, missing: Math.max(0, 2 * k + 1 - count) });
    const decisionT = e.asOfT !== undefined ? e.asOfT : lastAsOf;
    const canFresh = decisionT !== null && typeof spec.floorOpen === 'function' && typeof spec.prevOpen === 'function';
    return {
      meta: {
        engineVersion: ENGINE_VERSION, tf: spec.id, params: { k, m: CONFIRM, protectedLow: params.protectedLow, gridOffsetMs: 0 },
        candleRange: { firstT: count ? candles[0].t : null, lastT: count ? lastT : null, count },
        segments: count ? segments.map((sg, ix) => ({ id: sg.id, startIdx: sg.startIdx, endIdx: ix + 1 < segments.length ? segments[ix + 1].startIdx - 1 : count - 1 })) : [],
        warnings: warns,
        freshness: canFresh ? freshness(spec, { lastClosedOpenT: count ? lastT : null, decisionT, graceMs: e.graceMs, candleExpected: e.candleExpected }) : null,
      },
      swings: swings.map(sw => ({ ...sw })), events: attempts.map(snapshot),
      timeline: candles.map((c, ix) => ({ t: c.t, trend: trendAt[ix].trend, trendSinceIdx: trendAt[ix].sinceIdx, segmentId: segOf[ix] })),
    };
  }
  const tracker = { push, result, size: () => candles.length };
  tracker.viewAt = i => viewAt(result(), i);
  tracker.analysisViewAt = (i, f) => analysisViewAt(result(), i, f);
  return tracker;
}

function createTracker(options) {
  const o = options === undefined ? {} : options;
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new InvalidOption({});
  checkKeys(o, ['tf', 'isExpectedGap', 'params', 'gridOffsetMs']);
  const spec = resolveSpec(o.tf);
  return buildTracker(spec, normParams(spec, o.params, o.gridOffsetMs), gapFn(o.isExpectedGap));
}

function analyze(candles, options) {
  const o = options;
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new InvalidOption({});
  checkKeys(o, ['tf', 'asOfT', 'isExpectedGap', 'params', 'gridOffsetMs', 'graceMs', 'candleExpected']);
  const spec = resolveSpec(o.tf), params = normParams(spec, o.params, o.gridOffsetMs), gap = gapFn(o.isExpectedGap);
  if (!Number.isSafeInteger(o.asOfT) || o.asOfT < 0) throw new InvalidAsOf({ asOfT: num(o.asOfT) });
  if (!Array.isArray(candles)) throw new MalformedCandle({});
  if (candles.length > MAX_CANDLES) throw new TooManyCandles({ count: candles.length });
  const tr = buildTracker(spec, params, gap);
  for (let i = 0; i < candles.length; i++) {
    try { tr.push(candles[i], o.asOfT); } catch (e) { if (e && e.detail) e.detail = Object.assign({}, e.detail, { index: i }); throw e; }
  }
  return tr.result({ asOfT: o.asOfT, graceMs: o.graceMs, candleExpected: o.candleExpected });
}

// ---- views: "as of" index i, rebuilt from the final result so history is never rewritten
function asOfEvent(rec, i) {
  if (rec.detectedIdx > i) return null;
  const resolvedIdx = rec.state === 'confirmed' ? rec.availableIdx : rec.state === 'invalidated' ? rec.invalidatedIdx : null;
  const done = resolvedIdx !== null && resolvedIdx <= i, state = done ? rec.state : 'provisional', conf = state === 'confirmed', inv = state === 'invalidated';
  return {
    id: rec.id, kind: rec.kind, dir: rec.dir, attemptSeq: rec.attemptSeq, state,
    eventIdx: rec.eventIdx, eventT: rec.eventT, detectedIdx: rec.detectedIdx, detectedT: rec.detectedT,
    availableIdx: conf ? rec.availableIdx : null, availableT: conf ? rec.availableT : null, availableAt: conf ? rec.availableAt : null,
    invalidatedIdx: inv ? rec.invalidatedIdx : null, invalidatedT: inv ? rec.invalidatedT : null, invalidationReason: inv ? rec.invalidationReason : null,
    segmentId: rec.segmentId, ref: { swingId: rec.ref.swingId, swingIdx: rec.ref.swingIdx, price: rec.ref.price }, windowEndIdx: rec.windowEndIdx,
    trendAtDetection: rec.trendAtDetection, trendAtResolution: done ? rec.trendAtResolution : null, contextChanged: done ? rec.contextChanged : null,
    params: { m: rec.params.m, protectedLow: rec.params.protectedLow }, history: rec.history.filter(h => h.idx <= i).map(h => ({ idx: h.idx, state: h.state, reason: h.reason })),
  };
}
function buildView(result, i, flags) {
  if (!result || !Array.isArray(result.timeline) || !Number.isInteger(i) || i < 0 || i >= result.timeline.length) throw new RangeError('index out of range');
  const tl = result.timeline[i];
  return {
    asOfIdx: i, asOfT: tl.t, trend: tl.trend, trendSinceIdx: tl.trendSinceIdx, trendSinceT: tl.trendSinceIdx === null ? null : result.timeline[tl.trendSinceIdx].t,
    swings: result.swings.filter(s => s.availableIdx <= i).map(s => ({ ...s, inCurrentSegment: s.segmentId === tl.segmentId })),
    events: result.events.map(e => asOfEvent(e, i)).filter(e => e && (e.state === 'confirmed' || (flags.provisional && e.state === 'provisional') || (flags.invalidated && e.state === 'invalidated'))),
  };
}
const viewAt = (result, i) => buildView(result, i, { provisional: false, invalidated: false }); // strategy-facing: confirmed items only
const analysisViewAt = (result, i, flags) => buildView(result, i, { provisional: !!(flags && flags.provisional), invalidated: !!(flags && flags.invalidated) });

// ---- audit: records what happened to every raw candle; it never decides what is analysed (5.9)
function auditCandles(raw, tf, asOfT) {
  const spec = resolveSpec(tf);
  if (!Array.isArray(raw)) throw new MalformedCandle({});
  if (!Number.isSafeInteger(asOfT) || asOfT < 0) throw new InvalidAsOf({ asOfT: num(asOfT) });
  const byReason = { non_finite: 0, ohlc_inconsistent: 0, duplicate_timestamp: 0, out_of_order: 0 }, exItems = [], kept = [], keptTimes = new Set();
  let lastT = -Infinity, exCount = 0;
  const exclude = (index, t, reason) => { exCount++; byReason[reason]++; if (exItems.length < ITEM_CAP) exItems.push({ rawIndex: index, t: num(t), reason }); };
  raw.forEach((cd, index) => {
    if (cd === null || typeof cd !== 'object') return exclude(index, null, 'non_finite');
    const t = cd.t, o = cd.o, h = cd.h, l = cd.l, c = cd.c;
    if (![t, o, h, l, c].every(x => typeof x === 'number' && Number.isFinite(x))) return exclude(index, t, 'non_finite');
    if (!(h >= Math.max(o, c, l)) || !(l <= Math.min(o, c, h))) return exclude(index, t, 'ohlc_inconsistent');
    if (keptTimes.has(t)) return exclude(index, t, 'duplicate_timestamp');
    if (t <= lastT) return exclude(index, t, 'out_of_order');
    keptTimes.add(t); lastT = t; kept.push({ index, t });
  });
  const fItems = [], keptRawIndex = []; let fCount = 0;
  for (const k of kept) { if (spec.closeOf(k.t) > asOfT) { fCount++; if (fItems.length < ITEM_CAP) fItems.push({ rawIndex: k.index, t: k.t, reason: 'forming' }); } else keptRawIndex.push(k.index); }
  return {
    rawCount: raw.length, analysedCount: keptRawIndex.length,
    excluded: { count: exCount, byReason, items: exItems, truncated: exCount > exItems.length },
    forming: { count: fCount, items: fItems, truncated: fCount > fItems.length }, keptRawIndex,
  };
}

module.exports = { analyze, viewAt, analysisViewAt, createTracker, auditCandles, freshness, DEFAULT_PARAMS, ENGINE_VERSION, TEXT, StructureInputError, UnsupportedTimeframe, OffGridTimestamp, DuplicateTimestamp, OutOfOrder, FormingCandle, MalformedCandle, TooManyCandles, InvalidAsOf, InvalidOption };
