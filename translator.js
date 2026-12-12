'use strict';
// WS7.3a: plain-English strategy translator, deterministic core.
// It reads a description and builds rules ONLY from a fixed vocabulary that rules.js supports. Anything it does not understand, cannot represent exactly, or finds ambiguous becomes a
// QUESTION or a BLOCKER. It never invents a rule, never saves anything, never approves anything and has no I/O, clock or randomness. Its output is checked by the project's own validators.
const R = require('./rules');
const VERSION = 'translator-0.1.0', MAX_TEXT = 4000, MAXC = R.MAX_CONDS;

// ---------- vocabulary (single source of truth; test/translator.test.js compares it with rules.js so the two cannot drift apart)
const OPERANDS_TRANSLATED = ['close', 'ema', 'rsi', 'adx', 'hh', 'll', 'bbU', 'bbL', 'num', 'sTrend', 'sSwingH', 'sSwingL', 'sBos', 'sChoch'], OPERANDS_NOT_TRANSLATED = [];
const UNSUPPORTED = [ // concepts rules.js cannot express: each becomes a question, never a guess
  ['MACD', /\bmacd\b/], ['Stochastic', /\bstochastics?\b/], ['Ichimoku', /\bichimoku\b|\bcloud\b/], ['CCI', /\bcci\b/], ['Williams %R', /\bwilliams\b/], ['volume', /\bvolume\b|\bobv\b|\bvwap\b/], ['ATR as a condition', /\batr\b/],
  ['Fibonacci levels', /\bfib(?:onacci)?\b/], ['pivot points', /\bpivots?\b/], ['support or resistance levels', /\bsupport\b|\bresistance\b/], ['trend lines or channels', /\btrend ?lines?\b|\bchannels?\b/],
  ['candlestick patterns', /\b(?:engulfing|doji|hammer|pin ?bar|shooting star|inside bar|morning star|evening star|candlesticks?|wicks?|shadows?)\b/], ['order blocks', /\border blocks?\b/], ['fair value gaps', /\bfair value gaps?\b|\bfvg\b|\bimbalances?\b/],
  ['liquidity or sweeps', /\bliquidity\b|\bsweeps?\b|\bstop hunts?\b/], ['supply and demand zones', /\bsupply\b|\bdemand\b/], ['trading sessions or times of day', /\b(?:london|new york|asian|tokyo|sydney)\b|\bsessions?\b|\b\d{1,2}(?::\d\d)? ?(?:am|pm)\b|\b(?:monday|tuesday|wednesday|thursday|friday)\b/],
  ['news events', /\bnews\b|\bnfp\b|\bcpi\b|\bfomc\b/], ['volatility conditions', /\bvolatil\w*/], ['judgements such as strong, weak or momentum', /\b(?:strong|strongly|weak|weakly|momentum|looks?)\b/], ['a pattern that depends on earlier candles ("after", "before", "N candles ago")', /\b(?:after|before|ago|previous(?:ly)?|earlier|sequence)\b/],
];
const LIMITATIONS = [ // things a strategy cannot set in Pipwise: the user must acknowledge they will not be part of it
  ['risk', /\bstop[- ]?loss\b|\bstops?\b|\bsl\b|\btake[- ]?profit\b|\btp\b|\brisk[- ]?(?:to[- ])?reward\b|\brr\b|\btargets?\b|\btrailing\b|\bbreak ?even\b|\bpips?\b/, 'Pipwise gives every strategy the same stop (1.5 x ATR) and target (2R). A strategy cannot set its own.'],
  ['timeframe', /\b\d+\s?(?:min|mins|minutes?|hours?|hrs?)\b|\b(?:4h|1h|15m|h1|h4|m15|m5|hourly|daily|weekly|monthly)\b|\btime ?frames?\b/, 'Pipwise tests every strategy on every supported timeframe. A strategy cannot be tied to one.'],
  ['pair', /\b(?:eur\/?usd|gbp\/?usd|usd\/?jpy|gbp\/?jpy|xau\/?usd|gold)\b|\bcurrency pairs?\b|\bsymbols?\b|\bpairs?\b/, 'Pipwise tests every strategy on every supported pair. A strategy cannot be tied to one.'],
];
const FILLER = new Set('when whenever if then once wait waits waiting for the a an is are was be been being still that to must should will would shall remain remains stays stay confirm confirms ensure make sure also all conditions condition satisfied met enter entry entries trade trades take market structure making forming printing continue continues keeps keep of on in at by with it its this these those only just now yet again we i you my our strategy rule rules check have has had as so both can could may candle candles bars price prices there latest confirmed current currently appear appears happened occurred'.split(' '));

