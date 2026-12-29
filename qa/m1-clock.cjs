// Acceptance checks: one authoritative match clock and event timeline (Centre Court).
//
// Two kinds of frames are used. Virtual frames have exact intervals and run as fast as the machine allows,
// so clock and accounting results do not depend on how fast this machine renders. Real-time frames wait for
// their time and carry the real timestamp, so sounds can be checked on the running audio clock.
// A test-only driver replaces requestAnimationFrame after start-up, and keeps a handle on the page's
// AudioContext, so the test can interrupt it as a phone would (call banner, Siri, alarm).
// Each check passes or fails by name.
//
// Usage: serve app/, then
//   BASE=http://127.0.0.1:4173 node qa/m1-clock.cjs            (OUT=<file> for the JSON report)
// Exit code 0 = every check passed; 1 = at least one failed.
//
// Negative controls (each shows that a check can fail):
//  - clock: the same uneven frames under ?clock=legacy (the pre-M1 0.25 s per-frame cap) lose time;
//  - sound: under ?clock=legacy, contact sounds played by per-frame sampling break the match rhythm;
//  - on a build without the match clock this test fails at start-up, because the clock hooks do not exist.
// Scope: timing and accounting. Whether sounds are audible in sync is judged by ear on the iPhone.

const { chromium } = require('playwright');
const fs = require('node:fs');
const BASE = process.env.BASE || 'http://127.0.0.1:4173';
const OUT = process.env.OUT || 'qa-results/m1-clock.json';
// M1_ONLY=T8 runs only the cross-check scenarios (used to run them against an earlier build as a negative control);
// M1_ONLY=S runs only the umpire voice checks (slice 2; against slice 1 they fail, which shows they can fail).
// M1_ONLY=D15 runs only the call timing checks (the umpire calls the score after the applause).
// M1_ONLY=H runs only the silent-mode hint checks.
// M1_ONLY=D16 runs only the ball kid sound checks.
// M1_ONLY=C runs only the court sound checks.
// M1_ONLY=D17 runs only the Device test button checks.
const ONLY = process.env.M1_ONLY || '';
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail)); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const EXPIRY = { hit: 0.15, bounce: 0.15, call: 1.5, applause: 1 };
const EPS = 1e-9;

// --- frame schedules (milliseconds per frame) ---
const steady = (fps, secs) => Array(Math.round(secs * fps)).fill(1000 / fps);
const alternate = (a, b, secs) => { const out = []; let t = 0; for (let i = 0; t < secs * 1000; i++) { const d = i % 2 ? b : a; out.push(d); t += d; } return out; };
const hitch = (fps, everySecs, hitchMs, secs) => { const out = []; let t = 0, next = everySecs * 1000; while (t < secs * 1000) { const d = t >= next ? hitchMs : 1000 / fps; if (t >= next) next += everySecs * 1000; out.push(d); t += d; } return out; };
const jitter = (seed, lo, hi, secs) => { let s = seed >>> 0; const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; const out = []; let t = 0; while (t < secs * 1000) { const d = lo + rnd() * (hi - lo); out.push(d); t += d; } return out; };

// Test-only frame driver, installed before the app loads. Until on() is called, frames are the browser's own.
const DRIVER = () => {
  window.__speech = [];
  // The call timing rule, stated here independently of the app: a point's applause lasts its F50 length (7 s for the match, 6 s a set,
  // 4.5 s a game, 1.5 s a double fault, 3.4 s an ace, a winner or a rally of 10 shots or more, otherwise 2.5 s), at most
  // the quiet time before the next serve less 0.1 s (but at least 0.4 s), and at most that quiet time less 5 s (room
  // for the longest call, 4.5 s, and 0.5 s more). The umpire's call is due when the applause ends; with no applause, at
  // the point's end. The quiet time is the run of slots without a shot from the point's slot (at most 30). A call is
  // due at most LAG seconds after its slot.
  window.__rule = {
    LAG: 7, CALL_MAX: 4.5,
    quiet(M, k) { let n = 0; while (n < 30 && M.slot(k + n).type === 'idle') n++; return n * M.SLOT; },
    f50(p) { return !p ? 0 : p.match ? 7 : p.set ? 6 : p.game ? 4.5 : p.result === 'Double fault' ? 1.5 : p.result === 'Ace' || p.result === 'Winner' || p.shots >= 10 ? 3.4 : 2.5; },
    applause(M, k) { const x = M.slot(k); if (!x.applause) return 0; const w = this.quiet(M, k);
      return Math.max(0, Math.min(this.f50(x.pointInfo), Math.max(0.4, w - 0.1), w - Math.max(2, this.CALL_MAX + 0.5))); },
    callAt(M, k) { return k * M.SLOT + this.applause(M, k); },
  };
  // When the scoreboard is painted. It is drawn on a 1024 x 452 canvas and read back whole after each paint, so each
  // such read records the match time (window.__boardDraws). Listening only.
  window.__boardDraws = [];
  try { const gid = CanvasRenderingContext2D.prototype.getImageData; CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h, ...r) {
    if (x === 0 && y === 0 && w === 1024 && h === 452 && this.canvas && this.canvas.width === 1024 && this.canvas.height === 452 && window.__m1Clock) { try { window.__boardDraws.push(window.__m1Clock().matchTime); } catch (e) {} }
    return gid.call(this, x, y, w, h, ...r); }; } catch (e) {}
  try { const sp = window.speechSynthesis; if (sp) { const speak = sp.speak.bind(sp); sp.speak = u => { window.__speech.push({ text: u && u.text, at: performance.now() }); return speak(u); }; } } catch (e) {}
  // Web Audio, observed independently of the app's own records: every source start and stop, every connection and
  // disconnection, every gain change. From these the test decides whether a scheduled sound could be heard.
  const W = window.__wa = { starts: [], seq: 0 };
  try {
    const ctxNow = () => { const c = window.__ctxs && window.__ctxs[0]; return c ? c.currentTime : 0; };
    const AN = AudioNode.prototype, connect = AN.connect, disconnect = AN.disconnect;
    AN.connect = function (d, ...r) {
      if (d instanceof AudioNode) (this.__outs || (this.__outs = [])).push(d);
      const res = connect.call(this, d, ...r);
      // Loudness (slice 2): whatever feeds the speakers also feeds one analyser (the whole mix), and each per-sound voice
      // also feeds an analyser for its event type (call, applause, hit, bounce). Listening only: the analysers lead
      // nowhere, and these links are not part of the observed graph above.
      try { const L = this.context && this.context.__loud; if (L && d instanceof AudioNode) { if (d === this.context.destination) connect.call(this, L.all); else if (this.m1Event !== undefined) connect.call(this, L.tap(String(this.m1Event).split(':').pop())); } } catch (e) {}
      return res;
    };
    AN.disconnect = function (...r) { if (this.__cutAt === undefined) this.__cutAt = this.context.currentTime; return disconnect.apply(this, r); };
    const AP = AudioParam.prototype;
    for (const m of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime', 'setTargetAtTime', 'cancelScheduledValues']) {
      const f = AP[m]; AP[m] = function (...a) { (this.__auto || (this.__auto = [])).push({ m, a, at: ctxNow() }); return f.apply(this, a); };
    }
    const vd = Object.getOwnPropertyDescriptor(AP, 'value');
    if (vd && vd.set) Object.defineProperty(AP, 'value', { configurable: true, enumerable: vd.enumerable, get: vd.get, set(v) { (this.__auto || (this.__auto = [])).push({ m: 'setValueAtTime', a: [v, ctxNow()], at: ctxNow() }); vd.set.call(this, v); } });
    // AudioBufferSourceNode has its own start (with offset and duration), so each prototype that owns start or stop is
    // wrapped; a call reaches exactly one wrapper.
    for (const P of [AudioScheduledSourceNode.prototype, AudioBufferSourceNode.prototype]) {
      if (Object.prototype.hasOwnProperty.call(P, 'start')) { const start = P.start; P.start = function (when, ...r) { W.starts.push({ src: this, when: Math.max(this.context.currentTime, when || 0), offset: r.length ? r[0] : 0 }); return start.call(this, when, ...r); }; }
      if (Object.prototype.hasOwnProperty.call(P, 'stop')) { const stop = P.stop; P.stop = function (when, ...r) { const t = Math.max(this.context.currentTime, when || 0); if (this.__stopAt === undefined || t < this.__stopAt) this.__stopAt = t; return stop.call(this, when, ...r); }; }
    }
  } catch (e) { W.error = String(e); }
  // A gain's value at audio time x, from its recorded automation (ramps interpolated; setTarget taken as a step).
  const valueAt = (p, x) => {
    let ev = [];
    for (const e of p.__auto || []) { if (e.m === 'cancelScheduledValues') { ev = ev.filter(q => q.t < e.a[0]); continue; } ev.push({ m: e.m, v: e.a[0], t: e.a[1], at: e.at }); }
    ev.sort((a, b) => a.t - b.t);
    let pt = null, pv = p.defaultValue;
    for (const e of ev) {
      const ramp = e.m === 'linearRampToValueAtTime' || e.m === 'exponentialRampToValueAtTime';
      if (e.t <= x) { pt = e.t; pv = e.v; continue; }
      if (!ramp) return pv;
      const t0 = pt === null ? e.at : pt; if (x <= t0) return pv;
      const f = (x - t0) / (e.t - t0);
      return e.m === 'linearRampToValueAtTime' ? pv + (e.v - pv) * f : (pv > 0 && e.v > 0 ? pv * Math.pow(e.v / pv, f) : pv);
    }
    return pv;
  };
  const chain = src => { const out = []; let n = src; const seen = new Set(); while (n && !seen.has(n)) { seen.add(n); out.push(n); const o = n.__outs || []; n = o[o.length - 1]; } return out; };
  // Could the sound that starts at audio time w be heard at time x (default: just after it starts)? It must reach the
  // speakers through nodes not yet disconnected, through gains above zero, and not have been stopped before it started.
  const heardAt = (src, w, x = w + 0.005) => {
    const c = chain(src); if (c[c.length - 1] !== src.context.destination) return false;
    if (src.__stopAt !== undefined && src.__stopAt <= w) return false;
    for (const n of c) { if (n.__cutAt !== undefined && n.__cutAt <= x - 0.005) return false; if (n instanceof GainNode && !(valueAt(n.gain, x) > 1e-4)) return false; }
    return true;
  };
  const voiceOf = src => chain(src).find(n => n.m1Event !== undefined);
  // Every voice (one scheduling of one event's sound): which event, in what order, and whether each of its parts was
  // heard when it started. Only builds with per-sound voices (M1 revision 3 on) can be audited this way.
  window.__waAudit = () => {
    const now = window.__ctxs[0].currentTime, voices = new Map();
    for (const s of W.starts) {
      const v = voiceOf(s.src); if (!v) continue;
      if (v.__seq === undefined) v.__seq = W.seq++;
      let r = voices.get(v); if (!r) voices.set(v, r = { id: v.m1Event, seq: v.__seq, when: s.when, n: 0, heard: 0, future: false });
      r.n++; if (heardAt(s.src, s.when)) r.heard++; if (s.when > now - 0.02) r.future = true; r.when = Math.min(r.when, s.when);
    }
    return { error: W.error || null, starts: W.starts.length, voices: [...voices.values()].sort((a, b) => a.seq - b.seq) };
  };
  // One event's observed sound: through its voices when the build has them, otherwise matched by its exact start time
  // (earlier builds, for negative controls; the armed sounds are always scheduled ahead, so the match is exact).
  // x: also report whether each part could still be heard at audio time x.
  window.__waEvent = (id, x) => {
    const e = window.__m1Events(true).log.find(q => q.id === id); if (!e) return null;
    const sched = e.h.filter(q => q[0] === 'scheduled').map(q => q[3]), out = [];
    for (const s of W.starts) {
      const v = voiceOf(s.src);
      if (v ? v.m1Event !== id : !sched.some(st => Math.abs(st - s.when) < 0.0005)) continue;
      if (v && v.__seq === undefined) v.__seq = W.seq++;
      out.push({ group: v ? 'v' + v.__seq : 't' + s.when.toFixed(4), when: s.when, heard: heardAt(s.src, s.when), stopAt: s.src.__stopAt ?? null, later: x === undefined ? null : heardAt(s.src, s.when, x),
        dur: s.src.buffer ? s.src.buffer.duration : null, fp: window.__fpOf(s.src.buffer), offset: s.offset, osc: s.src instanceof OscillatorNode ? s.src.type : null });
    }
    return { id, type: e.type, at: e.at, outcome: e.outcome, h: e.h, starts: out };
  };
  // Fade-outs on the way from each of an event's sources to the speakers: for each gain node whose last change is a
  // ramp to 0, when the ramp starts (its preceding set) and when it reaches 0, in audio time.
  window.__waFades = id => {
    const out = [];
    for (const s of W.starts) {
      const v = voiceOf(s.src); if (!v || v.m1Event !== id) continue;
      for (const n of chain(s.src)) {
        if (!(n instanceof GainNode)) continue;
        const a = n.gain.__auto || [], i = a.map(e => e.m).lastIndexOf('linearRampToValueAtTime');
        if (i < 0 || a[i].a[0] !== 0 || i !== a.length - 1) continue;
        const set = a.slice(0, i).reverse().find(e => e.m === 'setValueAtTime');
        out.push({ from: set ? set.a[1] : null, to: a[i].a[1], level: set ? set.a[0] : null });
      }
    }
    return out;
  };
  // One event's seat placement, from its voice's outputs: the reverberation send (a gain leading to a
  // convolver) and the low-pass (leading to the bus); whether both reach the same bus; and the bus's and the convolver's
  // disconnection (audio time) and the bus gain's last change.
  window.__waSeat = id => {
    for (const s of W.starts) {
      const v = voiceOf(s.src); if (!v || v.m1Event !== id) continue;
      const outs = v.__outs || [], send = outs.find(n => n instanceof GainNode), lp = outs.find(n => n instanceof BiquadFilterNode);
      const conv = send && (send.__outs || []).find(n => n instanceof ConvolverNode), bus = lp ? (lp.__outs || [])[0] : outs[outs.length - 1];
      const a = bus && bus.gain && bus.gain.__auto || [], last = a[a.length - 1];
      return { outs: outs.length, send: send ? send.gain.value : null, cutoff: lp ? lp.frequency.value : null, type: lp ? lp.type : null, q: lp ? lp.Q.value : null,
        lastIsDirect: !!lp && outs[outs.length - 1] === lp, conv: !!conv, normalize: conv ? conv.normalize : null, irSeconds: conv && conv.buffer ? conv.buffer.duration : null, irChannels: conv && conv.buffer ? conv.buffer.numberOfChannels : null,
        sameBus: !!conv && (conv.__outs || []).includes(bus), busCut: bus && bus.__cutAt !== undefined ? bus.__cutAt : null, convCut: conv && conv.__cutAt !== undefined ? conv.__cutAt : null,
        busLast: last ? { m: last.m, v: last.a[0], t: last.a[1] } : null };
    }
    return null;
  };
  // The crowd's murmur: the looping two-channel recording, where it leads, and the filtered-noise loop that fed the same
  // gain before it (its stop and disconnection).
  window.__waCrowd = () => {
    const loops = W.starts.filter(s => s.src instanceof AudioBufferSourceNode && s.src.loop && s.src.buffer), rec = loops.filter(s => s.src.buffer.numberOfChannels === 2);
    if (rec.length !== 1) return { recorded: rec.length };
    const r = rec[0], c = chain(r.src), crowd = c[2], fed = loops.filter(s => s !== r && ((s.src.__outs || [])[0]?.__outs || []).includes(crowd));
    const after = (crowd && crowd.gain.__auto || []).filter(e => e.m === 'setTargetAtTime' && e.at >= r.when).length;
    return { recorded: 1, fp: window.__fpOf(r.src.buffer), loopSeconds: r.src.loopEnd - r.src.loopStart, offset: r.offset, toSpeakers: c[c.length - 1] === r.src.context.destination,
      gain: c[1] instanceof GainNode ? c[1].gain.value : null, noiseFed: fed.length, noiseStopped: fed.every(s => s.src.__stopAt !== undefined), noiseCut: fed.every(s => s.src.__cutAt !== undefined), levelChangesAfter: after };
  };
  // A decoded buffer's fingerprint: its length and the sum of its squared samples (the same decoder gives the same value).
  window.__fpOf = b => { if (!b) return null; if (b.__fp) return b.__fp; const d = b.getChannelData(0); let q = 0; for (let i = 0; i < d.length; i++) q += d[i] * d[i]; return (b.__fp = d.length + ':' + q.toFixed(4)); };
  // Oscillators started, by waveform.
  window.__waOsc = () => { const o = {}; for (const s of W.starts) if (s.src instanceof OscillatorNode) o[s.src.type] = (o[s.src.type] || 0) + 1; return o; };
  // Loudness on the audio clock: every 20 ms, the mean power of the last 2048 samples at each analyser.
  window.__loudness = {
    rows: [], id: null,
    start() { const ctx = window.__ctxs && window.__ctxs[0]; if (!ctx || !ctx.__loud || this.id) return false; const L = ctx.__loud, buf = new Float32Array(2048);
      const pw = a => { a.getFloatTimeDomainData(buf); let q = 0; for (let i = 0; i < buf.length; i++) q += buf[i] * buf[i]; return q / buf.length; };
      this.id = setInterval(() => { if (ctx.state !== 'running') return; const row = { t: ctx.currentTime, all: pw(L.all) }; for (const k in L.taps) row[k] = pw(L.taps[k]); this.rows.push(row); }, 20);
      return true; },
    stop() { clearInterval(this.id); this.id = null; return this.rows.length; },
    // Mean power at each analyser over the rows whose 2048-sample window lies inside [a, b] of audio time.
    win(a, b) { const sr = window.__ctxs[0].sampleRate, w = 2048 / sr, r = this.rows.filter(x => x.t - w >= a && x.t <= b), out = { n: r.length };
      if (r.length) for (const k of Object.keys(r[r.length - 1])) if (k !== 't') out[k] = r.reduce((q, x) => q + (x[k] || 0), 0) / r.length; return out; },
  };
  // The 3D scenes, from three.js's own developer-tools hook, so that a check can find an object by name (the ball
  // kids) without test code in the app. Listening only.
  window.__scenes = [];
  try { const hook = window.__THREE_DEVTOOLS__ = new EventTarget(); hook.addEventListener('observe', e => { if (e.detail && typeof e.detail.getObjectByName === 'function') window.__scenes.push(e.detail); }); } catch (e) {}
  const AC = window.AudioContext;
  if (AC) window.AudioContext = class extends AC { constructor(...a) { super(...a); (window.__ctxs || (window.__ctxs = [])).push(this);
    try { const ctx = this, mk = () => new AnalyserNode(ctx, { fftSize: 2048 }), taps = {}; this.__loud = { all: mk(), taps, tap: t => taps[t] || (taps[t] = mk()) }; } catch (e) {} } };
  const native = window.requestAnimationFrame.bind(window);
  let manual = false, queue = [], vt = 0;
  const errors = [];
  window.requestAnimationFrame = cb => { if (!manual) return native(cb); queue.push(cb); return queue.length; };
  const step = () => { const cbs = queue; queue = []; for (const cb of cbs) { try { cb(vt); } catch (e) { errors.push(String(e && e.stack || e).slice(0, 400)); } } };
  window.__vt = {
    errors,
    on() { manual = true; vt = performance.now(); },
    pending: () => queue.length,
    // Virtual frames: exact intervals, no waiting.
    run(list) { for (const dt of list) { vt += dt; step(); } return vt; },
    // Real-time frames: each waits for its time; its timestamp is the real time it ran.
    async real(list) { for (const dt of list) { const target = vt + dt, now = performance.now(); if (target > now) await new Promise(r => setTimeout(r, target - now)); vt = Math.max(target, performance.now()); step(); } return vt; },
  };
};