// ---------- text building blocks
const TOKEN = String.raw`[\uE000-\uF8FF]`, NUM = String.raw`(-?\d+(?:\.\d+)?)`;
const GE = String.raw`(?:greater than or equal to|at least|no less than|not below|not lower than|>=)`, LE = String.raw`(?:less than or equal to|at most|no more than|not above|not higher than|<=)`;
const GT = String.raw`(?:greater than|higher than|more than|above|over|exceeds|exceeding|>)`, LT = String.raw`(?:less than|lower than|below|under|beneath|<)`;
const CMP = `(${GE}|${LE}|${GT}|${LT})`, FILL = String.raw`(?:\s+(?:is|are|was|stays?|remains?|must|should|needs?\s+to|still|to|be|being|has|have|that|also|then|now|just|keeps?|gets?|becomes?|moves?|goes?|the|a|an|at|of))*`;
const cmpOf = w => (new RegExp(`^${GE}$`).test(w) ? '>=' : new RegExp(`^${LE}$`).test(w) ? '<=' : new RegExp(`^${GT}$`).test(w) ? '>' : new RegExp(`^${LT}$`).test(w) ? '<' : null);
const tok = i => String.fromCharCode(0xE000 + i);
const fold = s => String(s).replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x00-\x7F]/g, ' ').replace(/\r/g, '\n'); // one character in, one character out
const mkOp = o => (o.k === 'num' ? { k: 'num', v: o.v } : o.k === 'adx' || o.k === 'close' ? { k: o.k } : o.k === 'bbU' || o.k === 'bbL' ? { k: o.k, n: o.n, m: o.m } : { k: o.k, n: o.n });
const cond = (a, op, b) => ({ a: mkOp(a), op, b: mkOp(b) }), N = v => ({ k: 'num', v }), same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const checked = c => R.validateSpec({ long: [c], mirror: false }).long[0]; // the project's own validator normalises a single condition
// scans `s` for `re`; fn(match, s) returns null (leave the text alone) or { end?, fill? } (the span is consumed). Consumed text is blanked, keeping every position valid.
function eat(s, re, fn) {
  const g = new RegExp(re.source, 'g' + re.flags.replace('g', '')); let pos = 0;
  for (;;) { g.lastIndex = pos; const m = g.exec(s); if (!m) break; const r = fn(m, s);
    if (r) { const a = m.index, b = r.end ?? a + m[0].length; s = s.slice(0, a) + (r.fill || ' ') + ' '.repeat(Math.max(0, b - a - 1)) + s.slice(b); pos = b; } else pos = m.index + 1; }
  return s;
}

// ---------- clause extraction for one piece of text that belongs to one side
function extract(sl, sf, side, out, blockers, nextIdx) {
  const ops = [], add = (m, end, c) => out.push({ idx: nextIdx(), side, pos: m.index, quote: sf.slice(m.index, end ?? m.index + m[0].length).replace(/\s+/g, ' ').trim(), ...c });
  const rng = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi, bad = (m, text) => blockers.push({ id: `range:${nextIdx()}`, kind: 'value_out_of_range', quote: sf.slice(m.index, m.index + m[0].length).replace(/\s+/g, ' ').trim(), text });
  const nOk = (m, n) => (Number.isInteger(n) && n >= 2 && n <= 300 ? true : (bad(m, `The period ${n} is outside what rules support (a whole number from 2 to 300).`), false));
  // 1. market structure phrases
  sl = eat(sl, /\b(?:market\s+)?structure(?:\s+trend)?(?:\s+(?:is|are|stays?|remains?|still|has\s+turned|turns?|becomes?))*\s+(bullish|bearish|ranging|range|sideways)\b|\b(bullish|bearish)\s+market\s+structure\b/, m => { const w = m[1] || m[2]; add(m, null, { kind: 'cond', concept: 'struct_trend', params: { state: w === 'bullish' ? 'bullish' : w === 'bearish' ? 'bearish' : 'range' } }); return {}; });
  sl = eat(sl, /\b(higher\s+highs?|higher\s+lows?|lower\s+highs?|lower\s+lows?)(?:\s*(?:,|and|&)\s*(higher\s+highs?|higher\s+lows?|lower\s+highs?|lower\s+lows?))?/, m => { const lab = w => (/higher\s+high/.test(w) ? 'HH' : /higher\s+low/.test(w) ? 'HL' : /lower\s+high/.test(w) ? 'LH' : 'LL'); add(m, null, { kind: 'cond', concept: 'swings', params: { labels: [lab(m[1]), ...(m[2] ? [lab(m[2])] : [])] } }); return {}; });
  const DIR = String.raw`(bullish|bearish|upside|downside|upward|downward|up|down)`, EVT = String.raw`(break\s+of\s+structure|bos|change\s+of\s+character|change\s+in\s+character|choch)`, up = w => /^(bullish|upside|upward|up)$/.test(w);
  sl = eat(sl, new RegExp(String.raw`\b(?:(?:an?|the)\s+)?(?:${DIR}\s+)?${EVT}\b(?:\s+(?:to\s+the\s+)?${DIR}\b)?`), (m, s) => {
    const before = m[1], after = m[3], dirWord = before || after, tail = s.slice(m.index + m[0].length), w = /^[^.;]{0,50}?\b(?:in|within|during|over|inside)\s+the\s+(?:last|past|previous)\s+(\d+)\s+(?:candles|bars)\b/.exec(tail), end = w ? m.index + m[0].length + w[0].length : null;
    const c = { kind: 'ask', concept: /bos|break/.test(m[2]) ? 'bos' : 'choch', params: { dir: dirWord ? (up(dirWord) ? 'up' : 'down') : null, n: w ? +w[1] : null } }; if (w && !nOk(m, c.params.n)) return { end }; add(m, end, c); return { end: end ?? undefined };
  });
  sl = eat(sl, /\b(?:the\s+)?(?:market|trend|overall\s+trend|price\s+action)\s+(?:is\s+|are\s+|stays?\s+|remains?\s+|looks?\s+|being\s+|turns?\s+|becomes?\s+)?(?:still\s+)?(bullish|bearish|uptrend|downtrend)\b|\b(uptrend|downtrend|up\s+trend|down\s+trend)\b/, m => { const w = m[1] || m[2]; add(m, null, { kind: 'ask', concept: 'trend_meaning', params: { state: /bull|up/.test(w) ? 'bullish' : 'bearish' } }); return {}; });
  sl = eat(sl, /\b(?:pull(?:s|ed|ing)?[ -]?back|retrace[sd]?|retracement|retest(?:s|ed|ing)?|dips?|dipping|bounces?|comes?\s+back|returns?|approach(?:es|ing)?|touch(?:es|ed|ing)?|tests?|near(?:s|ing)?|towards?|close\s+to|around)\b\s*(?:(?:price|it|back)\s+)?(?:(?:to|towards?|at|near|into|of|off|from)\s+)*(?:the\s+)?(?:(\d+)[ -]?(?:period[ -]?)?(?:exponential moving average|ema)|(?:exponential moving average|ema)\s*\(?\s*(\d+)\s*\)?)/,
    m => { const n = +(m[1] || m[2]); if (!nOk(m, n)) return {}; add(m, null, { kind: 'ask', concept: 'pullback', params: { n } }); return {}; });
  // 2. indicator operands become single-character tokens (same length as the words they replace)
  const put = (m, o, extra) => { ops.push({ ...o, text: sf.slice(m.index, m.index + m[0].length).replace(/\s+/g, ' ').trim(), ...extra }); return { fill: tok(ops.length - 1) }; };
  sl = eat(sl, /\b(?:exponential moving average|ema)\s?(?:\(\s*(\d+)\s*\)|(\d+)\b)/, m => { const n = +(m[1] || m[2]); return nOk(m, n) ? put(m, { k: 'ema', n }) : {}; });
  sl = eat(sl, /\b(\d+)[ -]?(?:period[ -]?|day[ -]?|candle[ -]?|bar[ -]?)?(?:exponential moving average|ema)\b/, m => { const n = +m[1]; return nOk(m, n) ? put(m, { k: 'ema', n }) : {}; });
  sl = eat(sl, /\b(?:relative strength index|rsi)\s?(?:\(\s*(\d+)\s*\)|(\d+)(?=\s+(?:is|are|above|below|over|under|greater|less|higher|lower|at|crosses|between)\b))/, m => { const n = +(m[1] || m[2]); return nOk(m, n) ? put(m, { k: 'rsi', n }) : {}; });
  sl = eat(sl, /\b(\d+)[ -]?(?:period[ -]?)?(?:relative strength index|rsi)\b/, m => { const n = +m[1]; return nOk(m, n) ? put(m, { k: 'rsi', n }) : {}; });
  sl = eat(sl, /\b(?:relative strength index|rsi)\b/, m => put(m, { k: 'rsi', n: 14 }, { defaulted: true }));
  sl = eat(sl, /\badx(?:\s*\(\s*(\d+)\s*\))?/, m => { if (m[1] && +m[1] !== 14) { bad(m, 'ADX is fixed at its standard 14 periods in rules.'); return {}; } return put(m, { k: 'adx' }); });
  sl = eat(sl, /\b(?:the\s+)?(highest\s+high|lowest\s+low)\s+(?:of|over|in|within)\s+(?:the\s+)?(?:last|past|previous)\s+(\d+)\s+(?:candles|bars|periods)\b/, m => { const n = +m[2]; return nOk(m, n) ? put(m, { k: /highest/.test(m[1]) ? 'hh' : 'll', n }) : {}; });
  sl = eat(sl, /\b(?:the\s+)?(\d+)[ -](?:candle|bar|period)\s+(high|low)\b/, m => { const n = +m[1]; return nOk(m, n) ? put(m, { k: m[2] === 'high' ? 'hh' : 'll', n }) : {}; });
  sl = eat(sl, /\b(?:the\s+)?(?:(upper|lower)\s+(?:bollinger\s+)?band|bollinger\s+(upper|lower)\s+band)\b(?:\s*\(\s*(\d+)\s*[ ,]+\s*(\d+(?:\.\d+)?)\s*\))?/, m => { const n = m[3] ? +m[3] : 20, mm = m[4] ? +m[4] : 2; if (!nOk(m, n)) return {}; if (!rng(mm, 0.5, 5)) { bad(m, `The band width ${mm} is outside what rules support (0.5 to 5 standard deviations).`); return {}; } return put(m, { k: (m[1] || m[2]) === 'upper' ? 'bbU' : 'bbL', n, m: mm }, { defaulted: !m[3] }); });
  sl = eat(sl, /\b(?:the\s+)?(?:(?:closing\s+price|price)(?:\s+(?:closes?|closing))?|candle\s+closes?|closes?|closing)\b/, m => put(m, { k: 'close' }));
  // 3. conditions between operands and numbers
  const O = i => ops[i.charCodeAt(0) - 0xE000], isO = k => ['ema', 'close', 'hh', 'll', 'bbU', 'bbL'].includes(k);
  const cOf = (m, a, op, v, lo, hi) => { if (!rng(v, lo, hi)) { bad(m, `${v} is outside the possible range (${lo} to ${hi}) for ${a.k.toUpperCase()}.`); return null; } return cond(a, op, N(v)); };
  const cross = new RegExp(`(${TOKEN})${FILL}\\s+(?:crosses|crossing|crossed|cross)\\s+(above|over|up\\s+through|up|below|under|down\\s+through|down)\\s+(?:the\\s+)?(?:(${TOKEN})|${NUM})`);
  sl = eat(sl, cross, m => { const a = O(m[1]), b = m[3] ? O(m[3]) : N(+m[4]); if (!((isO(a.k) && isO(b.k) && a.k !== 'hh' && a.k !== 'll') || (a.k === 'rsi' && b.k === 'num'))) return null; const dir = /^(above|over|up)/.test(m[2]) ? 'up' : 'down'; add(m, null, { kind: 'cond', concept: 'cross', params: { dir }, conds: [{ cross: dir, a: mkOp(a), b: mkOp(b) }], ops: [a, b] }); return {}; });
  sl = eat(sl, new RegExp(`(${TOKEN})${FILL}\\s+between\\s+${NUM}\\s+and\\s+${NUM}`), m => { const a = O(m[1]); if (a.k !== 'rsi' && a.k !== 'adx') return null; const lo = Math.min(+m[2], +m[3]), hi = Math.max(+m[2], +m[3]), c1 = cOf(m, a, '>', lo, 0, 100), c2 = cOf(m, a, '<', hi, 0, 100); if (c1 && c2) add(m, null, { kind: 'cond', concept: 'between', params: {}, conds: [c1, c2], ops: [a] }); return {}; });
  sl = eat(sl, new RegExp(`(${TOKEN})${FILL}\\s+${CMP}\\s+${NUM}\\s*(?:,|and|but|yet|while|&)?\\s*(?:(${TOKEN})\\s*)?${FILL}\\s+${CMP}\\s+${NUM}`), m => { const a = O(m[1]), a2 = m[4] ? O(m[4]) : a; if ((a.k !== 'rsi' && a.k !== 'adx') || !same(mkOp(a), mkOp(a2))) return null; const c1 = cOf(m, a, cmpOf(m[2]), +m[3], 0, 100), c2 = cOf(m, a, cmpOf(m[5]), +m[6], 0, 100); if (c1 && c2) add(m, null, { kind: 'cond', concept: 'compare_two', params: {}, conds: [c1, c2], ops: [a] }); return {}; });
  sl = eat(sl, new RegExp(`(${TOKEN})${FILL}\\s+${CMP}\\s+${NUM}`), m => { const a = O(m[1]); if (a.k !== 'rsi' && a.k !== 'adx') return null; const c = cOf(m, a, cmpOf(m[2]), +m[3], 0, 100); if (c) add(m, null, { kind: 'cond', concept: 'compare', params: {}, conds: [c], ops: [a] }); return {}; });
  sl = eat(sl, new RegExp(`(${TOKEN})${FILL}\\s+(?:${CMP}|(breaks?\\s+above|breaks?\\s+below))\\s+(?:the\\s+)?(${TOKEN})`), m => { const a = O(m[1]), b = O(m[4]), brk = m[3]; if (!isO(a.k) || !isO(b.k)) return null; if (a.k === 'hh' || a.k === 'll') return null; if (brk && !(a.k === 'close' && (b.k === 'hh' || b.k === 'll'))) return null; if (a.k === 'ema' && b.k === 'close') return null;
    const op = brk ? (/above/.test(brk) ? '>' : '<') : cmpOf(m[2]); if (same(mkOp(a), mkOp(b))) return null; add(m, null, { kind: 'cond', concept: 'compare_ops', params: {}, conds: [cond(a, op, b)], ops: [a, b] }); return {}; });
  sl = eat(sl, new RegExp(`(?:(${TOKEN})\\s*(?:is\\s+|gets?\\s+|becomes?\\s+)?)?\\b(oversold|overbought)\\b`), m => { const a = m[1] ? O(m[1]) : { k: 'rsi', n: 14, defaulted: true }; if (a.k !== 'rsi') return null; if (!m[1] && UNSUPPORTED.some(([, r]) => r.test(sl))) return null; add(m, null, { kind: 'ask', concept: m[2], params: { n: a.n }, ops: [a] }); return {}; });
  // 4. whatever is left: filler is fine, everything else must be asked about (never guessed)
  const rest = sl, frag = /[^,;]+/g; let fm;
  while ((fm = frag.exec(rest)) !== null) for (const piece of fm[0].split(/\b(?:and|but|while|with|then|yet)\b|&/)) {
    const at = rest.indexOf(piece, fm.index), isClose = ch => ops[ch.charCodeAt(0) - 0xE000].k === 'close', words = piece.replace(new RegExp(TOKEN, 'g'), ch => (isClose(ch) ? ' ' : ' @ ')).split(/[^a-z0-9@%$.\/><=:-]+/).filter(Boolean).filter(w => !FILLER.has(w) && !/^[.:-]+$/.test(w)); if (!words.length) continue;
    const left = [...piece].map((ch, j) => (new RegExp(TOKEN).test(ch) ? ops[ch.charCodeAt(0) - 0xE000].text : ch === ' ' ? ' ' : sf[at + j])).join(''), quote = left.replace(/\s+/g, ' ').trim(), plain = piece.replace(new RegExp(TOKEN, 'g'), ' '), base = { side, pos: at, quote };
    if (words.includes('or') || /\beither\b/.test(piece)) { blockers.push({ id: `or:${nextIdx()}`, kind: 'or_logic', quote, text: 'Rules need ALL conditions to hold ("and"). "Or" cannot be built into one strategy. Describe each alternative as its own strategy.' }); continue; }
    const u = UNSUPPORTED.find(([, r]) => r.test(plain)); if (u) { out.push({ idx: nextIdx(), ...base, kind: 'unsupported', concept: 'unsupported', params: { what: u[0] } }); continue; }
    const l = LIMITATIONS.find(([, r]) => r.test(plain)); if (l) { out.push({ idx: nextIdx(), ...base, kind: 'limitation', concept: l[0], params: { text: l[2] } }); continue; }
    out.push({ idx: nextIdx(), ...base, kind: 'unrecognised', concept: 'unrecognised', params: {} });
  }
}