const clock = page => page.evaluate(() => window.__m1Clock());
const events = page => page.evaluate(() => window.__m1Events(true));
async function run(page, list) { for (let i = 0; i < list.length; i += 40) await page.evaluate(l => window.__vt.run(l), list.slice(i, i + 40)); }
async function real(page, list) { for (let i = 0; i < list.length; i += 20) await page.evaluate(l => window.__vt.real(l), list.slice(i, i + 20)); }

async function openPage(browser, query, { sound = false, block = null, ua = null } = {}) {
  const page = await browser.newPage({ viewport: { width: 480, height: 360 }, ...(ua ? { userAgent: ua, hasTouch: true } : {}) });
  const errs = [], reqs = [];
  page.on('pageerror', e => errs.push('pageerror ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('console ' + m.text().slice(0, 300) + (m.location() && m.location().url ? ' @ ' + m.location().url : '')); });
  // Every request to the app (path only), in order; `block` (a glob under BASE) makes matching requests fail.
  page.on('request', r => { if (r.url().startsWith(BASE)) reqs.push(r.url().slice(BASE.length)); });
  if (block) await page.route(BASE + block, r => r.abort());
  page.on('response', r => { if (r.url().startsWith(BASE) && r.status() >= 400) errs.push(r.status() + ' ' + r.url()); });
  page.on('requestfailed', r => { if (r.url().startsWith(BASE) && !/(ERR_ABORTED|cancel)/i.test(r.failure()?.errorText || '')) errs.push('failed ' + r.url()); });
  await page.addInitScript(DRIVER);
  await page.goto(BASE + '/index.html' + query, { waitUntil: 'domcontentloaded' });
  await page.locator('.ld-quick [data-go="cc"]').click();
  await page.waitForFunction(() => window.__m1Clock && window.__m1Clock().frames > 5 && window.__m1Match && window.__m1Match(), null, { timeout: 90000 });
  if ((await clock(page)).reasons.includes('user-pause')) await page.locator('#toggle').click();
  if (sound) await page.locator('#volume').click();
  // Hand the frame loop to the test: from here on, frames happen only when run() or real() steps them.
  await page.evaluate(() => window.__vt.on());
  await page.waitForFunction(() => window.__vt.pending() > 0, null, { timeout: 30000 });
  await page.waitForTimeout(200);
  await run(page, [16.667, 16.667, 16.667]);
  return { page, errs, reqs };
}

// Expected events in (a, b], from the engine's own slots. Written independently of the app's walker.
const expected = (page, a, b) => page.evaluate(([a, b]) => {
  const M = window.__m1Match(), R = window.__rule, out = [];
  // A call is due when its point's applause ends (R.callAt), up to R.LAG s after its slot, so slots that far back
  // are looked at too.
  for (let k = Math.max(0, Math.floor(a / M.SLOT) - 1 - Math.ceil(R.LAG / M.SLOT)); k <= Math.floor(b / M.SLOT) + 1; k++) {
    const x = M.slot(k), t0 = k * M.SLOT, list = [];
    if (x.type !== 'idle') list.push([t0, 'hit']);
    if (x.call) list.push([R.callAt(M, k), 'call']);
    if (x.applause) list.push([t0, 'applause']);
    const tb = x.T1 || 1.03; if (x.bounce && tb < M.SLOT) list.push([t0 + tb, 'bounce']);
    for (const [at, type] of list) if (at > a && at <= b) out.push({ at, key: k + ':' + type });
  }
  return out.sort((p, q) => p.at - q.at).map(e => e.key);
}, [a, b]);
const keyOf = e => e.k + ':' + e.type;

// Audible plays of one event, from its history (outcome, match time, audio time, audio start): each time it was
// scheduled or said, minus each time a scheduled sound was withdrawn before it started.
const playsOf = e => { let n = 0; for (let i = 0; i < e.h.length; i++) { const o = e.h[i][0]; if (o === 'scheduled' || o === 'said') n++; else if ((o === 'held' || o === 'cancelled') && i > 0 && e.h[i - 1][0] === 'scheduled') n--; } return n; };
// Each withdrawal of a scheduled sound: the audio time it happened and the start the sound had.
const withdrawals = e => e.h.map((x, i) => [x, e.h[i - 1]]).filter(([x, p]) => p && p[0] === 'scheduled' && (x[0] === 'held' || x[0] === 'cancelled')).map(([x]) => ({ audio: x[2], start: x[3] }));
// Rhythm on the audio clock: spacing between consecutive sounds, compared with their spacing in the match.
const rhythm = list => {
  const p = list.filter(e => e.start != null).sort((a, b) => a.at - b.at);
  let n = 0, max = 0, sum = 0;
  for (let i = 1; i < p.length; i++) { const dAt = p[i].at - p[i - 1].at; if (dAt <= 0 || dAt > 3) continue; const err = Math.abs((p[i].start - p[i - 1].start) - dAt); n++; sum += err; if (err > max) max = err; }
  return { pairs: n, maxMs: Math.round(max * 1000), meanMs: n ? Math.round(sum / n * 1000) : null };
};
// Largest number of sounds starting within any 100 ms of audio time.
const burst = list => { const s = list.map(e => e.start).filter(x => x != null).sort((a, b) => a - b); let b = 0; for (let i = 0; i < s.length; i++) { let j = i; while (j < s.length && s[j] - s[i] < 0.1) j++; b = Math.max(b, j - i); } return b; };
const isContact = e => e.type === 'hit' || e.type === 'bounce';

// Clock fidelity and event completeness for one frame schedule.
async function measure(page, label, list, { legacy = false } = {}) {
  const c0 = await clock(page), e0 = await events(page);
  await run(page, list);
  const c1 = await clock(page), e1 = await events(page);
  const wall = list.reduce((a, b) => a + b, 0) / 1000, dSim = c1.simulated - c0.simulated, dActive = c1.active - c0.active, dLost = c1.lost - c0.lost;
  const cap = c0.capSeconds, longest = Math.max(...list), lostExpected = list.reduce((a, d) => a + Math.max(0, d / 1000 - cap), 0);
  const ratio = dSim / dActive;
  const row = { label, frames: list.length, wallSeconds: +wall.toFixed(3), longestFrameMs: Math.round(longest), ratio: +ratio.toFixed(4), lostSeconds: +dLost.toFixed(3), fps: +(list.length / wall).toFixed(2) };
  check(label + ': the clock saw every frame interval', near(dActive, wall, 1e-3) && c1.frames - c0.frames === list.length, JSON.stringify({ dActive, wall, frames: c1.frames - c0.frames }));
  check(label + ': lost time equals the time above the ' + cap + ' s cap', near(dLost, lostExpected, 1e-3), JSON.stringify({ dLost, lostExpected }));
  check(label + ': match time advanced by exactly the time played', near(c1.matchTime - c0.matchTime, dSim, 1e-6), JSON.stringify({ dMatch: c1.matchTime - c0.matchTime, dSim }));
  if (legacy) {
    check(label + ': the legacy rule walks no events (a true negative control)', e1.counts.walked === e0.counts.walked, e1.counts.walked - e0.counts.walked);
    return row;
  }
  if (longest <= 2000) check(label + ': match/wall ratio within 0.98-1.02', ratio >= 0.98 && ratio <= 1.02, ratio);
  // Events: the walker's window moved from e0.cursor to e1.cursor; it must contain exactly the engine's events.
  // The engine's list is built from the walker's own cursor, so a walker that stopped would pass that check with an
  // empty list. The cursor must therefore move with the match clock: it is the match time plus a look-ahead of 0 to 0.6 s.
  const dCursor = e1.cursor - e0.cursor, dMatch = c1.matchTime - c0.matchTime;
  check(label + ': the walker kept pace with the match clock (within the 0.6 s look-ahead)', e0.cursor !== null && Math.abs(dCursor - dMatch) <= 0.6 + 1e-6, JSON.stringify({ dCursor, dMatch }));
  const n = e1.counts.walked - e0.counts.walked;
  const fresh = n > 0 ? e1.log.slice(e1.log.length - n).map(keyOf) : [];
  const want = await expected(page, e0.cursor, e1.cursor);
  const dupes = fresh.length - new Set(fresh).size;
  check(label + ': every event walked once, in order, none missing', n <= 800 && dupes === 0 && JSON.stringify(fresh) === JSON.stringify(want),
    JSON.stringify({ walked: fresh.length, expected: want.length, dupes, firstDiff: fresh.findIndex((k, i) => k !== want[i]) }));
  row.events = n;
  return row;
}

// ---------- D15: the umpire calls the score after the applause ----------
// In an iPhone check the umpire's call and the applause started together at every point's end, the voice only 7 to
// 13 dB above the applause for its first 2.4 s. Now the call is due when the applause ends (window.__rule); the
// scoreboard still changes at the point's end.
// D15a over 240 s of play (virtual frames) every call is walked once, at the rule's time, and every event in order;
// D15b in a real-time session the applause has stopped when the call starts (no overlap, observed on Web Audio);
// D15c the call is at least 15 dB louder than everything else heard while it speaks; D15d the scoreboard shows the new
// score at the point's end, before the call; D15e by the rule, over the whole match, each call starts at least 2 s and
// ends (its whole clip) at least 0.5 s before the next serve, the longest clip fits the rule's 4.5 s, and no applause is
// dropped; D15f a call scheduled while the page is hidden is withdrawn and kept, then played once on return.
async function callTimingChecks(browser, report) {
  const out = report.callTiming = {};
  const dB = p => p > 0 ? +(10 * Math.log10(p)).toFixed(1) : -999;
  const idx = await fetch(BASE + '/audio/umpire/index.json').then(r => r.ok ? r.json() : null).catch(() => null);
  const clips = (idx && idx.calls) || {};

  // ----- D15e: the rule over the whole match (engine slots and the clip list; no app code involved).
  const whole = await page0Rule(browser, clips);
  out.rule = whole;
  check('D15e by the rule, over the whole match: every call starts at least 2 s and ends (its whole clip) at least 0.5 s before the next serve, every clip fits the rule\'s 4.5 s, and no applause is dropped',
    !whole.error && whole.calls > 0 && whole.tooLate.length === 0 && whole.clipMax <= 4.5 && whole.dropped === 0, JSON.stringify(whole));

  // ----- D15a: 240 s of play in virtual 200 ms frames, sound off.
  let { page, errs } = await openPage(browser, '?test=1');
  // The walker's window moves from one cursor to the next; it must hold exactly the events the rule lists (see measure).
  const e0 = await events(page), w0 = e0.counts.walked;
  await run(page, Array(1200).fill(200));
  const e1 = await events(page), got = await walkedSince(page, w0), want = await expected(page, e0.cursor, e1.cursor);
  const T0 = e0.cursor, T1 = e1.cursor;
  const keys = got.map(e => e.k + ':' + e.type), callsGot = got.filter(e => e.type === 'call');
  const rule = await page.evaluate(ks => { const M = window.__m1Match(); return ks.map(k => window.__rule.callAt(M, k)); }, callsGot.map(e => e.k));
  const offRule = callsGot.map((e, i) => ({ id: e.id, at: e.at, rule: rule[i] })).filter(x => Math.abs(x.at - x.rule) > 1e-9);
  const late = await page.evaluate(ks => { const M = window.__m1Match(); return ks.filter(k => M.slot(k).applause).length; }, callsGot.map(e => e.k));
  out.walk = { seconds: +(T1 - T0).toFixed(2), events: got.length, calls: callsGot.length, afterApplause: late, offRule: offRule.slice(0, 3) };
  check('D15a over 240 s of play every call is walked once, due when its point\'s applause ends (by the rule), and every event is walked once, in order, none missing',
    callsGot.length >= 10 && late > 0 && offRule.length === 0 && keys.length === new Set(keys).size && JSON.stringify(keys) === JSON.stringify(want),
    JSON.stringify({ ...out.walk, walked: keys.length, expected: want.length, firstDiff: keys.findIndex((k, i) => k !== want[i]) }));
  const errsA = errs.slice(); await page.close();

  // ----- D15b to D15d: a real-time session with sound on.
  ({ page, errs } = await openPage(browser, '?test=1', { sound: true }));
  const loud = await page.evaluate(() => window.__loudness.start());
  const ids = new Set((await events(page)).log.map(e => e.id)), seen = new Map();
  let secs = 0, points = [];
  for (; secs < 150; secs += 3) {
    await real(page, steady(60, 3));
    for (const e of (await events(page)).log) if (!ids.has(e.id)) seen.set(e.id, e);
    const a = await page.evaluate(() => window.__ctxs[0].currentTime);
    const ks = [...new Set([...seen.values()].filter(e => e.type === 'applause').map(e => e.k))];
    const texts = await page.evaluate(ks => ks.map(k => window.__m1Match().slot(k).call || null), ks);
    points = ks.map((k, i) => ({ k, text: texts[i], app: seen.get('cc:' + k + ':applause'), call: seen.get('cc:' + k + ':call') }))
      .filter(p => p.text && clips[p.text] && p.app && p.call && p.call.start != null && p.call.start + clips[p.text].seconds + 0.2 < a);
    if (points.length >= 4) break;
  }
  const rows = [];
  for (const p of points) {
    const c = clips[p.text], ap = await page.evaluate(id => window.__waEvent(id), p.app.id), cl = await page.evaluate(id => window.__waEvent(id), p.call.id);
    const apStop = ap && ap.starts.filter(s => s.heard).reduce((m, s) => Math.max(m, s.stopAt ?? Infinity), -Infinity);
    const L = await page.evaluate(([a, b]) => window.__loudness.win(a, b), [p.call.start + 0.15, p.call.start + c.speech]);
    const rest = (L.all || 0) - (L.call || 0);
    const t0 = await page.evaluate(k => k * window.__m1Match().SLOT, p.k);
    rows.push({ k: p.k, text: p.text, applause: p.app.outcome, call: p.call.outcome, callAt: +(p.call.at - t0).toFixed(3), applauseStop: apStop, callStart: p.call.start,
      overlap: apStop === -Infinity ? null : +Math.max(0, apStop - p.call.start).toFixed(4), callParts: cl ? cl.starts.length : 0, callHeard: !!cl && cl.starts.length > 0 && cl.starts.every(s => s.heard),
      loud: { windows: L.n, callDb: dB(L.call), restDb: dB(rest), applauseDb: dB(L.applause), snrDb: L.n ? +(dB(L.call) - dB(rest)).toFixed(1) : null } });
  }
  out.points = rows; out.seconds = secs;
  check('D15b at every point\'s end the applause has stopped when the umpire\'s call starts (no overlap, observed on Web Audio), and both are heard',
    rows.length >= 4 && rows.every(r => r.applause === 'scheduled' && r.call === 'scheduled' && r.overlap !== null && r.overlap <= 0.005 && r.callHeard && r.callAt >= 1),
    JSON.stringify(rows.map(r => ({ k: r.k, applause: r.applause, call: r.call, callAt: r.callAt, overlap: r.overlap, callHeard: r.callHeard }))));
  check('D15c while the umpire speaks, the call is at least 15 dB louder than everything else heard at that moment (S3 keeps its 6 dB floor)',
    loud && rows.length >= 4 && rows.every(r => r.loud.windows >= 10 && r.loud.snrDb >= 15), JSON.stringify(rows.map(r => ({ text: r.text, ...r.loud }))));
  const board = await page.evaluate(ks => { const M = window.__m1Match(), d = window.__boardDraws;
    return ks.map(k => { const t0 = k * M.SLOT, changed = JSON.stringify(M.slot(k).boardNow) !== JSON.stringify(M.slot(k - 1).boardNow);
      const first = d.find(x => x >= t0 - 1e-9); return { k, changed, drawnAfter: first === undefined ? null : +(first - t0).toFixed(3), callAfter: +(window.__rule.callAt(M, k) - t0).toFixed(3) }; }); }, rows.map(r => r.k));
  out.board = board;
  // Frames in this headless browser come 15 to 65 ms apart (measured on both builds), so "at the point's end" is taken
  // as within 0.25 s: ten times shorter than the earliest call after an applause (2.5 s).
  check('D15d the scoreboard shows the new score at the point\'s end (repainted within 0.25 s, in its first frames), well before the umpire\'s call',
    board.length >= 4 && board.every(b => b.changed && b.drawnAfter !== null && b.drawnAfter <= 0.25 && b.callAfter >= 1 + b.drawnAfter), JSON.stringify(board));

  // ----- D15f: the page is hidden while a call is scheduled ahead (as T8c does for an applause).
  let f = null;
  for (let tries = 0; tries < 3 && !f; tries++) f = await page.evaluate(async () => {
    for (let i = 0; i < 900; i++) {
      await window.__vt.real([150]);
      const ctx = window.__ctxs[0], T = window.__m1Clock().matchTime, a = ctx.currentTime;
      if (ctx.state !== 'running') continue;
      const e = window.__m1Events(true).log.find(e => e.outcome === 'scheduled' && e.type === 'call' && e.at > T + 0.08 && e.start > a + 0.08);
      const w = e && window.__waEvent(e.id);
      if (!w || !w.starts.length || !w.starts.every(s => s.heard)) continue;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      return { id: e.id, at: e.at, start: e.start, T, audio: a };
    }
    return null;
  });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
  let fRun = false; for (let i = 0; i < 60 && !fRun; i++) { await page.waitForTimeout(25); fRun = await page.evaluate(() => window.__ctxs[0].state === 'running'); }
  await real(page, steady(1000 / 150, 3));
  const fr = f && await page.evaluate(id => window.__waEvent(id), f.id), fj = judge(fr);
  out.hidden = { arm: f, ...fj };
  check('D15f page hidden while a call is scheduled: it is withdrawn and kept, then played once on return',
    !!f && fRun && fj.ok && fj.outcome === 'scheduled', JSON.stringify({ f, fRun, fj, starts: fr && fr.starts }));
  const vtErr = await page.evaluate(() => window.__vt.errors);
  check('D15 no page, console, resource or frame errors in the call timing checks', !errsA.length && !errs.length && !vtErr.length, JSON.stringify(errsA.concat(errs, vtErr).slice(0, 5)));
  await page.close();
}
// The call timing rule over the whole match, from the engine's slots and the clip list.
async function page0Rule(browser, clips) {
  const { page, errs } = await openPage(browser, '?test=1');
  const r = await page.evaluate(clips => {
    const M = window.__m1Match(), R = window.__rule, tooLate = []; let calls = 0, shortened = 0, cut = 0, dropped = 0, withApplause = 0;
    for (let k = 0; k < M.len; k++) { const x = M.slot(k); if (!x.call) continue; calls++;
      const at = R.callAt(M, k), len = clips[x.call] ? clips[x.call].seconds : R.CALL_MAX;
      let j = k + 1; while (j < k + 80 && M.slot(j).type === 'idle') j++; const next = j * M.SLOT;
      if (next - at < 2 || next - (at + len) < 0.5) tooLate.push({ k, text: x.call, at: +(at - k * M.SLOT).toFixed(2), next: +(next - k * M.SLOT).toFixed(2), len });
      if (x.applause) { withApplause++; const w = R.quiet(M, k), plain = Math.min(R.f50(x.pointInfo), Math.max(0.4, w - 0.1)), a = R.applause(M, k);
        if (a < plain - 1e-9) { shortened++; cut = Math.max(cut, plain - a); } if (a <= 0.2) dropped++; } }
    const lens = Object.values(clips).map(c => c.seconds);
    return { calls, withApplause, shortened, maxCut: +cut.toFixed(2), dropped, clipMax: lens.length ? Math.max(...lens) : null, tooLate: tooLate.slice(0, 5) };
  }, clips).catch(e => ({ error: String(e) }));
  await page.close();
  if (errs.length) r.errors = errs.slice(0, 3);
  return r;
}

// ---------- T8: the independent cross-check's findings on revision 2, each in a deterministic scenario ----------
// Each scenario reproduces one finding. On the earlier build (revision 2b) each fails, which shows the check can fail;
// on this build each passes. A sound is judged by what Web Audio was asked to do (see __waEvent), not by the app's
// own records: counted as played means heard (every part of its last scheduling), withdrawn means not heard.
const judge = r => {
  if (!r) return { ok: false, why: 'event not found' };
  const groups = {}; for (const s of r.starts) (groups[s.group] || (groups[s.group] = [])).push(s);
  const heard = Object.values(groups).filter(g => g.some(s => s.heard)), full = heard.filter(g => g.every(s => s.heard));
  const ok = r.outcome === 'scheduled' ? heard.length === 1 && full.length === 1 : heard.length === 0;
  return { ok, outcome: r.outcome, groups: Object.keys(groups).length, heardGroups: heard.length, h: r.h };
};
async function findings(browser, report) {
  const out = report.findings = {};
  let { page, errs } = await openPage(browser, '?test=1', { sound: true });
  const ev = (id, x) => page.evaluate(([id, x]) => window.__waEvent(id, x), [id, x]);
  const settle = async () => { let running = false; for (let i = 0; i < 40 && !running; i++) { await real(page, [50]); running = (await events(page)).audio === 'running'; } return running; };
  await real(page, alternate(150, 300, 2));
  // Arm on a sound scheduled ahead of both clocks (real frames, 150 ms unless `frames` gives others, in turn), then run
  // `act` inside the same task.
  const arm = (types, minLead, act, frames = [150]) => page.evaluate(async ([types, minLead, act, frames]) => {
    for (let i = 0; i < 900; i++) {
      await window.__vt.real([frames[i % frames.length]]);
      const ctx = window.__ctxs[0], T = window.__m1Clock().matchTime, a = ctx.currentTime;
      if (ctx.state !== 'running') continue;
      const e = window.__m1Events(true).log.find(e => e.outcome === 'scheduled' && types.includes(e.type) && e.at > T + minLead && e.start > a + minLead);
      // Only a sound that Web Audio was actually asked to play, through a path that reaches the speakers.
      const w = e && window.__waEvent(e.id);
      if (!w || !w.starts.length || !w.starts.every(s => s.heard)) continue;
      const r = { id: e.id, type: e.type, at: e.at, start: e.start, T, audio: a, parts: w.starts.length };
      if (act === 'suspend') { await ctx.suspend(); r.audioStopped = ctx.currentTime; await window.__vt.real([Math.ceil((e.at - T) * 1000) + 60]); r.T2 = window.__m1Clock().matchTime; }
      if (act === 'rain') { const s = document.getElementById('f30Weather'); s.value = 'rain'; s.dispatchEvent(new Event('change', { bubbles: true })); r.audioRain = ctx.currentTime;
        while (ctx.currentTime < e.start + 0.03) await new Promise(q => setTimeout(q, 4)); }
      if (act === 'hide') { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange')); r.audioHidden = ctx.currentTime; }
      return r;
    }
    return null;
  }, [types, minLead, act, frames]);

  // T8a (finding 1): the audio clock stops just after a sound is scheduled, and the next frame takes the match clock
  // past the sound's time. The sound must be withdrawn (it never played), then played once or expired.
  const a1 = await arm(['hit', 'bounce'], 0.05, 'suspend');
  await page.evaluate(() => window.__ctxs[0].resume()); const a1run = await settle(); await real(page, steady(1000 / 150, 1));
  const a1r = a1 && await ev(a1.id), a1j = judge(a1r);
  check('T8a audio stops just after a sound is scheduled (match clock passes it): it is withdrawn, then played once or expired, never counted as played unheard',
    !!a1 && a1.T2 > a1.at && a1run && a1j.ok, JSON.stringify({ a1, a1j, starts: a1r && a1r.starts }));
  out.audioStopsAfterScheduling = { arm: a1, ...a1j };

  // T8b (finding 3): rain starts while a sound is scheduled ahead, and the sound's start passes before the next frame.
  const b1 = await arm(['hit', 'bounce'], 0.08, 'rain');
  await real(page, steady(1000 / 150, 1));
  await page.evaluate(() => { const s = document.getElementById('f30Weather'); s.value = 'sunny'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  let b1clear = false; for (let i = 0; i < 160 && !b1clear; i++) { await real(page, [150]); b1clear = (await clock(page)).reasons.length === 0; }
  await settle(); await real(page, steady(1000 / 150, 1.5));
  const b1r = b1 && await ev(b1.id), b1j = judge(b1r);
  check('T8b rain starts while a sound is scheduled ahead: it is withdrawn before the sound goes quiet, then played once after the rain',
    !!b1 && b1clear && b1j.ok, JSON.stringify({ b1, b1clear, b1j, starts: b1r && b1r.starts }));
  out.rainWhileScheduled = { arm: b1, ...b1j };

  // T8c (finding 4): the page is hidden as a real browser does it (no frames while hidden) while an applause is
  // scheduled ahead. It must be withdrawn and kept (the match clock is frozen), then played once on return.
  // An applause is always due at a slot's start, and a slot (1.35 s) is exactly nine 150 ms frames, so with 150 ms
  // frames every applause is reached at the same point of a frame: in some runs always too late to be 80 ms ahead, and
  // no applause is ever armed (observed on an earlier build and on this one). Frames of 150 and 170 ms in turn reach each
  // applause at a different point.
  const c1 = await arm(['applause'], 0.08, 'hide', [150, 170]);
  await page.waitForTimeout(1500);
  await page.evaluate(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
  let c1run = false; for (let i = 0; i < 60 && !c1run; i++) { await page.waitForTimeout(25); c1run = await page.evaluate(() => window.__ctxs[0].state === 'running'); }
  await real(page, steady(1000 / 150, 2));
  const c1r = c1 && await ev(c1.id), c1j = judge(c1r);
  // Withdrawn before it started, kept (scheduled again after the return), and the one heard is that last scheduling.
  const c1h = c1r ? c1r.h : [], c1held = c1h.findIndex(q => q[0] === 'held'), c1last = c1h[c1h.length - 1];
  const c1kept = !!c1r && c1held > 0 && c1h[c1held][2] < c1h[c1held][3] && c1last[0] === 'scheduled' && c1h.length - 1 > c1held
    && c1r.starts.filter(s => s.heard).every(s => Math.abs(s.when - c1last[3]) < 0.0005);
  check('T8c page hidden (no frames, as in a real browser) while an applause is scheduled: it is withdrawn and kept, then played once on return',
    !!c1 && c1run && c1j.ok && c1kept, JSON.stringify({ c1, c1run, c1j, c1kept, starts: c1r && c1r.starts }));
  out.hiddenPage = { arm: c1, ...c1j };

  // T8e (finding 6): sound comes back just before a contact. The contact must not be skipped.
  await page.evaluate(() => document.getElementById('volume').click());
  await real(page, alternate(150, 150, 3));
  const e1 = await page.evaluate(async () => {
    const M = window.__m1Match();
    for (let i = 0; i < 900; i++) {
      await window.__vt.real([150]);
      const T = window.__m1Clock().matchTime, h = window.__m1Clock().horizonMs / 1000;
      for (let k = Math.floor(T / M.SLOT); k <= Math.floor(T / M.SLOT) + 1; k++) {
        const x = M.slot(k), t0 = k * M.SLOT, list = [];
        if (x.type !== 'idle') list.push([t0, 'hit']);
        const tb = x.T1 || 1.03; if (x.bounce && tb < M.SLOT) list.push([t0 + tb, 'bounce']);
        for (const [at, type] of list) if (at > T + 0.03 && at < T + Math.min(h, 0.2)) { document.getElementById('volume').click(); return { id: 'cc:' + k + ':' + type, at, T, h }; }
      }
    }
    return null;
  });
  // A phone draws about 60 frames a second while its audio clock restarts (about 50 ms here).
  await real(page, steady(60, 0.6)); await settle(); await real(page, steady(1000 / 150, 0.5));
  const e1r = e1 && await ev(e1.id), e1j = judge(e1r);
  check('T8e sound turned back on just before a contact: the contact is not skipped (walked after unmuting, and heard once)',
    !!e1 && e1r && e1r.h[0][1] > e1.T + 1e-9 && e1j.ok && e1j.outcome === 'scheduled', JSON.stringify({ e1, e1j, starts: e1r && e1r.starts }));
  out.unmuteLookAhead = { arm: e1, ...e1j };

  // T8f (finding 9): an output timestamp that no longer agrees with the audio clock (as after a stop) must not delay
  // sounds. Each contact scheduled ahead keeps its lead over the audio clock: its match-time lead.
  await page.evaluate(() => { const c = window.__ctxs[0], f = c.getOutputTimestamp.bind(c); c.getOutputTimestamp = () => { const o = f(); return { contextTime: o.contextTime, performanceTime: o.performanceTime - 3000 }; }; });
  const f0 = (await events(page)).counts.walked; await real(page, steady(1000 / 150, 8));
  let fl = (await walkedSince(page, f0)).filter(e => isContact(e) && e.h.some(x => x[0] === 'scheduled')), fx = 0;
  // The match has 8.1 s breaks with no contact (six idle slots at the end of a game), and an 8 s window can fall on
  // one: the window then runs on, a second at a time, until 3 contacts have been walked (at most 22 s more).
  for (; fx < 22 && fl.length < 3; fx++) { await real(page, steady(1000 / 150, 1)); fl = (await walkedSince(page, f0)).filter(e => isContact(e) && e.h.some(x => x[0] === 'scheduled')); }
  await page.evaluate(() => { delete window.__ctxs[0].getOutputTimestamp; });
  const leads = fl.map(e => { const s = e.h.find(x => x[0] === 'scheduled'); return { id: e.id, lead: s[3] - s[2], want: Math.max(0, e.at - s[1]) }; });
  check('T8f a stale output timestamp does not delay sounds (each keeps its match-time lead within 60 ms)',
    leads.length >= 3 && leads.every(l => Math.abs(l.lead - l.want) <= 0.06), JSON.stringify(leads.slice(0, 6)));
  out.staleTimestamp = { contacts: leads.length, worstMs: Math.round(Math.max(0, ...leads.map(l => Math.abs(l.lead - l.want))) * 1000), extraSeconds: fx };

  // T8g (finding 8, third part): the mute and play buttons do not cost match time.
  const g0 = await clock(page);
  await run(page, [500]);
  for (const [btn, n] of [['volume', 2], ['volume', 2], ['toggle', 2], ['toggle', 2]]) { await page.evaluate(b => document.getElementById(b).click(), btn); await run(page, Array(n).fill(500)); }
  const g1 = await clock(page), gAdv = g1.matchTime - g0.matchTime;
  check('T8g the mute and play buttons cost no match time (3.5 s played over 4.5 s with 1 s paused)', near(gAdv, 3.5, 1e-6) && near(g1.lost - g0.lost, 0, 1e-9), JSON.stringify({ gAdv, lost: g1.lost - g0.lost }));
  out.buttons = { advanced: gAdv };

  // T8h (finding 7): why two umpire calls, or a call and a later shot, can never be due in one pass with this engine.
  // Each call is due when its point's applause ends (window.__rule), so the gaps are measured from that time.
  const calls = await page.evaluate(() => {
    const M = window.__m1Match(), R = window.__rule, ks = []; for (let k = 0; k < M.len; k++) if (M.slot(k).call) ks.push(k);
    let gap = Infinity, next = Infinity, withShot = 0;
    for (let i = 0; i < ks.length; i++) { const at = R.callAt(M, ks[i]); if (i) gap = Math.min(gap, at - R.callAt(M, ks[i - 1])); if (M.slot(ks[i]).type !== 'idle') withShot++; let j = ks[i] + 1; while (j < M.len && M.slot(j).type === 'idle') j++; if (j < M.len) next = Math.min(next, j * M.SLOT - at); }
    return { calls: ks.length, minGapSeconds: gap, minToNextShotSeconds: next, callsWithShot: withShot };
  });
  check('T8h umpire calls: never two within their 1.5 s expiry plus a 2 s frame, never a shot in the same slot or within 2 s after',
    calls.calls > 0 && calls.minGapSeconds > 3.5 && calls.minToNextShotSeconds > 2 && calls.callsWithShot === 0, JSON.stringify(calls));
  out.calls = calls;
  // T8i (finding 8, first part): a sound too quiet to play is recorded as silent, not as played. The crowd volume is
  // forced to 0 (test only: the menu's lowest is 0.7), so an applause has nothing to play.
  const crowd = v => page.evaluate(v => { const el = document.getElementById('f30Crowd'); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; }, v);
  await crowd('0'); const i0 = (await events(page)).counts.walked;
  const i1 = await page.evaluate(async w0 => {
    for (let i = 0; i < 900; i++) {
      await window.__vt.real([150]);
      const E = window.__m1Events(true), n = E.counts.walked - w0, T = window.__m1Clock().matchTime;
      const e = (n > 0 ? E.log.slice(E.log.length - n) : []).find(e => e.type === 'applause' && e.at < T - 0.2);
      if (e) return window.__waEvent(e.id);
    }
    return null;
  }, i0);
  await crowd('0.92');
  check('T8i a sound too quiet to play (crowd volume 0) is recorded as silent, not as played, and nothing is started',
    !!i1 && i1.outcome === 'silent' && i1.starts.length === 0, JSON.stringify(i1 && { id: i1.id, outcome: i1.outcome, h: i1.h, starts: i1.starts }));
  out.tooQuiet = i1 && { id: i1.id, outcome: i1.outcome, parts: i1.starts.length };
  // Last, because it leaves Centre Court for the grounds.
  // T8d (finding 5): the listener moves while an applause is playing: from the grounds into the air at the start of a
  // drone flight (the sound zone stays the same). The applause already playing must carry on, as it did before M1.
  // Walking mode, then a walk to the Championship clock, so the listener is outdoors on foot when the drone flight starts.
  const d0 = await page.evaluate(() => { const b = document.querySelector('#groundsNav [data-mode="walk"]'); if (!b) return 'no walk button'; b.click(); return 'ok'; });
  await real(page, steady(1000 / 150, 6));
  const dClock = await page.evaluate(() => { const z = document.querySelector('#groundsNav [data-zone="clock"]'); if (!z) return 'no clock button'; z.click(); return document.querySelector('#groundsNav strong')?.textContent || 'ok'; });
  await real(page, steady(1000 / 150, 6));
  const d1 = await page.evaluate(async () => {
    for (let i = 0; i < 1200; i++) {
      await window.__vt.real([150]);
      const ctx = window.__ctxs[0], a = ctx.currentTime;
      // The latest applause that started in the last second.
      const e = window.__m1Events(true).log.filter(e => e.type === 'applause' && e.outcome === 'scheduled' && e.start < a - 0.05 && e.start > a - 1).pop();
      if (!e) continue;
      const r = window.__waEvent(e.id); if (!r || !r.starts.length || !r.starts.every(s => s.heard && s.stopAt !== null && s.stopAt > a + 1.2)) continue;
      const z = document.querySelector('#groundsNav [data-zone="queue"]'); if (!z) return { error: 'no zone button' };
      z.click(); return { id: e.id, start: e.start, audioMove: ctx.currentTime, to: document.querySelector('#groundsNav strong')?.textContent || null };
    }
    return null;
  });
  await real(page, steady(1000 / 150, 1));
  const d1r = d1 && !d1.error && await ev(d1.id, d1.audioMove + 0.2);
  check('T8d listener moves while an applause plays (a drone flight starts; same sound zone): the applause carries on',
    !!d1r && d1r.starts.length > 0 && d1r.starts.every(s => s.later), JSON.stringify({ d0, dClock, d1, starts: d1r && d1r.starts }));
  out.listenerMove = { d0, dClock, arm: d1, parts: d1r ? d1r.starts.length : 0, carriedOn: !!d1r && d1r.starts.every(s => s.later) };

  const vtErr = await page.evaluate(() => window.__vt.errors);
  check('T8 no page, console, resource or frame errors', !errs.length && !vtErr.length, JSON.stringify(errs.concat(vtErr).slice(0, 5)));
  await page.close();
}
const walkedSince = async (page, w0) => { const e = await events(page); const n = e.counts.walked - w0; return n > 0 ? e.log.slice(e.log.length - n) : []; };

// ---------- D16: the ball kids run without a sound ----------
// An "electric" crackle was heard on an iPhone. Isolating each sound found
// one sound of that kind: each time a ball kid starts to run (or to feed a ball), four 40 ms bursts of high-passed
// synthetic noise, 10 dB above the crowd at 2-16 kHz. That sound is removed; the ball kids' movement and the Ball kids
// setting are unchanged. The test finds the ball kids in the 3D scene by name ("Ball kids"), through three.js's own
// developer-tools hook (window.__scenes, in the test driver), so the app needs no test code for it.
// D16a no noise burst starts while the ball kids run, and the match sounds still play; D16b the ball kids still run;
// D16c with Ball kids off they stay in place and make no sound, as before.
async function ballKidChecks(browser, report) {
  const { page, errs } = await openPage(browser, '?test=1', { sound: true });
  // Where each ball kid stands (the groups under "Ball kids"), and the sources started so far.
  const sample = () => page.evaluate(() => {
    let g = null; for (const s of window.__scenes) { g = s.getObjectByName('Ball kids'); if (g) break; }
    return { kids: g ? g.children.filter(c => c.isGroup).map(c => [c.position.x, c.position.z]) : null, starts: window.__wa.starts.length };
  });
  const bursts = (from) => page.evaluate(n => {
    const s = window.__wa.starts.slice(n);
    return { burst: s.filter(x => x.src.buffer && Math.abs(x.src.buffer.duration - 0.04) < 0.002).length, other: s.filter(x => !(x.src.buffer && Math.abs(x.src.buffer.duration - 0.04) < 0.002)).length };
  }, from);
  const play = async (secs) => {
    const first = await sample(), out = { first, samples: [first] };
    for (let t = 0; t < secs; t += 20 / 30) { await run(page, Array(20).fill(1000 / 30)); out.samples.push(await sample()); }
    if (!first.kids) return { error: 'no "Ball kids" group found in the scene', ...out };
    // How far each kid went from where it stood at the start, and how many separate runs (left by over 1 m, then back
    // within 5 cm) the kids made.
    let maxAway = 0, runs = 0;
    first.kids.forEach((home, i) => { let away = false;
      for (const s of out.samples) { const d = Math.hypot(s.kids[i][0] - home[0], s.kids[i][1] - home[1]); maxAway = Math.max(maxAway, d);
        if (!away && d > 1) { away = true; runs++; } else if (away && d < 0.05) away = false; } });
    return { maxAway, runs, kids: first.kids.length, sound: await bursts(first.starts) };
  };
  const on = await play(60);
  check('D16a ball kids on, sound on, 60 s of play at Centre Court: no noise burst (a 40 ms synthetic buffer) starts, and the match sounds still play',
    !on.error && on.sound.burst === 0 && on.sound.other > 20, JSON.stringify({ error: on.error, sound: on.sound }));
  check('D16b the ball kids still run: in the same 60 s, kids leave their places by more than 1 m and come back, at least twice',
    !on.error && on.kids > 0 && on.maxAway > 1 && on.runs >= 2, JSON.stringify({ error: on.error, kids: on.kids, maxAway: on.maxAway, runs: on.runs }));
  await page.evaluate(() => { const s = document.getElementById('f30Kids'); s.value = 'off'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  const off = await play(30);
  await page.evaluate(() => { const s = document.getElementById('f30Kids'); s.value = 'on'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  check('D16c with Ball kids set to Off, the kids stay in place for 30 s and nothing of theirs is heard (as before)',
    !off.error && off.maxAway <= 0.01 && off.sound.burst === 0 && off.sound.other > 10, JSON.stringify({ error: off.error, maxAway: off.maxAway, sound: off.sound }));
  const vtErr = await page.evaluate(() => window.__vt.errors);
  check('D16 no page, console, resource or frame errors in the ball kid checks', !errs.length && !vtErr.length, JSON.stringify(errs.concat(vtErr).slice(0, 5)));
  report.ballKids = { on: { sound: on.sound, maxAway: on.maxAway, runs: on.runs, kids: on.kids }, off: { sound: off.sound, maxAway: off.maxAway } };
  await page.close();
}

// ---------- S: the umpire's recorded calls ----------
// The calls are clips (app/audio/umpire), played on the audio clock like the other
// match sounds. S1 the clip set; S2 nothing loads before sound is on, then only what is near; S3 each call plays its own
// clip, on time, heard to its end, with no device speech, and how loud it is against the rest of the mix; S4 and S5
// calls switched off while a clip is scheduled or playing; S6 a device voice chosen in the Umpire voice menu; S7 the
// device voice when the clips cannot be loaded; S8 the synthetic grunt gone; S9 "One game all".
// ----- H: the silent-mode hint for iPhone and iPad listeners.
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
async function hintChecks(browser, report) {
  const hint = page => page.evaluate(() => {
    const el = document.getElementById('m1SilentHint'), b = document.getElementById('volume');
    if (!el) return null;
    const r = el.getBoundingClientRect(), v = b.getBoundingClientRect();
    // Controls the hint covers (any visible button, link, menu or field it overlaps).
    const covers = [...document.querySelectorAll('button,a,select,input,summary,[role="button"]')].filter(c => {
      const q = c.getBoundingClientRect(); return q.width && q.height && q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top && getComputedStyle(c).visibility !== 'hidden';
    }).map(c => c.id || c.textContent.trim().slice(0, 20) || c.tagName);
    return { text: el.textContent, role: el.getAttribute('role'), covers, top: r.top, bottom: r.bottom, left: r.left, right: r.right,
      speakerBottom: v.bottom, speakerRight: v.right, vw: innerWidth, vh: innerHeight, shown: getComputedStyle(el).display !== 'none' && r.width > 0 };
  });
  const out = {};
  // H1 and H2: an emulated iPhone.
  let { page, errs } = await openPage(browser, '?test=1', { sound: true, ua: IPHONE_UA });
  await run(page, [16.667, 16.667]);
  const h = await hint(page);
  out.iphone = h;
  check('H1 on an iPhone, turning sound on shows "No sound? Turn off silent mode." below the speaker, as a status message, inside the screen, covering no control',
    !!h && h.text === 'No sound? Turn off silent mode.' && h.role === 'status' && h.shown && h.top >= h.speakerBottom &&
    Math.abs(h.right - h.speakerRight) <= 2 && h.left >= 0 && h.bottom <= h.vh && h.covers.length === 0, JSON.stringify(h));
  await page.waitForTimeout(8300);
  await run(page, [16.667]);
  const after = await hint(page);
  await page.locator('#volume').click(); await run(page, [16.667]);
  await page.locator('#volume').click(); await run(page, [16.667, 16.667]);
  const again = await hint(page);
  out.after8s = after; out.again = again;
  check('H2 the hint, once shown, goes after 8 s, and turning sound off and on again in the same visit does not bring it back', !!h && after === null && again === null, JSON.stringify({ shown: !!h, after, again }));
  const e1 = errs.slice(); await page.close();
  // H3: a tap dismisses it at once (a fresh visit).
  ({ page, errs } = await openPage(browser, '?test=1', { sound: true, ua: IPHONE_UA }));
  await run(page, [16.667, 16.667]);
  const before = await hint(page);
  if (before) { await page.locator('#m1SilentHint').click(); await run(page, [16.667]); }
  const tapped = await hint(page);
  check('H3 a tap on the hint dismisses it at once', !!before && tapped === null, JSON.stringify({ before: !!before, tapped }));
  const e3 = errs.slice(); await page.close();
  // H4: other devices (this desktop browser) never show it.
  ({ page, errs } = await openPage(browser, '?test=1', { sound: true }));
  await run(page, [16.667, 16.667]);
  const desk = await hint(page);
  check('H4 on other devices (this desktop browser), turning sound on shows no hint', desk === null, JSON.stringify(desk));
  check('H no page errors in the hint checks', e1.length + e3.length + errs.length === 0, JSON.stringify(e1.concat(e3, errs).slice(0, 5)));
  await page.close();
  report.silentHint = out;
}

// ---------- D17: the Device test button only for testers ----------
// An iPhone check found a "Device test" button on the landing page and in the theatre header: a measuring tool for
// testers, shown to every visitor since F83. It now appears only when the address has test=1. The ?test=1 HUD, its
// Results button, the panel and window.__f75QA (which the P0-b and render-profile runs read) are as before.
// D17a the normal link shows no such button, on the landing page or in the theatre; D17b with ?test=1 the button is in
// both places, and it and the HUD's Results button open the panel.
async function deviceTestChecks(browser, report) {
  const look = page => page.evaluate(() => {
    const named = sel => [...document.querySelectorAll(sel)].filter(b => b.textContent.trim() === 'Device test');
    const p = document.getElementById('f75Panel');
    return { landing: named('#landing .ld-options button').length, theatre: named('#theatre .header-tools button').length, anywhere: named('button').length,
      panelHidden: p ? p.hidden : null, qa: typeof window.__f75QA?.snapshot === 'function', hud: !!document.getElementById('f82HUD') };
  });
  const visit = async (query, during = async () => {}) => {
    const page = await browser.newPage({ viewport: { width: 480, height: 360 } }), errs = [];
    page.on('pageerror', e => errs.push('pageerror ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errs.push('console ' + m.text().slice(0, 300)); });
    await page.goto(BASE + '/index.html' + query, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__f75QA && document.querySelector('.ld-quick [data-go="cc"]'), null, { timeout: 60000 });
    const landing = await look(page), atLanding = await during(page, 'landing');
    await page.locator('.ld-quick [data-go="cc"]').click();
    await page.waitForFunction(() => document.getElementById('landing').hidden && document.getElementById('boot').hidden, null, { timeout: 90000 });
    await page.waitForTimeout(500);
    const theatre = await look(page), atTheatre = await during(page, 'theatre');
    await page.close();
    return { errs, landing, theatre, atLanding, atTheatre };
  };
  // D17a: the normal link.
  const a = await visit('');
  check('D17a on the normal link no "Device test" button is shown, on the landing page or in the theatre; the panel stays closed, and the measuring hooks are still there',
    a.landing.anywhere === 0 && a.theatre.anywhere === 0 && a.landing.panelHidden === true && a.theatre.panelHidden === true && a.landing.qa && a.theatre.qa && !a.theatre.hud,
    JSON.stringify({ landing: a.landing, theatre: a.theatre }));
  // D17b: the testers' link. Each button opens the panel (its own handler), then the panel is closed again.
  const opens = async (page, sel) => {
    await page.evaluate(s => { const b = [...document.querySelectorAll(s)].find(x => x.textContent.trim() === 'Device test' || x.textContent.trim() === 'Results'); if (b) b.click(); }, sel);
    const open = await page.evaluate(() => document.getElementById('f75Panel')?.hidden === false);
    await page.evaluate(() => document.getElementById('f75Close')?.click());
    return open;
  };
  const b = await visit('?test=1', async (page, where) => where === 'landing'
    ? { button: await opens(page, '#landing .ld-options button') }
    : { button: await opens(page, '#theatre .header-tools button'), results: await opens(page, '#f82HUD button') });
  check('D17b with ?test=1 the "Device test" button is on the landing page and in the theatre, and it and the Results button open the panel',
    b.landing.landing === 1 && b.theatre.theatre === 1 && b.theatre.hud && b.atLanding.button === true && b.atTheatre.button === true && b.atTheatre.results === true,
    JSON.stringify({ landing: b.landing, theatre: b.theatre, atLanding: b.atLanding, atTheatre: b.atTheatre }));
  check('D17 no page errors in the Device test checks', !a.errs.length && !b.errs.length, JSON.stringify(a.errs.concat(b.errs).slice(0, 5)));
  report.deviceTest = { normal: { landing: a.landing, theatre: a.theatre }, test: { landing: b.landing, theatre: b.theatre, opens: { landing: b.atLanding, theatre: b.atTheatre } } };
}

// ---------- C: the court sounds ----------
// Recordings of racket hits, ball bounces on grass, applause and the crowd's murmur (app/audio/court, cut from
// CC0 recordings) in place of the synthetic sounds. C1 nothing loads before sound is on,
// then the ball sounds first; C2 the clip set and its sources; C3 each hit and bounce plays one recording of its own
// kind, its contact 2 ms after its scheduled time; C4 at Centre Court each is placed at the seat (a low-pass and a
// reverberation send from one distance); C5 applause is one recording, faded out, with no added noise; C6 the murmur
// loops the recording under the same level rules; C7 the synthetic sounds when the recordings cannot be loaded; C8 the
// reverberation ends with the match sound.
async function courtChecks(browser, report) {
  const out = report.court = {};
  const crypto = require('node:crypto');
  const state = page => page.evaluate(() => window.__m1Court ? window.__m1Court() : null);
  const courtReqs = reqs => reqs.filter(u => u.startsWith('/audio/court/'));
  const total = s => s && s.decoded ? Object.values(s.decoded).reduce((a, b) => a + b, 0) : 0;
  const idx = await fetch(BASE + '/audio/court/index.json').then(r => r.ok ? r.json() : null).catch(() => null);
  const list = (idx && Array.isArray(idx.clips)) ? idx.clips : [], byFile = new Map(list.map(c => ['/audio/court/' + c.file, c]));

  // ----- C1 (first, while sound is still off).
  let { page, errs, reqs } = await openPage(browser, '?test=1');
  await run(page, steady(30, 10));
  const before = courtReqs(reqs).length, st0 = await state(page);
  await page.locator('#volume').click();
  let st1 = null;
  for (let i = 0; i < 40; i++) { await real(page, steady(30, 0.5)); st1 = await state(page); if (list.length && total(st1) === list.length) break; }
  const after = courtReqs(reqs), order = after.map(u => u === '/audio/court/index.json' ? 'index' : (byFile.get(u) || { kind: '?' }).kind);
  const lastBall = order.reduce((m, k, i) => (k === 'hit' || k === 'bounce') ? i : m, -1), firstOther = order.findIndex(k => k === 'applause' || k === 'murmur');
  const c1 = { before, stateBefore: st0 && st0.state, requests: after.length, order: order.join(' '), state: st1 };
  check('C1 nothing of the court sounds loads while sound is off; with sound on, the index loads once, then each clip once, every ball sound before any applause or murmur, and all decode',
    !!idx && list.length > 0 && before === 0 && !!st0 && st0.state === 'idle' && order[0] === 'index' && after.length === new Set(after).size && after.length === list.length + 1 && !order.includes('?')
    && lastBall > 0 && firstOther > lastBall && !!st1 && st1.state === 'ready' && total(st1) === list.length, JSON.stringify(c1));
  out.loading = c1;

  // ----- C2: the clip set.
  let bytes = 0; const shaBad = [];
  for (const c of list) {
    const b = Buffer.from(await (await fetch(BASE + '/audio/court/' + c.file)).arrayBuffer()); bytes += b.length;
    if (b.length !== c.bytes || crypto.createHash('sha256').update(b).digest('hex') !== c.sha256) shaBad.push(c.name);
  }
  // Decoded here by the page's own audio context (the same decoder as the app's): length, channels, fingerprint, and
  // a ball sound's contact (its first sample at a fifth of its peak within 150 ms).
  const dec = await page.evaluate(async list => {
    const ctx = window.__ctxs[0], o = {};
    for (const c of list) {
      try {
        const b = await ctx.decodeAudioData(await (await fetch('audio/court/' + c.file)).arrayBuffer()), d = b.getChannelData(0), n = Math.min(d.length, Math.round(b.sampleRate * 0.15));
        let p = 0, i = 0; for (let k = 0; k < n; k++) p = Math.max(p, Math.abs(d[k])); while (i < n && Math.abs(d[i]) < p * 0.2) i++;
        o[c.name] = { dur: b.duration, ch: b.numberOfChannels, fp: window.__fpOf(b), contact: i / b.sampleRate };
      } catch (e) { o[c.name] = { error: String(e) }; }
    }
    return o;
  }, list);
  const isBall = c => c.kind === 'hit' || c.kind === 'bounce';
  const srcBad = list.filter(c => { const s = idx && idx.sources && idx.sources[String(c.source)]; return !s || s.licence !== 'CC0 1.0' || !s.author || !s.title || !/^https:\/\/freesound\.org\/people\/[^/]+\/sounds\/\d+\/$/.test(s.page || '') || !/^[0-9a-f]{64}$/.test(s.sha256 || ''); }).map(c => c.name);
  const decBad = list.filter(c => { const d = dec[c.name]; return !d || d.error || d.ch !== c.channels || Math.abs(d.dur - c.duration) > 0.03 || (isBall(c) && Math.abs(d.contact - 0.004) > 0.0015); })
    .map(c => ({ name: c.name, listed: c.duration, ...dec[c.name] }));
  const kinds = {}; for (const c of list) { const k = c.kind === 'hit' ? 'hit:' + c.type : c.kind; kinds[k] = (kinds[k] || 0) + 1; }
  check('C2 the court sounds are recordings of ground strokes, serves, volleys, bounces, applause and the murmur, each as listed (bytes, sha256), from a CC0 source named with its author, title and page, and each decodes here to its listed length (within 30 ms) and channels, a ball sound with its contact 4 ms in (within 1.5 ms)',
    !!idx && kinds['hit:ground'] >= 3 && kinds['hit:serve'] >= 2 && kinds['hit:volley'] >= 2 && kinds.bounce >= 3 && kinds.applause >= 3 && kinds.murmur === 1 && shaBad.length === 0 && srcBad.length === 0 && decBad.length === 0,
    JSON.stringify({ kinds, shaBad, srcBad, decBad: decBad.slice(0, 4) }));
  out.clips = { kinds, files: list.length, bytes, sources: idx && idx.sources ? Object.keys(idx.sources).length : 0 };

  // ----- C3 to C6: a Centre Court session with the recordings ready.
  const clipOf = {}; for (const c of list) if (dec[c.name] && dec[c.name].fp) clipOf[dec[c.name].fp] = c;
  const ids = new Set((await events(page)).log.map(e => e.id)), seen = new Map();
  let secs = 0;
  for (; secs < 150; secs += 3) {
    await real(page, alternate(150, 300, 3));
    for (const e of (await events(page)).log) if (!ids.has(e.id)) seen.set(e.id, e);
    const p = [...seen.values()].filter(e => e.outcome === 'scheduled');
    if (p.filter(e => e.type === 'hit').length >= 16 && p.filter(e => e.type === 'bounce').length >= 8 && p.filter(e => e.type === 'applause').length >= 3) break;
  }
  const played = [...seen.values()].filter(e => e.outcome === 'scheduled' && (e.type === 'hit' || e.type === 'bounce' || e.type === 'applause'));
  const strokes = await page.evaluate(ks => ks.map(k => window.__m1Match().slot(k).type), played.map(e => e.k));
  const rows = [];
  for (let i = 0; i < played.length; i++) {
    const e = played[i], r = await page.evaluate(id => window.__waEvent(id), e.id), parts = r ? r.starts : [];
    const want = e.type === 'bounce' ? 'bounce' : e.type === 'applause' ? 'applause' : strokes[i] === 'serve' ? 'serve' : strokes[i] === 'volley' ? 'volley' : 'ground';
    const c = parts.length === 1 ? clipOf[parts[0].fp] : null, one = parts.length === 1 ? parts[0] : null;
    rows.push({ id: e.id, type: e.type, want, parts: parts.length, clip: c ? c.name : null,
      kindOk: !!c && (want === 'bounce' ? c.kind === 'bounce' : want === 'applause' ? c.kind === 'applause' : c.kind === 'hit' && c.type === want),
      heard: parts.length > 0 && parts.every(x => x.heard), offset: one ? one.offset : null, contact: c && dec[c.name] ? dec[c.name].contact : null,
      start: one ? one.when : null, sched: e.start, stopAt: one ? one.stopAt : null, dur: one ? one.dur : null,
      fades: e.type === 'applause' ? await page.evaluate(id => window.__waFades(id), e.id) : null,
      seat: e.type === 'applause' ? null : await page.evaluate(id => window.__waSeat(id), e.id) });
  }
  const ball = rows.filter(x => x.type !== 'applause'), nHit = ball.filter(x => x.type === 'hit').length, nBounce = ball.filter(x => x.type === 'bounce').length;
  const c3bad = ball.filter(x => !(x.parts === 1 && x.kindOk && x.heard && x.offset !== null && x.contact !== null && Math.abs(x.offset - (x.contact - 0.002)) < 1e-6 && x.sched != null && Math.abs(x.start - x.sched) < 0.0005));
  const used = k => new Set(ball.filter(x => x.want === k && x.clip).map(x => x.clip)).size;
  check('C3 every hit and bounce played is one recording of its own kind (ground stroke, serve, volley or bounce), heard, started at its scheduled time with the contact 2 ms later; no synthetic part',
    nHit >= 16 && nBounce >= 8 && c3bad.length === 0, JSON.stringify({ seconds: secs, hits: nHit, bounces: nBounce, bad: c3bad.slice(0, 3) }));
  check('C3 the recordings take turns: at least 3 different ground strokes and 3 different bounces are heard',
    used('ground') >= 3 && used('bounce') >= 3, JSON.stringify({ ground: used('ground'), bounce: used('bounce'), serve: used('serve'), volley: used('volley') }));
  // C4: the low-pass and the send must come from one distance d: send = min(0.3, 0.04 + d/250), cutoff = 20 kHz
  // x e^(-d/80) within 4.5 to 20 kHz. Both are read back from the graph; d is recovered from the send.
  const cutOf = d => Math.max(4500, Math.min(20000, 20000 * Math.exp(-d / 80)));
  const c4 = ball.map(x => {
    const s = x.seat; if (!s || s.send === null || s.cutoff === null) return { id: x.id, seat: s, ok: false };
    const d = s.send < 0.3 - 1e-6 ? (s.send - 0.04) * 250 : null;
    return { id: x.id, send: +s.send.toFixed(5), cutoff: Math.round(s.cutoff), d: d === null ? '>=65' : +d.toFixed(2),
      ok: s.outs === 2 && s.type === 'lowpass' && Math.abs(s.q + 3) < 1e-6 && s.lastIsDirect && s.conv && s.normalize === false && Math.abs(s.irSeconds - 1.2) < 0.01 && s.irChannels === 2 && s.sameBus
        && s.send >= 0.04 - 1e-6 && s.send <= 0.3 + 1e-6 && (d === null ? s.cutoff <= cutOf(65) + 1 : Math.abs(s.cutoff - cutOf(d)) <= Math.max(1, cutOf(d) * 0.001)) };
  });
  const sends = [...new Set(c4.filter(x => x.ok).map(x => x.send))];
  check('C4 at Centre Court each hit and bounce is heard from the seat: a low-pass and a reverberation send set from one distance (further: duller, more reverberation), the 1.2 s reverberation on the same bus as the sound, the direct sound the voice\'s last connection',
    c4.length >= 24 && c4.every(x => x.ok) && sends.length >= 3, JSON.stringify({ n: c4.length, bad: c4.filter(x => !x.ok).slice(0, 3), sends: sends.slice(0, 8), cutoffs: [...new Set(c4.map(x => x.cutoff))].slice(0, 8) }));
  const app = rows.filter(x => x.type === 'applause');
  const c5 = app.map(x => {
    const d = x.stopAt !== null && x.start !== null ? x.stopAt - x.start : null, f = (x.fades || [])[0];
    return { id: x.id, clip: x.clip, parts: x.parts, d: d === null ? null : +d.toFixed(3), clipSeconds: x.dur, fade: f ? +(f.to - f.from).toFixed(4) : null,
      ok: x.parts === 1 && x.kindOk && x.heard && d > 0.2 && x.dur >= d - 1e-3 && !!f && Math.abs(f.to - x.stopAt) < 1e-3 && Math.abs((f.to - f.from) - Math.min(1.2, 0.4 * d)) < 2e-3 };
  });
  check('C5 each applause plays one recording (no added noise), heard, at least as long as it plays, ending at its stop after a fade over its last 40% (at most 1.2 s)',
    app.length >= 3 && c5.every(x => x.ok), JSON.stringify({ n: app.length, rows: c5.filter(x => !x.ok).slice(0, 3) }));
  out.session = { seconds: secs, hits: nHit, bounces: nBounce, applause: app.length, turns: { ground: used('ground'), bounce: used('bounce'), serve: used('serve'), volley: used('volley') }, seat: c4.slice(0, 12), applauseRows: c5 };
  const crowd = await page.evaluate(() => window.__waCrowd()), mur = list.find(c => c.kind === 'murmur'), md = mur && dec[mur.name];
  check('C6 the crowd\'s murmur is the recording, looping its 24 s, through the gain the murmur rules keep setting, in place of the filtered noise (stopped and disconnected)',
    !!crowd && crowd.recorded === 1 && !!md && crowd.fp === md.fp && Math.abs(crowd.loopSeconds - mur.duration) < 0.03 && crowd.toSpeakers && Math.abs(crowd.gain - mur.gain) < 1e-6
    && crowd.noiseFed === 1 && crowd.noiseStopped && crowd.noiseCut && crowd.levelChangesAfter > 0, JSON.stringify({ crowd, listed: mur && { duration: mur.duration, gain: mur.gain } }));
  out.murmur = crowd;

  // ----- C8: pause the match: the match sound fades out and the reverberation is disconnected with it.
  const last = [...ball].reverse().find(x => x.seat && x.seat.conv), a8 = await page.evaluate(() => window.__ctxs[0].currentTime);
  await page.locator('#toggle').click();
  await real(page, steady(30, 0.5));
  await page.waitForTimeout(400);
  const s8 = last ? await page.evaluate(id => window.__waSeat(id), last.id) : null;
  check('C8 when the match pauses, the match sound fades out (15 ms) and its reverberation is disconnected with it, so none rings on',
    !!s8 && s8.conv && !!s8.busLast && s8.busLast.m === 'linearRampToValueAtTime' && s8.busLast.v === 0 && s8.busLast.t >= a8 && s8.busCut !== null && s8.convCut !== null && Math.abs(s8.convCut - s8.busCut) < 0.05,
    JSON.stringify({ a8, s8 }));
  out.pause = { a8, s8 };
  const vtErr = await page.evaluate(() => window.__vt.errors);
  check('C no page, console, resource or frame errors (court sound session)', !errs.length && !vtErr.length, JSON.stringify(errs.concat(vtErr).slice(0, 5)));
  await page.close();

  // ----- C7: the synthetic sounds when the recordings cannot be loaded (the index, or every clip).
  out.fallback = {};
  for (const [tag, block, want] of [['the court index cannot be loaded', '/audio/court/index.json', 'failed'], ['no court clip can be loaded', '/audio/court/*.m4a', 'ready']]) {
    ({ page, errs, reqs } = await openPage(browser, '?test=1', { sound: true, block }));
    const ids7 = new Set((await events(page)).log.map(e => e.id)), seen7 = new Map();
    for (let i = 0; i < 30; i++) {
      await real(page, alternate(150, 300, 3));
      for (const e of (await events(page)).log) if (!ids7.has(e.id)) seen7.set(e.id, e);
      if ([...seen7.values()].filter(e => e.outcome === 'scheduled' && e.type === 'hit').length >= 4) break;
    }
    const hits = [...seen7.values()].filter(e => e.outcome === 'scheduled' && e.type === 'hit').slice(0, 4), st = await state(page), crowd7 = await page.evaluate(() => window.__waCrowd());
    const parts = [];
    for (const e of hits) { const r = await page.evaluate(id => window.__waEvent(id), e.id); parts.push(r ? { heard: r.starts.every(s => s.heard), parts: r.starts.map(s => s.osc || (clipOf[s.fp] ? 'court' : 'buffer')).sort() } : null); }
    const other = errs.filter(x => !x.includes('/audio/court/')), vtE = await page.evaluate(() => window.__vt.errors);
    const r7 = { state: st, hits: parts, crowd: crowd7, errors: other.concat(vtE).slice(0, 3) };
    check('C7 ' + tag + ': hits play the synthetic sound as before (filtered noise and a falling tone), the murmur stays filtered noise, and nothing else fails',
      !!st && st.state === want && total(st) === 0 && hits.length >= 4 && parts.every(p => p && p.heard && p.parts.join() === 'buffer,sine') && !!crowd7 && crowd7.recorded === 0 && !other.length && !vtE.length,
      JSON.stringify(r7));
    out.fallback[tag] = r7;
    await page.close();
  }
}

async function voiceChecks(browser, report) {
  const out = report.voice = {};
  const crypto = require('node:crypto');
  const umpireReqs = reqs => reqs.filter(u => u.startsWith('/audio/umpire/'));
  const textsOf = (page, ks) => page.evaluate(ks => ks.map(k => window.__m1Match().slot(k).call), ks);
  const setUmpire = (page, on) => page.evaluate(on => { const el = document.getElementById('f30Umpire'); el.value = on ? 'on' : 'off'; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; }, on);
  const pickVoice = (page, v) => page.evaluate(v => { const el = document.getElementById('f48Voice'); if (!el) return null; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; }, v);
  const voiceState = page => page.evaluate(() => window.__m1Voice ? window.__m1Voice() : null);
  const dB = p => p > 0 ? +(10 * Math.log10(p)).toFixed(1) : -999;
  const idx = await fetch(BASE + '/audio/umpire/index.json').then(r => r.ok ? r.json() : null).catch(() => null);
  const clips = (idx && idx.calls) || {}, fileOf = t => clips[t] ? '/audio/umpire/' + clips[t].file : null;

  // ----- S2 (first, while sound is still off).
  let { page, errs, reqs } = await openPage(browser, '?test=1');
  await run(page, steady(30, 20));
  // Stop with a call 4 to 8 slots ahead, so that its clip is due to load soon after sound is turned on.
  const near0 = await page.evaluate(() => { const M = window.__m1Match(); for (let i = 0; i < 20000; i++) { window.__vt.run([33.333]); const g = Math.floor(window.__m1Clock().matchTime / M.SLOT); for (let k = g + 4; k <= g + 8; k++) if (M.slot(k).call) return { g, k }; } return null; });
  const callsWhileOff = (await events(page)).log.filter(e => e.type === 'call').length, before = umpireReqs(reqs).length;
  await page.locator('#volume').click();
  await real(page, alternate(150, 300, 8));
  const g1 = await page.evaluate(() => Math.floor(window.__m1Clock().matchTime / window.__m1Match().SLOT));
  // A call is due up to window.__rule.LAG s after its slot, so a call of an earlier slot that is still due counts too.
  const window2 = near0 ? await page.evaluate(([a, b]) => { const M = window.__m1Match(), R = window.__rule, o = []; for (let k = Math.max(0, a - Math.ceil(R.LAG / M.SLOT)); k <= b; k++) if (M.slot(k).call && R.callAt(M, k) >= a * M.SLOT) o.push(M.slot(k).call); return o; }, [near0.g, g1 + 10]) : [];
  const allowed = new Set(window2.map(fileOf)), after = umpireReqs(reqs), clipReqs = after.filter(u => u.endsWith('.m4a'));
  const nearFile = near0 ? fileOf((await textsOf(page, [near0.k]))[0]) : null;
  const s2 = { callsWhileOff, requestsWhileOff: before, index: after.filter(u => u === '/audio/umpire/index.json').length, clips: clipReqs, nearCall: nearFile, allowed: [...allowed] };
  check('S2 nothing of the umpire loads while sound is off (calls pass meanwhile); with sound on, the index loads once, then only the clips of calls due within the next ten slots, each once',
    !!idx && !!near0 && callsWhileOff > 0 && before === 0 && s2.index === 1 && clipReqs.includes(nearFile) && clipReqs.length === new Set(clipReqs).size && clipReqs.every(u => allowed.has(u)), JSON.stringify(s2));
  out.loading = s2;

  // ----- S1: the clip set, and S9: the engine's words.
  const texts = await page.evaluate(() => { const M = window.__m1Match(), s = new Set(); for (let k = 0; k < M.len; k++) { const c = M.slot(k).call; if (c) s.add(c); } return [...s]; });
  let bytes = 0; const shaBad = [];
  for (const [t, c] of Object.entries(clips)) {
    const b = Buffer.from(await (await fetch(BASE + '/audio/umpire/' + c.file)).arrayBuffer()); bytes += b.length;
    if (crypto.createHash('sha256').update(b).digest('hex') !== c.sha256) shaBad.push(t);
  }
  const dec = await page.evaluate(async list => {
    const ctx = window.__ctxs[0], o = {};
    for (const [t, c] of list) {
      try {
        const b = await ctx.decodeAudioData(await (await fetch('audio/umpire/' + c.file)).arrayBuffer()), d = b.getChannelData(0), n = Math.min(d.length, Math.round(c.speech * b.sampleRate));
        let peak = 0, q = 0; for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; } for (let i = 0; i < n; i++) q += d[i] * d[i];
        o[t] = { dur: b.duration, ch: b.numberOfChannels, rate: b.sampleRate, peak, rms: Math.sqrt(q / n), fp: window.__fpOf(b) };
      } catch (e) { o[t] = { error: String(e) }; }
    }
    return o;
  }, Object.entries(clips));
  const db20 = x => 20 * Math.log10(x);
  const bad = Object.entries(dec).filter(([t, d]) => d.error || d.ch !== 1 || Math.abs(d.dur - clips[t].seconds) > 0.05 || db20(d.peak) > -0.5 || Math.abs(db20(d.rms) + 20) > 1.5)
    .map(([t, d]) => ({ t, ...d, listed: clips[t].seconds, rmsDb: d.rms && +db20(d.rms).toFixed(2), peakDb: d.peak && +db20(d.peak).toFixed(2) }));
  const missing = texts.filter(t => !clips[t]), unused = Object.keys(clips).filter(t => !texts.includes(t));
  check('S1 every call the match makes has its own clip, and every clip is used', !!idx && texts.length > 0 && missing.length === 0 && unused.length === 0,
    JSON.stringify({ index: !!idx, calls: texts.length, clips: Object.keys(clips).length, missing: missing.slice(0, 5), unused: unused.slice(0, 5) }));
  check('S1 every clip is as listed (sha256), and decodes in this browser to its listed length (within 50 ms), mono, with speech at -20 dBFS (within 1.5 dB) and peaks below -0.5 dBFS',
    !!idx && Object.keys(dec).length === Object.keys(clips).length && shaBad.length === 0 && bad.length === 0, JSON.stringify({ shaBad: shaBad.slice(0, 5), bad: bad.slice(0, 5) }));
  const ok1 = Object.values(dec).filter(d => !d.error), sp = Object.values(clips).map(c => c.speech).sort((a, b) => a - b);
  out.clips = idx && { voice: idx.voice, speed: idx.speed, model: idx.model, treatment: idx.treatment, clips: Object.keys(clips).length, bytes,
    seconds: +Object.values(clips).reduce((a, c) => a + c.seconds, 0).toFixed(1), speech: { min: sp[0], median: sp[sp.length >> 1], max: sp[sp.length - 1] },
    decodedRate: ok1[0] && ok1[0].rate, speechDb: ok1.length ? [Math.min(...ok1.map(d => db20(d.rms))), Math.max(...ok1.map(d => db20(d.rms)))].map(x => +x.toFixed(2)) : null,
    peakDbMax: ok1.length ? +Math.max(...ok1.map(d => db20(d.peak))).toFixed(2) : null };
  check('S9 the engine says "One game all", never "One games all"', texts.some(t => /\bOne game all\b/.test(t)) && !texts.some(t => /\bOne games all\b/.test(t)), JSON.stringify(texts.filter(t => /One games? all/.test(t))));

  // ----- S3: each call plays its own clip on the audio clock, on time and to its end, and nothing is spoken.
  const fpBy = Object.fromEntries(Object.entries(dec).map(([t, d]) => [t, d.fp]));
  const loud = await page.evaluate(() => window.__loudness.start());
  const spoken3 = await page.evaluate(() => window.__speech.length), ids3 = new Set((await events(page)).log.map(e => e.id)), seen = new Map();
  let maxDecoded = 0, secs3 = 0, done = [];
  for (; secs3 < 300; secs3 += 3) {
    await real(page, alternate(150, 300, 3));
    for (const e of (await events(page)).log) if (!ids3.has(e.id)) seen.set(e.id, e);
    const v = await voiceState(page); maxDecoded = Math.max(maxDecoded, v ? v.decoded : 0);
    const a = await page.evaluate(() => window.__ctxs[0].currentTime);
    const calls = [...seen.values()].filter(e => e.type === 'call'), ts = await textsOf(page, calls.map(e => e.k));
    done = calls.map((e, i) => ({ e, text: ts[i] })).filter(c => c.e.start != null && clips[c.text] && c.e.start + clips[c.text].seconds + 0.1 < a);
    if (done.length >= 6 || (!idx && calls.length >= 2)) break;
  }
  const rows3 = [];
  for (const { e, text } of done) {
    const c = clips[text], r = await page.evaluate(([id, x]) => window.__waEvent(id, x), [e.id, e.start + c.seconds - 0.15]);
    const L = await page.evaluate(([a, b]) => window.__loudness.win(a, b), [e.start + 0.15, e.start + c.speech]);
    const rest = (L.all || 0) - (L.call || 0);
    rows3.push({ id: e.id, text, outcome: e.outcome, lateMs: Math.round((e.schedT - e.at) * 1000), parts: r.starts.length, heard: r.starts.every(x => x.heard), toEnd: r.starts.every(x => x.later),
      clipOk: r.starts.length === 1 && Math.abs(r.starts[0].dur - c.seconds) < 0.05 && r.starts[0].fp === fpBy[text],
      loud: { windows: L.n, callDb: dB(L.call), restDb: dB(rest), applauseDb: dB(L.applause), snrDb: L.n ? +(dB(L.call) - dB(rest)).toFixed(1) : null } });
  }
  const spokenS3 = await page.evaluate(n => window.__speech.slice(n), spoken3);
  const allCalls3 = [...seen.values()].filter(e => e.type === 'call');
  check('S3 every call plays its own clip (same length and samples as its file) on the audio clock, scheduled before it is due, heard from its start to its end',
    rows3.length >= 6 && allCalls3.every(e => e.outcome === 'scheduled') && rows3.every(x => x.outcome === 'scheduled' && x.lateMs <= 0 && x.heard && x.toEnd && x.clipOk),
    JSON.stringify({ calls: allCalls3.length, outcomes: [...new Set(allCalls3.map(e => e.outcome))], rows: rows3.filter(x => !(x.outcome === 'scheduled' && x.lateMs <= 0 && x.heard && x.toEnd && x.clipOk)).slice(0, 3) }));
  check('S3 no call is spoken by the device voice when the clips are available', allCalls3.length > 0 && spokenS3.length === 0, JSON.stringify(spokenS3.slice(0, 3)));
  check('S3 at most 12 clips stay decoded at any time', maxDecoded > 0 && maxDecoded <= 12, maxDecoded);
  // Loudness while the umpire speaks: the call's level against everything else heard at the same time (applause,
  // crowd, ambience), measured at the output. At least 6 dB is a usual margin for speech to be clear over a background.
  check('S3 while the umpire speaks, the call is at least 6 dB louder than everything else heard at that moment (applause, crowd, ambience)',
    loud && rows3.length >= 6 && rows3.every(x => x.loud.windows >= 10 && x.loud.snrDb >= 6), JSON.stringify(rows3.map(x => ({ text: x.text, ...x.loud }))));
  out.calls = { seconds: secs3, rows: rows3, maxDecoded };

  // ----- S4: calls switched off while a call clip is scheduled but has not started.
  const s4discarded = []; let s4 = null;
  for (let attempt = 0; attempt < 5 && !s4; attempt++) {
    const hit = await page.evaluate(async () => {
      for (let i = 0; i < 1200; i++) {
        await window.__vt.real([i % 2 ? 300 : 150]);
        const ctx = window.__ctxs[0], a = ctx.currentTime;
        if (ctx.state !== 'running') continue;
        const e = window.__m1Events(true).log.find(e => e.type === 'call' && e.outcome === 'scheduled' && e.start > a + 0.06);
        const w = e && window.__waEvent(e.id);
        if (!w || !w.starts.length || !w.starts.every(s => s.heard)) continue;
        const el = document.getElementById('f30Umpire'); el.value = 'off'; el.dispatchEvent(new Event('change', { bubbles: true }));
        const spoken = window.__speech.length, audioOff = ctx.currentTime;
        await window.__vt.real([10]);
        return { id: e.id, at: e.at, start: e.start, audio: a, audioOff, audioAfter: ctx.currentTime, spoken };
      }
      return null;
    });
    if (!hit) break;
    await real(page, steady(1000 / 150, 2));
    const r = await page.evaluate(id => window.__waEvent(id), hit.id), spokenNow = await page.evaluate(() => window.__speech.length);
    await setUmpire(page, true);
    const res = { hit, outcome: r && r.outcome, h: r && r.h, observed: judge(r), spoken: spokenNow - hit.spoken };
    // The frame that saw calls switched off must have come before the clip's start; if this machine was slower than
    // that, the clip may have started (and then plays, as S5 checks): such an attempt is discarded and reported.
    if (!(hit.audioAfter < hit.start - 0.01)) { s4discarded.push(res); continue; }
    s4 = res;
  }
  check('S4 umpire calls switched off while a call clip is scheduled but has not started: it is withdrawn for good (cancelled), never heard, and nothing is spoken',
    !!s4 && s4.outcome === 'cancelled' && s4.h.length >= 3 && s4.h[s4.h.length - 2][0] === 'scheduled' && s4.observed.ok && s4.observed.heardGroups === 0 && s4.spoken === 0, JSON.stringify({ s4, discarded: s4discarded }));
  out.offBeforeStart = { ...s4, discarded: s4discarded.length };

  // ----- S5: calls switched off while a call clip is playing: it fades out at once (15 ms), and is not repeated.
  const s5 = await page.evaluate(async () => {
    for (let i = 0; i < 1200; i++) {
      await window.__vt.real([i % 2 ? 300 : 150]);
      const ctx = window.__ctxs[0], a = ctx.currentTime;
      if (ctx.state !== 'running') continue;
      const e = window.__m1Events(true).log.filter(e => e.type === 'call' && e.outcome === 'scheduled' && e.start < a - 0.3).pop();
      const w = e && window.__waEvent(e.id);
      if (!w || w.starts.length !== 1 || !w.starts[0].heard || !(w.starts[0].when + w.starts[0].dur > a + 0.6)) continue;
      const el = document.getElementById('f30Umpire'); el.value = 'off'; el.dispatchEvent(new Event('change', { bubbles: true }));
      const audioOff = ctx.currentTime;
      await window.__vt.real([10]);
      return { id: e.id, start: e.start, end: w.starts[0].when + w.starts[0].dur, audioOff, audioFrame: ctx.currentTime, fades: window.__waFades(e.id) };
    }
    return null;
  });
  let s5r = null;
  if (s5) {
    const pre = await page.evaluate(([id, x]) => window.__waEvent(id, x), [s5.id, s5.audioOff - 0.01]);
    const post = await page.evaluate(([id, x]) => window.__waEvent(id, x), [s5.id, s5.audioFrame + 0.016]);
    await real(page, steady(1000 / 150, 2));
    const r = await page.evaluate(id => window.__waEvent(id), s5.id);
    await setUmpire(page, true);
    s5r = { ...s5, heardBefore: pre.starts.map(x => x.later), heardAfter: post.starts.map(x => x.later), outcome: r.outcome, plays: playsOf(r), parts: r.starts.length };
  }
  // The fade must start in the first frame after the switch (between the switch and the end of that frame, on the
  // audio clock), last 15 ms (no click), and leave the clip silent from then on.
  check('S5 umpire calls switched off while a call clip plays: it fades out over 15 ms in the first frame after the switch, stays silent, and is never played again',
    !!s5r && s5r.fades.length === 1 && s5r.fades[0].from >= s5r.audioOff - 1e-6 && s5r.fades[0].from <= s5r.audioFrame + 1e-6 && Math.abs(s5r.fades[0].to - s5r.fades[0].from - 0.015) < 1e-6 &&
    s5r.heardBefore.length === 1 && s5r.heardBefore[0] === true && s5r.heardAfter[0] === false && s5r.outcome === 'scheduled' && s5r.plays === 1 && s5r.parts === 1, JSON.stringify(s5r));
  out.offWhilePlaying = s5r;

  // ----- S6: the Umpire voice menu.
  const menu = await page.evaluate(() => { const el = document.getElementById('f48Voice'); return el ? { value: el.value, options: [...el.options].slice(0, 3).map(o => [o.value, o.text]) } : null; });
  await pickVoice(page, '');
  const r6 = umpireReqs(reqs).length, sp6 = await page.evaluate(() => window.__speech.length), ids6 = new Set((await events(page)).log.map(e => e.id));
  let said6 = null;
  for (let i = 0; i < 100 && !said6; i++) { await real(page, alternate(150, 300, 3)); const T = (await clock(page)).matchTime; said6 = (await events(page)).log.find(e => e.type === 'call' && !ids6.has(e.id) && e.at < T - 0.3) || null; }
  const spoken6 = await page.evaluate(n => window.__speech.slice(n).map(x => x.text), sp6), text6 = said6 && (await textsOf(page, [said6.k]))[0], r6b = umpireReqs(reqs).length;
  await pickVoice(page, 'clips');
  const ids6b = new Set((await events(page)).log.map(e => e.id));
  let clip6 = null;
  for (let i = 0; i < 100 && !clip6; i++) { await real(page, alternate(150, 300, 3)); const T = (await clock(page)).matchTime; clip6 = (await events(page)).log.find(e => e.type === 'call' && !ids6b.has(e.id) && e.at < T - 0.3) || null; }
  const s6said = said6 && said6.h.find(x => x[0] === 'said');
  const s6 = { menu, device: said6 && { id: said6.id, at: said6.at, outcome: said6.outcome, h: said6.h }, spoken: spoken6, text: text6, requestsWhileDevice: r6b - r6, builtInAgain: clip6 && { id: clip6.id, outcome: clip6.outcome } };
  check('S6 the Umpire voice menu offers the built-in voice first and by default, then the device voices',
    !!menu && menu.value === 'clips' && menu.options[0][0] === 'clips' && menu.options.length >= 2 && menu.options[1][0] === '' && /^Device/.test(menu.options[1][1]), JSON.stringify(menu));
  check('S6 a device voice chosen in the menu speaks each call when due, as before (no clip loaded or played); the built-in voice chosen again plays clips again',
    !!said6 && said6.outcome === 'said' && !!s6said && s6said[1] >= said6.at - EPS && s6said[1] - said6.at <= EXPIRY.call + EPS && spoken6[0] === text6 && spoken6.filter(t => t === text6).length === 1 && r6b === r6 && !!clip6 && clip6.outcome === 'scheduled', JSON.stringify(s6));
  out.menu = s6;

  // ----- S8: the synthetic grunt is gone (no sawtooth oscillator over the whole session).
  const osc = await page.evaluate(() => window.__waOsc()), audit = await page.evaluate(() => window.__waAudit());
  const shots = audit.voices.filter(v => /:hit$/.test(v.id)).length;
  check('S8 the synthetic grunt is gone: no sawtooth oscillator starts over the session (at least 20 shots played)', shots >= 20 && !osc.sawtooth, JSON.stringify({ shots, oscillators: osc }));
  out.grunt = { shots, oscillators: osc };
  await page.evaluate(() => window.__loudness.stop());
  const vtErr = await page.evaluate(() => window.__vt.errors);
  check('S no page, console, resource or frame errors (umpire voice session)', !errs.length && !vtErr.length, JSON.stringify(errs.concat(vtErr).slice(0, 5)));
  await page.close();

  // ----- S7: the device voice when the clips cannot be loaded (the index, or every clip).
  out.fallback = {};
  for (const [tag, block, state] of [['the clip index cannot be loaded', '/audio/umpire/index.json', 'failed'], ['no clip can be loaded', '/audio/umpire/c-*', 'ready']]) {
    ({ page, errs, reqs } = await openPage(browser, '?test=1', { sound: true, block }));
    const sp7 = await page.evaluate(() => window.__speech.length), ids7 = new Set((await events(page)).log.map(e => e.id));
    let calls7 = [];
    for (let i = 0; i < 60 && calls7.length < 2; i++) { await real(page, alternate(150, 300, 3)); const T = (await clock(page)).matchTime; calls7 = (await events(page)).log.filter(e => e.type === 'call' && !ids7.has(e.id) && e.at < T - 0.3); }
    // Spoken, in order, exactly the calls that are due (at most one more may be due within the last 0.3 s).
    const first = calls7.slice(0, 2), want = await textsOf(page, calls7.map(e => e.k)), spoken = await page.evaluate(n => window.__speech.slice(n).map(x => x.text), sp7), v = await voiceState(page);
    const onTime = first.every(e => { const x = e.h.find(q => q[0] === 'said'); return e.outcome === 'said' && x && x[1] >= e.at - EPS && x[1] - e.at <= EXPIRY.call + EPS; });
    const other = errs.filter(x => !x.includes('/audio/umpire/')), vtE = await page.evaluate(() => window.__vt.errors);
    const r7 = { calls: first.map(e => ({ id: e.id, at: e.at, outcome: e.outcome, h: e.h })), spoken, want, voice: v, errors: other.concat(vtE).slice(0, 3) };
    check(`S7 ${tag}: the device voice speaks each call when due, once, as before slice 2`,
      first.length === 2 && onTime && JSON.stringify(spoken.slice(0, want.length)) === JSON.stringify(want) && spoken.length <= want.length + 1 && !!v && v.state === state && !other.length && !vtE.length, JSON.stringify(r7));
    out.fallback[block] = r7;
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const report = { base: BASE, startedAt: new Date().toISOString(), matrix: [], notes: [] };
  try {
    if (!ONLY) {
    // ---------- T1, T3, T4: frame pacing matrix, sound off, virtual frames ----------
    let { page, errs } = await openPage(browser, '?test=1');
    const slotHash = () => page.evaluate(() => {
      const M = window.__m1Match(), seen = new WeakSet();
      const json = JSON.stringify(Array.from({ length: M.len }, (_, i) => M.slot(i)), (k, v) => { if (v && typeof v === 'object') { if (seen.has(v)) return '[ref]'; seen.add(v); } return typeof v === 'function' ? '[fn]' : v; });
      let h = 2166136261 >>> 0; for (let i = 0; i < json.length; i++) { h ^= json.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return { slots: M.len, chars: json.length, hash: h.toString(16) };
    });
    const hash0 = await slotHash();
    const matrix = [
      ['steady 60 fps', steady(60, 6)], ['steady 30 fps', steady(30, 8)], ['steady 10 fps', steady(10, 20)], ['steady 4 fps', steady(4, 30)],
      ['steady 0.5 fps (2 s frames, the cap edge)', steady(0.5, 60)], ['uneven 150/300 ms (about 4.4 fps)', alternate(150, 300, 30)],
      ['uneven 16/700 ms', alternate(16, 700, 30)], ['30 fps with a 1.5 s hitch every 5 s', hitch(30, 5, 1500, 15)],
      ['seeded jitter 8-600 ms', jitter(20261218, 8, 600, 30)],
    ];
    for (const [label, list] of matrix) report.matrix.push(await measure(page, 'T1 ' + label, list));

    // ---------- T2: single long frames ----------
    report.matrix.push(await measure(page, 'T2 one 2 s frame (no loss)', [2000]));
    const notice = () => page.evaluate(() => ({ hidden: document.getElementById('m1Perf')?.hidden, text: document.getElementById('m1Perf')?.textContent || '', phase: document.getElementById('f48Phase')?.textContent || '' }));
    check('T2 2 s frame: not degraded', !(await clock(page)).degraded);
    report.matrix.push(await measure(page, 'T2 one 2.5 s frame', [2500]));
    let c = await clock(page), nt = await notice();
    check('T2 2.5 s frame: degraded and the notice is shown', c.degraded && c.notice && nt.hidden === false && /Reduced performance/.test(nt.text), JSON.stringify({ c, nt }));
    check('T2 the match phase stays a match phase while degraded', !/Reduced|Paused|Rain|Roof/.test(nt.phase), nt.phase);
    const before30 = await clock(page);
    report.matrix.push(await measure(page, 'T2 one 30 s frame', [30000]));
    c = await clock(page);
    check('T2 30 s frame: no jump over 2 s, 28 s reported lost', near(c.matchTime - before30.matchTime, 2, 1e-6) && near(c.lost - before30.lost, 28, 1e-6), JSON.stringify({ dMatch: c.matchTime - before30.matchTime, dLost: c.lost - before30.lost }));
    await run(page, steady(60, 6));
    c = await clock(page); nt = await notice();
    check('T2 after 6 s of normal frames: degraded state and notice clear', !c.degraded && !c.notice && nt.hidden === true, JSON.stringify({ c, nt }));

    // ---------- Score panel equals the engine at the same time ----------
    const panel = await page.evaluate(() => {
      const M = window.__m1Match(), T = window.__m1Clock().matchTime, b = M.slot(Math.floor(T / M.SLOT)).boardNow;
      const point = i => b.finished ? '–' : b.tb ? String(b.pts[i]) : b.pts[i] >= 3 && b.pts[1 - i] >= 3 ? (b.pts[i] > b.pts[1 - i] ? 'AD' : b.pts[i] < b.pts[1 - i] ? '–' : '40') : ['0', '15', '30', '40'][Math.min(3, b.pts[i])];
      const label = i => `${i ? 'J. Brooks' : 'A. Ellis'}${!b.finished && b.server === i ? ' •' : ''}   ${b.sets.map(x => x[i]).join('  ')}${b.finished ? '' : '  |  ' + b.games[i] + '  |  ' + point(i)}`;
      return { want: [label(0), label(1)], got: [document.getElementById('f48ScoreA')?.textContent, document.getElementById('f48ScoreB')?.textContent] };
    });
    check('Score panel shows the engine score for the current clock time', JSON.stringify(panel.want) === JSON.stringify(panel.got), JSON.stringify(panel));

    // ---------- T5: suspensions, alone and overlapping ----------
    const frozenFor = async (label, secs, reason) => {
      const a = await clock(page), ea = await events(page);
      await run(page, steady(2, secs));
      const b = await clock(page), eb = await events(page);
      check(`T5 ${label}: match time frozen for ${secs} s, no events, reason "${reason}"`, b.matchTime === a.matchTime && b.simulated === a.simulated && eb.counts.walked === ea.counts.walked && b.reasons.includes(reason) && b.suspended,
        JSON.stringify({ dMatch: b.matchTime - a.matchTime, walked: eb.counts.walked - ea.counts.walked, reasons: b.reasons }));
    };
    // The first frame after a suspension adds nothing (no catch-up); the second adds its own 0.5 s.
    const resumesWithoutCatchUp = async label => {
      const a = await clock(page);
      await run(page, [500, 500]);
      const b = await clock(page), d = b.matchTime - a.matchTime;
      check(`T5 ${label}: resumes without catching up`, d <= 1.0 + 1e-9 && d >= 0.5 - 1e-9 && !b.suspended, JSON.stringify({ dMatch: d, reasons: b.reasons }));
    };
    await page.locator('#toggle').click();
    await frozenFor('pause', 30, 'user-pause');
    await page.locator('#toggle').click();
    await resumesWithoutCatchUp('pause');

    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await frozenFor('hidden page', 30, 'hidden');
    await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    await resumesWithoutCatchUp('hidden page');

    // Overlapping: pause, then hide; un-hiding must not resume a paused match.
    await page.locator('#toggle').click();
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await run(page, steady(2, 5));
    c = await clock(page);
    check('T5b pause + hidden: both reasons reported', c.reasons.includes('hidden') && c.reasons.includes('user-pause'), JSON.stringify(c.reasons));
    await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    await frozenFor('pause still holds after the page is shown again', 10, 'user-pause');
    await page.locator('#toggle').click();
    await resumesWithoutCatchUp('pause + hidden');

    // Rain closes the roof over 8 s: rain and roof overlap. Clearing rain resumes play once nothing else holds.
    const setWeather = w => page.evaluate(w => { const s = document.getElementById('f30Weather'); s.value = w; s.dispatchEvent(new Event('change', { bubbles: true })); }, w);
    // Watch a suspension frame by frame: every reason seen, and whether match time moved while suspended.
    const watch = async (frames, stopWhenResumed) => {
      const seen = new Set(); let moved = 0, resumed = false;
      for (let i = 0; i < frames && !(stopWhenResumed && resumed); i++) {
        const a = await clock(page); await run(page, [500]); const b = await clock(page);
        b.reasons.forEach(r => seen.add(r)); if (b.suspended && b.matchTime !== a.matchTime) moved++; resumed = !b.suspended;
      }
      return { seen: [...seen], moved, resumed };
    };
    await setWeather('rain');
    const wr = await watch(40, false);
    check('T5 rain: the roof closes over the rain, both reasons reported, match time frozen for 20 s', wr.seen.includes('rain') && wr.seen.includes('roof') && wr.moved === 0, JSON.stringify(wr));
    await setWeather('sunny');
    const ws = await watch(60, true);
    const r0 = await clock(page); await run(page, [500, 500]); const r1 = await clock(page);
    check('T5 rain: after the rain ends, play resumes and advances', ws.resumed && ws.moved === 0 && r1.matchTime > r0.matchTime, JSON.stringify({ ...ws, dMatch: r1.matchTime - r0.matchTime }));
    // Opening the roof again (dry preview): the clock is frozen while it moves, then resumes without catching up.
    const opened = await page.evaluate(() => { const b = document.getElementById('f83OpenRoof'); if (!b || b.disabled) return false; b.click(); return true; });
    const wo = await watch(60, true);
    check('T5 roof opening: reason "roof" reported and match time frozen while it moves', opened && wo.seen.includes('roof') && wo.moved === 0 && wo.resumed, JSON.stringify({ opened, ...wo }));
    await resumesWithoutCatchUp('roof');

    // Ticket: opens and closes even under 0.5 fps starvation; the match is frozen while it is open.
    // Phone-sized viewport (iPhone 16 logical size) for this step, so the ticket dialog lays out as on the phone.
    await page.setViewportSize({ width: 393, height: 852 });
    await run(page, steady(0.5, 6));
    await page.locator('#book').click();
    await run(page, [2000]);
    const ticketOpen = await page.locator('.tix').first().isVisible().catch(() => false);
    await frozenFor('ticket open', 10, 'ticket');
    let ticketClosed = false;
    try { await page.locator('.tix-done').first().click({ timeout: 15000 }); await run(page, [2000]); ticketClosed = await page.locator('.tix').first().isHidden(); }
    catch (e) { report.notes.push('ticket close: ' + String(e).slice(0, 300)); }
    check('Ticket opens and closes under 0.5 fps starvation', ticketOpen && ticketClosed, JSON.stringify({ ticketOpen, ticketClosed }));
    if (!ticketClosed) await page.evaluate(() => document.querySelector('.tix-done')?.click());
    await resumesWithoutCatchUp('ticket');
    await page.setViewportSize({ width: 480, height: 360 });

    // Graphics context loss and restore, used here (sound off) and for T7 on the sound-on page below: frozen while
    // lost, then the timeline must continue where it was, with no event walked twice and none skipped.
    // Lose the main 3D canvas context (#screen) through WEBGL_lose_context, then restore it with the same
    // extension object, as a browser does after a real loss. (The app's own retry fetches the extension again
    // after the loss, which a lost context does not provide [observation, outside this slice].)
    // With arm set, the loss comes when an event has already been walked ahead of the match clock (at least 0.05 s
    // ahead), so a timeline that restarted at the restore would walk it again.
    const restoreTrial = async (tag, arm) => {
      const armed = arm ? await page.evaluate(() => { for (let i = 0; i < 3600; i++) { window.__vt.run([16.667]); const T = window.__m1Clock().matchTime, l = window.__m1Events(true).log; if (l.length && l[l.length - 1].at > T + 0.05) return true; } return false; }) : null;
      const ea = await events(page);
      const lost = await page.evaluate(() => { const cv = document.getElementById('screen'); const gl = cv && (cv.getContext('webgl2') || cv.getContext('webgl')); const x = gl && gl.getExtension('WEBGL_lose_context'); if (!x) return false; window.__qaLoseExt = x; x.loseContext(); return true; });
      await page.waitForTimeout(300);
      if (!lost) { check('T7 graphics context can be lost in this browser' + tag, false, 'no WEBGL_lose_context'); return null; }
      await frozenFor('graphics context lost' + tag, 10, 'graphics-lost');
      await page.evaluate(() => window.__qaLoseExt.restoreContext());
      await page.waitForTimeout(800);
      await run(page, [16.667, 16.667]);
      await resumesWithoutCatchUp('graphics context restored' + tag);
      // Then play on until at least 3 more events have been walked (quiet stretches between points last up to 42 s).
      for (let i = 0; i < 120 && (await events(page)).counts.walked - ea.counts.walked < 3; i++) await run(page, steady(10, 0.5));
      const eb = await events(page), n = eb.counts.walked - ea.counts.walked;
      const fresh = n > 0 ? eb.log.slice(eb.log.length - n).map(keyOf) : [], want = await expected(page, ea.cursor, eb.cursor);
      return { armed, n, fresh, want, firstDiff: fresh.findIndex((k, i) => k !== want[i]) };
    };
    // With sound off, this build walks events only up to the match clock, never ahead of it, so nothing here can be
    // walked twice by a restart. The case where an event is ahead is T7, on the sound-on page.
    const r5 = await restoreTrial('', false);
    if (r5) check('T5 graphics context restored (sound off): every event after the restore walked once, none skipped', r5.n >= 3 && JSON.stringify(r5.fresh) === JSON.stringify(r5.want),
      JSON.stringify({ walked: r5.fresh.length, expected: r5.want.length, firstDiff: r5.firstDiff }));

    const hash1 = await slotHash();
    check('T3b no consumer changed the precomputed match slots', hash0.hash === hash1.hash && hash0.chars === hash1.chars, JSON.stringify({ hash0, hash1 }));
    const vtErr = await page.evaluate(() => window.__vt.errors);
    check('No page, console, resource or frame errors (sound off)', !errs.length && !vtErr.length, JSON.stringify(errs.concat(vtErr).slice(0, 5)));
    report.slots = hash0;
    await page.close();

    // ---------- T6a: scheduling ahead, sound on, virtual frames ----------
    ({ page, errs } = await openPage(browser, '?test=1', { sound: true }));
    report.notes.push('sound button aria-pressed=' + await page.evaluate(() => document.getElementById('volume')?.getAttribute('aria-pressed')));
    const since = async fromWalked => { const e = await events(page); const n = e.counts.walked - fromWalked; return n > 0 ? e.log.slice(e.log.length - n) : []; };
    // The look-ahead is 1.5 x the longest frame of the last 2 s, so each frame pattern runs for 2 s before it is
    // measured. What happens at the change itself is checked next.
    for (const [label, warm, list] of [['60 fps', steady(60, 2), steady(60, 10)], ['30 fps', steady(30, 2), steady(30, 10)], ['uneven 150/300 ms', alternate(150, 300, 2), alternate(150, 300, 40)]]) {
      await run(page, warm);
      const w0 = (await events(page)).counts.walked;
      await run(page, list);
      const log = await since(w0), contacts = log.filter(isContact);
      const played = contacts.filter(e => e.outcome === 'scheduled'), early = played.filter(e => e.schedT <= e.at + EPS), stale = contacts.filter(e => e.outcome === 'stale');
      check(`T6 ${label}: every ball contact scheduled before it is due, none stale`, contacts.length > 0 && played.length === contacts.length && early.length === played.length && stale.length === 0,
        JSON.stringify({ contacts: contacts.length, scheduled: played.length, early: early.length, stale: stale.length, outcomes: [...new Set(contacts.map(e => e.outcome))] }));
      report.matrix.push({ label: 'T6 ' + label, contacts: contacts.length, scheduled: played.length, stale: stale.length });
    }
    // A sudden drop in frame rate (30 fps, then 150/300 ms frames). The look-ahead learns from the first long frame,
    // so a contact due during the first frames after the change can be scheduled late: by less than one frame,
    // within its 0.15 s expiry, and only in the first 0.45 s. A contact is placed 0.125 s into the first long frame.
    {
      const T = (await clock(page)).matchTime;
      const c = await page.evaluate(from => { const M = window.__m1Match(); for (let k = Math.floor(from / M.SLOT); k < Math.floor(from / M.SLOT) + 4000; k++) { const x = M.slot(k), t0 = k * M.SLOT; const b = x.T1 || 1.03; for (const at of [x.type !== 'idle' ? t0 : null, x.bounce && b < M.SLOT ? t0 + b : null]) if (at !== null && at > from) return at; } return null; }, T + 3 + 0.5 + 0.125);
      const T0 = c - 0.125, pad = []; let left = (T0 - 3 - T) * 1000; while (left > 1e-6) { const d = Math.min(100, left); pad.push(d); left -= d; }
      await run(page, pad.concat(steady(30, 3)));
      const tChange = (await clock(page)).matchTime, w0 = (await events(page)).counts.walked;
      const list = alternate(150, 300, 6);
      await run(page, list);
      const log = await since(w0), contacts = log.filter(isContact);
      const lateC = contacts.filter(e => e.outcome === 'scheduled' && e.schedT - e.at > EPS), target = contacts.find(e => Math.abs(e.at - c) < 1e-6);
      const ok = !!target && contacts.every(e => e.outcome === 'scheduled') && lateC.every(e => e.schedT - e.at < 0.3 && e.schedT - e.at <= EXPIRY[e.type] + EPS && e.at - tChange <= 0.45 + EPS);
      check('T6 sudden frame-rate drop: contacts due in the first frames are at most one frame late and within expiry; later ones are on time', ok,
        JSON.stringify({ tChange, target: target ? { at: target.at, lateMs: Math.round((target.schedT - target.at) * 1000) } : null, late: lateC.map(e => ({ at: e.at, lateMs: Math.round((e.schedT - e.at) * 1000), afterChange: +(e.at - tChange).toFixed(3) })) }));
      report.matrix.push({ label: 'T6 frame-rate drop 30 fps to 150/300 ms', contacts: contacts.length, late: lateC.map(e => ({ lateMs: Math.round((e.schedT - e.at) * 1000), afterChangeS: +(e.at - tChange).toFixed(3) })) });
    }
    // T7: graphics context lost and restored while an event has already been walked ahead of the match clock. Here,
    // with sound on, the walker looks ahead (0.1-0.6 s), so a timeline that restarted at the restore would walk that
    // event again. The timeline must continue where it was: no event walked twice, none skipped.
    const r7 = await restoreTrial(' (sound on)', true);
    if (r7) check('T7 graphics context restored: the timeline continues where it was (no event walked twice, none skipped)', r7.armed && r7.n >= 3 && JSON.stringify(r7.fresh) === JSON.stringify(r7.want),
      JSON.stringify({ armed7: r7.armed, walked: r7.fresh.length, expected: r7.want.length, firstDiff: r7.firstDiff }));
    let vtErrS = await page.evaluate(() => window.__vt.errors);
    check('No page, console, resource or frame errors (sound on, virtual frames)', !errs.length && !vtErrS.length, JSON.stringify(errs.concat(vtErrS).slice(0, 5)));
    await page.close();

    // ---------- T6b-f: sound on, real-time frames, checked on the audio clock ----------
    ({ page, errs } = await openPage(browser, '?test=1', { sound: true }));
    report.audio = await page.evaluate(() => { const a = window.__ctxs?.[0]; return a ? { state: a.state, baseLatency: a.baseLatency, outputLatency: a.outputLatency, sampleRate: a.sampleRate } : null; });
    await real(page, alternate(150, 300, 2));
    // The simulated match has quiet stretches of up to about 42 s (changeovers), so each real-time measurement runs
    // until enough events have happened (or a cap), rather than for a fixed time.
    // The page keeps its last 800 events, so the session's log is collected after each part; the final checks
    // run on the whole collection and confirm that nothing was lost between collections.
    const seen = new Map(), collect = async () => { for (const e of (await events(page)).log) seen.set(e.id, e); };
    const ev = id => page.evaluate(id => window.__waEvent(id), id);
    const realUntil = async (chunk, enough, capSecs) => {
      const w0 = (await events(page)).counts.walked; let ms = 0, log = [];
      while (ms < capSecs * 1000) { const list = chunk(); await real(page, list); ms += list.reduce((a, b) => a + b, 0); log = await since(w0); await collect(); if (enough(log)) break; }
      return { log, seconds: +(ms / 1000).toFixed(1) };
    };
    const contactsIn = log => log.filter(isContact).length;
    // T6b: rhythm and bursts on the audio clock.
    // Each pattern runs for 2 s before it is measured (the look-ahead learns from the last 2 s of frames).
    for (const [label, warm, chunk, want] of [['steady 150 ms frames', steady(1000 / 150, 2), () => steady(1000 / 150, 3), 8], ['uneven 150/300 ms', alternate(150, 300, 2), () => alternate(150, 300, 3), 12]]) {
      await real(page, warm);
      const c0 = await clock(page);
      const { log, seconds } = await realUntil(chunk, l => contactsIn(l) >= want, 90);
      const c1 = await clock(page), contacts = log.filter(isContact);
      const played = contacts.filter(e => e.outcome === 'scheduled'), late = played.filter(e => e.schedT - e.at > EPS), stale = contacts.filter(e => e.outcome === 'stale');
      const r = rhythm(played), b = burst(log.filter(e => e.outcome === 'scheduled'));
      const frames = c1.frames - c0.frames, meanMs = Math.round((c1.active - c0.active) / Math.max(1, frames) * 1000);
      check(`T6 real time, ${label}: every ball contact played, none expired`, contacts.length > 0 && played.length === contacts.length && stale.length === 0, JSON.stringify({ contacts: contacts.length, played: played.length, stale: stale.length }));
      check(`T6 real time, ${label}: contact sounds keep the match rhythm on the audio clock (error at most 40 ms)`, r.pairs > 0 && r.maxMs <= 40, JSON.stringify(r));
      check(`T6 real time, ${label}: at most 3 match sounds start within any 100 ms of audio time (burst detector, not a limiter)`, b <= 3, b);
      report.matrix.push({ label: 'T6 real time ' + label, seconds, frames, meanFrameMs: meanMs, contacts: contacts.length, played: played.length, playedLate: late.length, stale: stale.length, rhythm: r, maxBurst: b });
    }
    // T6c: frames longer than the look-ahead. Each sound plays within its expiry, or expires.
    const lateOrExpired = log => log.filter(e => isContact(e) && (e.outcome === 'stale' || (e.outcome === 'scheduled' && e.schedT - e.at > EPS))).length;
    for (const [label, chunk, want] of [['1 s frames', () => steady(1, 4), 16], ['150 ms frames with a 1.5 s hitch every 5 s', () => steady(1000 / 150, 5).concat([1500]), 8]]) {
      const { log, seconds } = await realUntil(chunk, l => contactsIn(l) >= want && lateOrExpired(l) > 0, 150);
      const bad = log.filter(e => {
        if (e.outcome === 'scheduled') return e.schedT - e.at > EXPIRY[e.type] + EPS;
        if (e.outcome === 'said') { const s = e.h.find(x => x[0] === 'said'); return s[1] - e.at > EXPIRY.call + EPS; }
        if (e.outcome === 'stale') { const s = e.h[e.h.length - 1]; return s[1] - e.at <= EXPIRY[e.type] + EPS; }
        return false;
      });
      const contacts = log.filter(isContact), expired = contacts.filter(e => e.outcome === 'stale'), playedLate = contacts.filter(e => e.outcome === 'scheduled' && e.schedT - e.at > EPS);
      const b = burst(log.filter(e => e.outcome === 'scheduled'));
      check(`T6 ${label}: every sound played within its expiry (contact 0.15 s, call 1.5 s, applause 1 s) or expired`, log.length > 0 && bad.length === 0, JSON.stringify(bad.slice(0, 3).map(e => ({ id: e.id, at: e.at, outcome: e.outcome, h: e.h }))));
      check(`T6 ${label}: the late and expired paths were exercised`, expired.length + playedLate.length > 0, JSON.stringify({ expired: expired.length, playedLate: playedLate.length }));
      check(`T6 ${label}: at most 3 match sounds start within any 100 ms of audio time`, b <= 3, b);
      report.matrix.push({ label: 'T6 real time ' + label, seconds, events: log.length, contacts: contacts.length, contactsExpired: expired.length, contactsPlayedLate: playedLate.length, maxBurst: b });
    }
    // T6d: pause. A sound that has already started on the audio clock is never played again; one that has not
    // started is withdrawn, kept, and played once after resuming.
    // For 'unstarted', a trial counts only if the audio clock, read right after the frame that handled the pause,
    // was still more than 10 ms before the sound's start: then the app must treat it as not started. If the pause
    // took effect later (the main thread or the audio thread was slow), the sound may have started, and treating it
    // as played is correct; such attempts are discarded and reported (at most 5 attempts).
    // Arming does not depend on where frames fall relative to the match's 1.35 s slots (with steady frames the phase
    // barely drifts, so waiting for a chance case can wait for ever):
    // - 'started': a contact scheduled ahead is picked and the test waits on the audio clock, with no frame (so the
    //   match clock stays before the contact), until the sound has started; then it pauses.
    // - 'unstarted': 150/300 ms frames give a look-ahead of 0.45 s, so every contact is scheduled well over 0.08 s ahead.
    // If nothing can be armed, the trial ends at once: the match was not paused, so there is nothing to undo.
    const pauseTrial = async kind => {
      const discarded = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        let hit = null;
        for (let i = 0; i < 600 && !hit; i++) hit = await page.evaluate(async ([kind, i]) => {
          await window.__vt.real([kind === 'started' || i % 2 ? 150 : 300]);
          const T = window.__m1Clock().matchTime, ctx = window.__ctxs[0], a = ctx.currentTime;
          if (ctx.state !== 'running') return null;
          const ahead = window.__m1Events(true).log.filter(e => e.outcome === 'scheduled' && e.at > T + 0.06 && (e.type === 'hit' || e.type === 'bounce'));
          const pick = kind === 'started' ? ahead.find(e => e.start > a) : ahead.find(e => e.start > a + 0.08);
          if (!pick) return null;
          if (kind === 'started') {
            const deadline = performance.now() + 1500;
            while (ctx.state === 'running' && ctx.currentTime < pick.start + 0.02 && performance.now() < deadline) await new Promise(r => setTimeout(r, 4));
            if (ctx.currentTime < pick.start + 0.02) return null;
          }
          const audioAtPause = ctx.currentTime;
          document.getElementById('toggle').click();
          await window.__vt.real([10]);
          return { id: pick.id, at: pick.at, start: pick.start, T, audio: a, audioAtPause, audioAfterPause: ctx.currentTime, matchAfterPause: window.__m1Clock().matchTime };
        }, [kind, i]);
        if (!hit) return { hit: null, discarded };
        await real(page, steady(1000 / 150, 1));
        await page.locator('#toggle').click();
        // A phone keeps drawing frames while its audio clock restarts (asynchronously) after a pause.
        let running = false; for (let i = 0; i < 40 && !running; i++) { await real(page, [50]); running = (await events(page)).audio === 'running'; }
        await real(page, steady(1000 / 150, 2));
        const e = hit && (await events(page)).log.find(x => x.id === hit.id);
        const res = { hit, running, h: e ? e.h : null, outcome: e ? e.outcome : null, plays: e ? playsOf(e) : null, withdrawn: e ? withdrawals(e).length : null };
        if (kind === 'unstarted' && hit && !(hit.audioAfterPause < hit.start - 0.01)) { discarded.push(res); continue; }
        return { ...res, discarded };
      }
      return { hit: null, discarded };
    };
    const ps = await pauseTrial('started'); await collect();
    ps.observed = ps.hit ? judge(await ev(ps.hit.id)) : null;
    check('T6 pause: a sound that had already started is not withdrawn and never plays again (heard once, observed on Web Audio)', !!ps.hit && ps.hit.audioAtPause >= ps.hit.start + 0.01 - EPS && ps.hit.matchAfterPause < ps.hit.at && ps.running && ps.plays === 1 && ps.withdrawn === 0 && ps.observed.ok && ps.observed.heardGroups === 1, JSON.stringify(ps));
    const pu = await pauseTrial('unstarted'); await collect();
    pu.observed = pu.hit ? judge(await ev(pu.hit.id)) : null;
    check('T6 pause: a sound that had not started is withdrawn, kept, and played once after resuming', !!pu.hit && pu.running && pu.withdrawn === 1 && pu.plays === 1 && pu.outcome === 'scheduled' && pu.discarded.every(d => d.plays <= 1) && pu.observed.ok && pu.observed.heardGroups === 1,
      JSON.stringify(pu));
    report.pauseTrials = { started: ps, unstarted: pu };
    // T6e: brief audio interruptions (the audio clock stops while the match keeps running), repeated.
    const trials = [];
    for (let trial = 0; trial < 6; trial++) {
      let armed = false;
      for (let i = 0; i < 400 && !armed; i++) { await real(page, [i % 2 ? 300 : 150]); armed = (await events(page)).ahead > 0; }
      await page.evaluate(() => window.__ctxs[0].suspend());
      await real(page, [150, 300]);
      const during = await events(page);
      await page.evaluate(() => window.__ctxs[0].resume());
      let running = false; for (let i = 0; i < 40 && !running; i++) { await real(page, [50]); running = (await events(page)).audio === 'running'; }
      await real(page, alternate(150, 300, 2));
      trials.push({ armed, running, heldDuring: during.held, audioDuring: during.audio });
      await collect();
    }
    const logI = (await events(page)).log, keptI = logI.filter(e => e.h.some(x => x[0] === 'held'));
    check('T6 audio interruption: sounds are kept while the audio clock is stopped, then played once or expired',
      trials.every(t => t.armed && t.running && t.audioDuring !== 'running') && trials.some(t => t.heldDuring > 0) && keptI.length > 0 && keptI.every(e => playsOf(e) <= 1 && e.outcome !== 'held'),
      JSON.stringify({ trials, kept: keptI.length, wrong: keptI.filter(e => playsOf(e) > 1 || e.outcome === 'held').slice(0, 3).map(e => ({ id: e.id, h: e.h })) }));
    report.interruptions = { trials, eventsKept: keptI.length, outcomes: keptI.reduce((o, e) => (o[e.outcome] = (o[e.outcome] || 0) + 1, o), {}) };
    // T6g: graphics context lost and restored, sound on. A contact sound is scheduled ahead of the match clock and
    // allowed to start on the audio clock (no frame runs meanwhile, so the match clock has not reached it); then the
    // context is lost, one long frame passes, and it is restored. The sound counts as played: after the restore the
    // timeline continues where it was, so it is never walked or played again.
    const restoreTrials = [];
    for (let trial = 0; trial < 6; trial++) {
      await collect(); const w0 = (await events(page)).counts.walked, ids0 = new Set(seen.keys());
      let arm = null;
      for (let i = 0; i < 600 && !arm; i++) arm = await page.evaluate(async () => {
        await window.__vt.real([150]);
        const T = window.__m1Clock().matchTime, ctx = window.__ctxs[0];
        const pick = window.__m1Events(true).log.find(e => (e.type === 'hit' || e.type === 'bounce') && e.outcome === 'scheduled' && e.at > T + 0.06 && e.start > ctx.currentTime);
        if (!pick || ctx.state !== 'running') return null;
        const deadline = performance.now() + 1500;
        while (ctx.state === 'running' && ctx.currentTime < pick.start + 0.01 && performance.now() < deadline) await new Promise(r => setTimeout(r, 4));
        if (ctx.currentTime < pick.start + 0.01) return null;
        const cv = document.getElementById('screen'), gl = cv && (cv.getContext('webgl2') || cv.getContext('webgl'));
        const x = window.__qaLoseExt || (gl && gl.getExtension('WEBGL_lose_context'));
        if (!x) return { error: 'no WEBGL_lose_context' };
        window.__qaLoseExt = x; const audioAtLoss = ctx.currentTime; x.loseContext();
        return { key: pick.k + ':' + pick.type, at: pick.at, T, start: pick.start, audioAtLoss };
      });
      if (!arm || arm.error) { restoreTrials.push({ trial, arm }); break; }
      await real(page, [600]);
      const lostSeen = (await clock(page)).reasons.includes('graphics-lost');
      await page.evaluate(() => window.__qaLoseExt.restoreContext());
      await real(page, steady(60, 3));
      const restored = !(await clock(page)).reasons.includes('graphics-lost');
      await collect();
      const entries = [...seen.values()].filter(e => keyOf(e) === arm.key), walks = (await events(page)).counts.walked - w0, fresh = [...seen.keys()].filter(k => !ids0.has(k)).length;
      const observed = judge(await ev('cc:' + arm.key));
      restoreTrials.push({ trial, ...arm, lostSeen, restored, entries: entries.length, plays: entries.reduce((n, e) => n + playsOf(e), 0), walks, fresh, observed: { ok: observed.ok, outcome: observed.outcome, heardGroups: observed.heardGroups } });
      await real(page, steady(1000 / 150, 2));
    }
    check('T6 graphics context lost and restored (sound on): a sound that started before the loss plays once, never again after the restore',
      restoreTrials.length === 6 && restoreTrials.every(t => t.arm === undefined && t.lostSeen && t.restored && t.audioAtLoss >= t.start + 0.01 - EPS && t.at > t.T && t.entries === 1 && t.plays === 1 && t.walks === t.fresh && t.observed.ok && t.observed.heardGroups === 1), JSON.stringify(restoreTrials));
    report.restoreTrials = restoreTrials;
    // T6h: umpire calls switched off while a call waits for its time: it stays silent and nothing is spoken.
    // Since slice 2 a call waits ('pending') only when the device voice speaks it (speech cannot be scheduled ahead),
    // so a device voice is chosen in the Umpire voice menu for this check, and the built-in voice again after it.
    // The recorded calls, which are scheduled ahead instead, are checked in S4 and S5.
    const umpireOff = async on => page.evaluate(on => { const el = document.getElementById('f30Umpire'); el.value = on ? 'on' : 'off'; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; }, on);
    const pickVoice = v => page.evaluate(v => { const el = document.getElementById('f48Voice'); if (!el) return null; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; }, v);
    const picked = await pickVoice('');
    let waiting = null;
    for (let i = 0; i < 900 && !waiting; i++) { await real(page, [150]); waiting = (await events(page)).log.find(e => e.type === 'call' && e.outcome === 'pending') || null; }
    let umpire = { waiting: waiting && { id: waiting.id, at: waiting.at } };
    if (waiting) {
      const spoken0 = await page.evaluate(() => window.__speech.length);
      await umpireOff(false);
      const T1 = (await clock(page)).matchTime;
      await real(page, steady(1000 / 150, Math.max(1, waiting.at - T1 + 1)));
      const e = (await events(page)).log.find(x => x.id === waiting.id), spoken = await page.evaluate(n => window.__speech.slice(n), spoken0);
      await umpireOff(true);
      umpire = { ...umpire, outcome: e && e.outcome, h: e && e.h, spokenWhileOff: spoken };
    }
    await pickVoice('clips'); umpire.voice = picked;
    await collect();
    check('T6 umpire calls switched off while a call waits: it stays silent and nothing is spoken', !!waiting && umpire.outcome === 'silent' && !umpire.h.some(x => x[0] === 'said') && umpire.spokenWhileOff.length === 0, JSON.stringify(umpire));
    report.umpireOff = umpire;
    // T6f: mute drops everything not yet played; events walked while muted stay silent; after unmuting, sounds
    // play again within their expiry.
    const m0 = (await clock(page)).matchTime;
    await page.locator('#volume').click();
    await realUntil(() => alternate(150, 300, 2), l => l.filter(e => e.walkT > m0 + 0.3).length >= 3, 90);
    const mU = (await clock(page)).matchTime;
    await page.locator('#volume').click();
    await realUntil(() => alternate(150, 300, 2), l => l.filter(e => e.walkT > mU + 0.5 && isContact(e)).length >= 3, 90);
    const lm = (await events(page)).log;
    const walkedMuted = lm.filter(e => e.walkT > m0 + 0.3 && e.walkT <= mU), walkedAfter = lm.filter(e => e.walkT > mU + 0.5), playedAfter = walkedAfter.filter(e => e.outcome === 'scheduled');
    check('T6 mute: events walked while muted stay silent (no backlog on unmute)', walkedMuted.length > 0 && walkedMuted.every(e => e.outcome === 'silent'), JSON.stringify(walkedMuted.filter(e => e.outcome !== 'silent').slice(0, 3).map(e => ({ id: e.id, h: e.h }))));
    const skipped = lm.filter(e => e.at > mU && e.type !== 'call' && e.outcome === 'silent');
    check('T6 unmute: no match sound after the moment sound returns is skipped', walkedAfter.length > 0 && skipped.length === 0, JSON.stringify(skipped.slice(0, 3).map(e => ({ id: e.id, at: e.at, h: e.h }))));
    check('T6 unmute: match sounds play again, each within its expiry', playedAfter.length > 0 && playedAfter.every(e => e.schedT - e.at <= EXPIRY[e.type] + EPS), JSON.stringify({ after: walkedAfter.length, played: playedAfter.length }));
    // Whole real-time session.
    await collect();
    const walkedTotal = (await events(page)).counts.walked, all = [...seen.values()], keys = all.map(keyOf), wd = all.flatMap(withdrawals);
    const playsByKey = new Map(); for (const e of all) playsByKey.set(keyOf(e), (playsByKey.get(keyOf(e)) || 0) + playsOf(e));
    const twice = [...playsByKey.entries()].filter(([, n]) => n > 1);
    check('T6 every event was walked exactly once, and the whole session was inspected (walks counted by the app equal the distinct events collected)', all.length === walkedTotal && keys.length === new Set(keys).size, JSON.stringify({ collected: all.length, walked: walkedTotal }));
    check('T6 the app counts no sound as played twice (by match slot and event type)', twice.length === 0, JSON.stringify(twice.slice(0, 3).map(([k, n]) => ({ key: k, plays: n, h: all.filter(e => keyOf(e) === k).map(e => e.h) }))));
    // Observed on Web Audio for the whole session: each scheduling the app records is one voice; a withdrawn one never
    // reaches the speakers; the last one, counted as played, reaches them in every part; no event is heard twice.
    const audit = await page.evaluate(() => window.__waAudit()), vById = new Map();
    for (const v of audit.voices) { if (!vById.has(v.id)) vById.set(v.id, []); vById.get(v.id).push(v); }
    const prob = { count: [], withdrawnHeard: [], playedUnheard: [], heardTwice: [] }; let nWithdrawn = 0, nPlayed = 0;
    for (const e of all) {
      const sch = e.h.map((x, i) => [x, i]).filter(([x]) => x[0] === 'scheduled'), vs = vById.get(e.id) || [];
      if (sch.length !== vs.length) { prob.count.push({ id: e.id, scheduled: sch.length, voices: vs.length, h: e.h }); continue; }
      let heard = 0;
      sch.forEach(([, i], j) => { const nx = e.h[i + 1], v = vs[j]; if (v.heard) heard++;
        if (nx && (nx[0] === 'held' || nx[0] === 'cancelled')) { nWithdrawn++; if (v.heard) prob.withdrawnHeard.push({ id: e.id, v, h: e.h }); }
        else { nPlayed++; if (!v.future && v.heard < v.n) prob.playedUnheard.push({ id: e.id, v, h: e.h }); } });
      if (heard > 1) prob.heardTwice.push({ id: e.id, h: e.h, vs });
    }
    const orphans = audit.voices.filter(v => !seen.has(v.id));
    check('T6 every scheduling the app records is one Web Audio voice, and every voice belongs to a recorded event', !audit.error && audit.voices.length > 0 && prob.count.length === 0 && orphans.length === 0, JSON.stringify({ error: audit.error, voices: audit.voices.length, count: prob.count.slice(0, 3), orphans: orphans.slice(0, 3) }));
    check('T6 every withdrawn sound was silenced before it started (observed on Web Audio)', nWithdrawn > 0 && prob.withdrawnHeard.length === 0, JSON.stringify({ withdrawn: nWithdrawn, heard: prob.withdrawnHeard.slice(0, 3) }));
    check('T6 every sound counted as played was heard, in every part, when it started (observed on Web Audio)', nPlayed > 0 && prob.playedUnheard.length === 0, JSON.stringify({ played: nPlayed, unheard: prob.playedUnheard.slice(0, 3) }));
    check('T6 no event was heard twice (observed on Web Audio)', prob.heardTwice.length === 0, JSON.stringify(prob.heardTwice.slice(0, 3)));
    report.session = { events: all.length, played: all.filter(e => e.outcome === 'scheduled' || e.outcome === 'said').length, voices: audit.voices.length, sourceStarts: audit.starts, withdrawnObserved: nWithdrawn, playedObserved: nPlayed, appWithdrawals: wd.length };
    vtErrS = await page.evaluate(() => window.__vt.errors);
    check('No page, console, resource or frame errors (sound on, real time)', !errs.length && !vtErrS.length, JSON.stringify(errs.concat(vtErrS).slice(0, 5)));
    await page.close();

    // ---------- Negative controls: the pre-M1 rule loses time and breaks the rhythm ----------
    ({ page, errs } = await openPage(browser, '?test=1&clock=legacy'));
    const legacyRow = await measure(page, 'NEGATIVE CONTROL legacy 0.25 s cap, uneven 150/300 ms', alternate(150, 300, 30), { legacy: true });
    check('Negative control: the legacy clock loses time on uneven frames (so the ratio check can fail)', legacyRow.ratio < 0.95, legacyRow.ratio);
    report.matrix.push(legacyRow);
    await page.close();
    ({ page, errs } = await openPage(browser, '?test=1&clock=legacy', { sound: true }));
    for (let s = 0; s < 90 && (await events(page)).log.filter(e => e.id.startsWith('legacy:')).length < 8; s += 3) await real(page, alternate(150, 300, 3));
    const ll = (await events(page)).log.filter(e => e.id.startsWith('legacy:')), lr = rhythm(ll);
    check('Negative control: under the legacy rule, contact sounds break the match rhythm (so the rhythm check can fail)', lr.pairs > 0 && lr.maxMs > 40, JSON.stringify(lr));
    report.matrix.push({ label: 'NEGATIVE CONTROL legacy rule, real time, uneven 150/300 ms', contacts: ll.length, rhythm: lr });
    await page.close();
    }
    if (!ONLY || ONLY === 'T8') await findings(browser, report);
    if (!ONLY || ONLY === 'S') await voiceChecks(browser, report);
    if (!ONLY || ONLY === 'D15') await callTimingChecks(browser, report);
    if (!ONLY || ONLY === 'H') await hintChecks(browser, report);
    if (!ONLY || ONLY === 'D16') await ballKidChecks(browser, report);
    if (!ONLY || ONLY === 'C') await courtChecks(browser, report);
    if (!ONLY || ONLY === 'D17') await deviceTestChecks(browser, report);
  } catch (e) {
    check('Test run completed', false, e && e.stack || e);
  } finally {
    await browser.close();
  }
  report.finishedAt = new Date().toISOString();
  report.results = results;
  report.summary = { checks: results.length, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
  try { fs.mkdirSync(require('node:path').dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n'); } catch (e) { console.error('report not written', e.message); }
  console.log(JSON.stringify(report.summary));
  process.exitCode = report.summary.failed ? 1 : 0;
})();