// ---------- reading the text: sentences, then BUY / SELL markers, then clauses
function interpret(text) {
  const f = fold(text), l = f.toLowerCase(), out = [], blockers = [], mentioned = { buy: false, sell: false }; let idx = 0; const nextIdx = () => idx++;
  const MARK = /\b(buy|sell|go\s+long|go\s+short|enter\s+long|enter\s+short|(?:long|short)\s+(?:entr(?:y|ies)|trades?|positions?|signals?))\b/g; let ctx = 'none', seq = 0, start = 0;
  const cuts = []; for (let i = 0; i < l.length; i++) { const ch = l[i]; if ('!?;\n'.includes(ch) || (ch === '.' && !/\d/.test(l[i + 1] || ''))) { cuts.push([start, i]); start = i + 1; } } cuts.push([start, l.length]);
  for (const [a, b] of cuts) {
    const sl = l.slice(a, b), sf = f.slice(a, b), marks = [...sl.matchAll(MARK)].map(m => ({ i: m.index, e: m.index + m[0].length, side: /sell|short/.test(m[0]) ? 'sell' : 'buy' })); let cur = sl, cuts2 = [{ from: 0, side: ctx }];
    for (const mk of marks) { mentioned[mk.side] = true; cur = cur.slice(0, mk.i) + ' '.repeat(mk.e - mk.i) + cur.slice(mk.e); cuts2.push({ from: mk.e, side: mk.side }); }
    cuts2.forEach((c, k) => { const to = k + 1 < cuts2.length ? marks[k].i : sl.length, before = out.length; extract(cur.slice(0, to).split('').map((ch, j) => (j < c.from ? ' ' : ch)).join(''), sf, c.side, out, blockers, nextIdx); for (let q = before; q < out.length; q++) out[q].seq = seq + (out[q].pos || 0) / 1e6; });
    if (marks.length) ctx = marks[marks.length - 1].side; seq += 1;
  }
  out.sort((x, y) => x.seq - y.seq || x.idx - y.idx); return { clauses: out, blockers, mentioned };
}

// ---------- assumptions, questions and the building of conditions
const A = {
  price: 'Price means the closing price of a candle (rules are checked on closed candles).', rsi14: 'RSI uses its usual 14 periods where you did not say.', bb: 'Bollinger bands use 20 periods and 2 standard deviations where you did not say.', adx: 'ADX uses its standard 14-period setting.',
  confirmed: 'Market-structure conditions use only confirmed swings and breaks, each counted from the candle where it was confirmed.', swing: '"Higher high" means the latest confirmed swing high is above the swing high before it (the same logic for the other three).',
  between: '"Between X and Y" means above X and below Y (the end values are not included).', all: 'A signal needs ALL conditions to hold on the same candle.', mirror: 'You described only BUY rules, so SELL will be the exact mirror of them (this is Pipwise\'s default).', noside: 'You did not name BUY or SELL, so these are treated as the BUY rules and SELL mirrors them.',
  hh: 'A "highest high / lowest low" level uses the previous candles only, never the current one.', version: 'The version is labelled v1.', name: 'The name and id are suggestions: change them before saving.',
};
const lab2 = { HH: ['sSwingH', '>'], HL: ['sSwingL', '>'], LH: ['sSwingH', '<'], LL: ['sSwingL', '<'] }, sc = (k, op, v, n) => ({ a: n ? { k, n } : { k }, op, b: N(v) });
function questionFor(c, side) { // returns { text, options, unavailable? } for clauses that need a decision
  const leave = { id: 'leave_out', label: 'Leave this out of the strategy' };
  if (c.concept === 'pullback') return { text: `"${c.quote}": what should count as price pulling back to EMA ${c.params.n}?`, options: [{ id: 'cross_back', label: `Price closes back ${side === 'sell' ? 'below' : 'above'} EMA ${c.params.n} after being ${side === 'sell' ? 'above' : 'below'} it` }, { id: 'close_at_or_below', label: `Price closes at or ${side === 'sell' ? 'above' : 'below'} EMA ${c.params.n} (an approximation of "touches")` }, leave], unavailable: [`Price touches EMA ${c.params.n} (needs candle highs and lows, which rules do not have)`, `Price comes within a set distance of EMA ${c.params.n} (rules cannot measure distances)`] };
  if (c.concept === 'trend_meaning') return { text: `"${c.quote}": which kind of ${c.params.state} market do you mean?`, options: [{ id: 'structure', label: `Market structure is ${c.params.state} (confirmed swings and breaks)` }, leave], unavailable: ['A moving-average trend: say it directly, for example "EMA 20 above EMA 50", and I will use that'] };
  if (c.concept === 'oversold' || c.concept === 'overbought') { const lo = c.concept === 'oversold'; return { text: `"${c.quote}": at what RSI level is the market ${c.concept}?`, options: [...(lo ? [30, 25, 20] : [70, 75, 80]).map(v => ({ id: String(v), label: `RSI ${lo ? 'below' : 'above'} ${v}` })), leave] }; }
  return null;
}
function build(c, ans, side) { // conditions for a clause, given the user's answer where one was needed; null = leave out
  if (ans === 'leave_out') return null; const p = c.params;
  if (c.concept === 'pullback') { const k = ans === 'cross_back' ? { cross: 'up', a: { k: 'close' }, b: { k: 'ema', n: p.n } } : cond({ k: 'close' }, '<=', { k: 'ema', n: p.n }), v = R.validateSpec({ long: [k], mirror: false }).long[0]; return [side === 'sell' ? R.mirror([v])[0] : v]; }
  if (c.concept === 'trend_meaning') return [sc('sTrend', p.state === 'bullish' ? '>=' : '<=', p.state === 'bullish' ? 1 : -1)];
  if (c.concept === 'oversold' || c.concept === 'overbought') return [cond({ k: 'rsi', n: p.n }, c.concept === 'oversold' ? '<' : '>', N(+ans))];
}
function structural(c) { return c.concept === 'struct_trend' ? (c.params.state === 'range' ? [sc('sTrend', '>=', 0), sc('sTrend', '<=', 0)] : [sc('sTrend', c.params.state === 'bullish' ? '>=' : '<=', c.params.state === 'bullish' ? 1 : -1)]) : c.params.labels.map(L => sc(lab2[L][0], lab2[L][1], 0)); }
const fnv = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };
const desc = c => R.describe({ long: [checked(c)], short: [] }).long;

function translate(text, opts = {}) {
  const res = { status: 'cannot_translate', version: VERSION, questions: [], blockers: [], assumptions: [], notes: [], warnings: [], leftOut: [], acknowledged: [], strategy: null, preview: null };
  const stop = (id, kind, quote, t) => { res.blockers.push({ id, kind, quote, text: t }); };
  if (typeof text !== 'string') { stop('input', 'bad_input', '', 'The description must be text.'); return res; }
  if (!text.trim()) { stop('input', 'empty', '', 'Write a description of the strategy first.'); return res; } if (text.length > MAX_TEXT) { stop('input', 'too_long', '', `Keep the description under ${MAX_TEXT} characters.`); return res; }
  const answers = opts.answers && typeof opts.answers === 'object' ? opts.answers : {}, { clauses, blockers, mentioned } = interpret(text); res.blockers.push(...blockers);
  const asm = new Set([A.all]), ask = (id, kind, quote, t, options, unavailable) => res.questions.push({ id, kind, quote, text: t, options, ...(unavailable ? { unavailable } : {}) });
  // which side do conditions that came before any BUY or SELL belong to?
  const loose = clauses.filter(c => c.side === 'none' && c.kind !== 'limitation' && c.kind !== 'unsupported' && c.kind !== 'unrecognised'), sideAns = answers.side;
  let sideOf = c => (c.side !== 'none' ? c.side : 'buy');
  const explicitSell = clauses.some(c => c.side === 'sell'), needSide = loose.length && ((mentioned.buy && mentioned.sell) || (mentioned.sell && !mentioned.buy && explicitSell));
  if (needSide) { if (!['buy', 'sell', 'leave_out'].includes(sideAns)) { ask('side', 'side', loose[0].quote, `Some conditions came before you named BUY or SELL ("${loose[0].quote}"${loose.length > 1 ? ` and ${loose.length - 1} more` : ''}). Which side are they for?`, [{ id: 'buy', label: 'The BUY rules' }, { id: 'sell', label: 'The SELL rules' }, { id: 'leave_out', label: 'Leave them out' }]); } sideOf = c => (c.side !== 'none' ? c.side : sideAns === 'sell' ? 'sell' : 'buy'); }
  else if (loose.length && mentioned.sell && !mentioned.buy) sideOf = c => (c.side !== 'none' ? c.side : 'sell'); else if (loose.length && !mentioned.buy && !mentioned.sell) { asm.add(A.noside); sideOf = c => (c.side !== 'none' ? c.side : 'buy'); }
  const lists = { buy: [], sell: [] }, buildable = clauses.some(c => c.kind === 'cond' || c.kind === 'ask');
  for (const c of clauses) {
    const side = c.side === 'none' && loose.includes(c) && sideAns === 'leave_out' ? 'skip' : sideOf(c), qid = `${c.kind}:${c.idx}`, a = answers[qid];
    if (side === 'skip') { res.leftOut.push(c.quote); continue; }
    if (c.kind === 'cond' || c.kind === 'struct') { const conds = c.conds ? c.conds : structural(c); (c.ops || []).forEach(o => { if (o.k === 'close') asm.add(A.price); if (o.k === 'rsi' && o.defaulted) asm.add(A.rsi14); if (o.k === 'bbU' || o.k === 'bbL') { asm.add(A.price); if (o.defaulted) asm.add(A.bb); } if (o.k === 'adx') asm.add(A.adx); if (o.k === 'hh' || o.k === 'll') asm.add(A.hh); }); if (c.concept === 'between') asm.add(A.between);
      if (c.concept === 'struct_trend' || c.concept === 'swings') { asm.add(A.confirmed); if (c.concept === 'swings') asm.add(A.swing); } lists[side].push(...conds.map(x => ({ c: x, quote: c.quote }))); continue; }
    if (c.kind === 'ask') { const q = questionFor(c, side), ans = a;
      if (c.concept === 'bos' || c.concept === 'choch') { // up to two questions, asked one after the other: direction, then how recent
        let dir = c.params.dir, n = c.params.n, pending = false, left = false; const leave = { id: 'leave_out', label: 'Leave this out of the strategy' };
        if (!dir) { const k = `${qid}:dir`, v = answers[k]; if (v === 'leave_out') left = true; else if (v === 'up' || v === 'down') dir = v; else { ask(k, c.concept, c.quote, `"${c.quote}": in which direction?`, [{ id: 'up', label: 'Upward (bullish)' }, { id: 'down', label: 'Downward (bearish)' }, leave]); pending = true; } }
        if (!n && !left) { const k = `${qid}:n`, v = answers[k]; if (v === 'leave_out') left = true; else if (['3', '5', '10'].includes(v)) n = +v; else { ask(k, c.concept, c.quote, `"${c.quote}": how many candles back may it have happened?`, [3, 5, 10].map(x => ({ id: String(x), label: `Within the last ${x} candles` })).concat([leave])); pending = true; } }
        if (left) { res.leftOut.push(c.quote); continue; } if (pending) continue;
        asm.add(A.confirmed); lists[side].push({ c: sc(c.concept === 'bos' ? 'sBos' : 'sChoch', dir === 'up' ? '>' : '<', 0, n), quote: c.quote }); continue; }
      if (!q.options.some(o => o.id === ans)) { if (ans !== undefined) stop(`bad:${qid}`, 'bad_answer', c.quote, `"${ans}" is not one of the choices for this question.`); ask(qid, c.concept, c.quote, q.text, q.options, q.unavailable); continue; }
      const conds = build(c, ans, side); if (!conds) { res.leftOut.push(c.quote); continue; } if (c.concept === 'trend_meaning') asm.add(A.confirmed); if (c.concept === 'pullback') asm.add(A.price); lists[side].push(...conds.map(x => ({ c: x, quote: c.quote }))); continue; }
    if (c.kind === 'unsupported' || c.kind === 'unrecognised') { const t = c.kind === 'unsupported' ? `"${c.quote}" uses ${c.params.what}, which rules cannot express. Rules know only: closing price, EMA, RSI, ADX, Bollinger bands, highest high / lowest low, and market structure (trend, swing highs and lows, BOS, CHoCH).` : `I could not understand "${c.quote}", so I will not guess.`;
      if (a === 'leave_out') res.leftOut.push(c.quote); else ask(qid, c.kind, c.quote, t, [{ id: 'leave_out', label: 'Leave this out of the strategy' }]); continue; }
    if (c.kind === 'limitation') { if (a === 'acknowledge') res.acknowledged.push({ quote: c.quote, text: c.params.text }); else ask(qid, 'limitation', c.quote, `"${c.quote}": ${c.params.text}`, [{ id: 'acknowledge', label: 'OK, continue without it' }]); continue; }
  }
  // limits: never trim silently
  for (const side of ['buy', 'sell']) { let guard = 0; while (lists[side].length > MAXC && guard++ < 30) { const qid = `limit:${side}:${lists[side].length}`, a = answers[qid], k = /^drop:(\d+)$/.exec(a || '');
    if (k && +k[1] < lists[side].length) { res.leftOut.push(lists[side][+k[1]].quote); lists[side].splice(+k[1], 1); continue; } ask(qid, 'limit', '', `The ${side.toUpperCase()} side has ${lists[side].length} conditions but a strategy can have at most ${MAXC}. Which one should be left out?`, lists[side].map((x, i) => ({ id: `drop:${i}`, label: desc(x.c) }))); break; } }
  // sides
  const buy = lists.buy.map(x => x.c), sell = lists.sell.map(x => x.c); let buyOnly = false;
  if (!buildable && !res.blockers.length) { res.questions = []; stop('none', 'no_conditions', '', 'I could not find any conditions in the description. Describe when to BUY, for example "Buy when price is above EMA 50 and RSI is above 50".'); }
  else if (buy.length && !sell.length && (clauses.some(c => c.side === 'sell') || (loose.length && sideAns === 'sell'))) { const f = answers.sell_fallback; if (f === 'buy_only') buyOnly = true; else if (f !== 'mirror') ask('sell_fallback', 'sell_fallback', '', 'You described SELL rules, but none of them is left. What should SELL do?', [{ id: 'mirror', label: 'Mirror the BUY rules (the Pipwise default)' }, { id: 'buy_only', label: 'No SELL side: the strategy only buys' }]); }
  if (!buy.length && sell.length) stop('sell_only', 'sell_only', '', 'Only SELL rules were described. A strategy needs BUY rules (SELL then mirrors them) or both sides described. Add the BUY side.');
  if (res.blockers.length) { res.status = 'cannot_translate'; res.questions = []; res.assumptions = []; return finish(res, asm, false); }
  if (res.questions.length) { res.status = 'needs_answers'; return finish(res, asm, false); }
  // dedupe, then the project's own validators have the last word
  const uniq = l => l.filter((c, i) => l.findIndex(d => same(c, d)) === i); const B = uniq(buy), S = uniq(sell); if (B.length < buy.length || S.length < sell.length) res.notes.push('A condition that was written twice is used once.');
  const spec = S.length ? { long: B, short: S } : buyOnly ? { long: B, mirror: false } : { long: B }; if (!S.length && !buyOnly) asm.add(A.mirror);
  let valid; try { valid = R.validateSpec(spec); } catch (e) { stop('validation', 'validation', '', e.message); res.status = 'cannot_translate'; return finish(res, asm, false); }
  const hash = fnv(JSON.stringify(valid)), id = opts.id || `plain-english-${hash}`, name = opts.name || `Plain-English strategy ${hash.slice(0, 4)}`; if (!opts.name || !opts.id) asm.add(A.name); asm.add(A.version);
  const strategy = { id, name, description: ('Translated from plain English: ' + text.replace(/\s+/g, ' ').trim()).slice(0, 300), versions: [{ label: 'v1', spec }] };
  try { R.validateStrategyInput(strategy, opts.takenIds || []); } catch (e) { stop('validation', 'validation', '', e.message); res.status = 'cannot_translate'; return finish(res, asm, false); }
  // notes and warnings (shown, never silently acted on)
  const side = (l, nm) => { const t = l.some(c => c.a && c.a.k === 'sTrend'), s = l.some(c => c.a && (c.a.k === 'sSwingH' || c.a.k === 'sSwingL')); if (t && s) res.notes.push(`${nm}: market structure trend and swing highs/lows overlap (the trend is built from the same swings). Both are kept as you wrote them.`);
    const lo = {}, hi = {}; for (const c of l) if (c.a && c.b && c.b.k === 'num' && !c.cross) { const key = JSON.stringify(c.a); if (c.op === '>' || c.op === '>=') lo[key] = Math.max(lo[key] ?? -Infinity, c.b.v); else hi[key] = Math.min(hi[key] ?? Infinity, c.b.v); }
    for (const k of Object.keys(lo)) if (k in hi && lo[k] >= hi[k]) res.warnings.push(`${nm}: the conditions on ${desc({ a: JSON.parse(k), op: '>', b: N(0) }).split(' > ')[0]} can never be true together.`); }; side(valid.long, 'BUY'); if (S.length) side(valid.short, 'SELL');
  const used = new Set(), uses = []; for (const c of [...valid.long, ...valid.short]) for (const o of c.cross ? [c.a, c.b] : [c.a, c.b]) { const t = o.k === 'ema' ? `EMA ${o.n}` : o.k === 'rsi' ? `RSI ${o.n}` : o.k === 'adx' ? 'ADX (14)' : o.k === 'bbU' || o.k === 'bbL' ? `Bollinger bands (${o.n} periods, ${o.m} deviations)` : o.k === 'hh' ? `Highest high of the previous ${o.n} candles` : o.k === 'll' ? `Lowest low of the previous ${o.n} candles` : null; if (t && !used.has(t)) { used.add(t); uses.push(t); } }
  const isS = c => [c.a, c.b].some(o => o && ['sTrend', 'sSwingH', 'sSwingL', 'sBos', 'sChoch'].includes(o.k)), dd = R.describe(valid);
  res.preview = { id, name, description: strategy.description, version: 'v1', buy: valid.long.map(desc), sell: valid.short.map(desc), sellIsMirror: !S.length && !buyOnly, sellText: buyOnly ? 'No SELL rule: this strategy only buys' : dd.short, indicators: uses, structure: (S.length ? [...valid.long, ...valid.short] : valid.long).filter(isS).map(desc), assumptions: null, limitations: res.acknowledged.map(x => x.text), leftOut: res.leftOut.slice(), notes: res.notes, warnings: res.warnings };
  res.strategy = strategy; res.status = 'ready'; return finish(res, asm, true);
}
function finish(res, asm, ready) { res.assumptions = [...asm].map((text, i) => ({ id: `a${i}`, text })); if (ready) res.preview.assumptions = res.assumptions.map(a => a.text); return res; }
const CAPABILITIES = { operands: { translated: OPERANDS_TRANSLATED, notTranslated: OPERANDS_NOT_TRANSLATED }, unsupported: UNSUPPORTED.map(u => u[0]), limitations: LIMITATIONS.map(l => l[0]), maxConditionsPerSide: MAXC, maxTextLength: MAX_TEXT };
module.exports = { translate, interpret, CAPABILITIES, VERSION };
