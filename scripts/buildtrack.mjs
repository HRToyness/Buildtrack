#!/usr/bin/env node
// buildtrack: build progress, time, cost and forecast tracking for Claude Code.
// One file, no dependencies. Everything is driven by hooks and the status line,
// so tracking itself costs no tokens.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const P = path.join;
const HOME = process.env.BUILDTRACK_HOME || P(os.homedir(), '.claude', 'buildtrack');
const SELF = fileURLToPath(import.meta.url);
const STABLE = P(HOME, 'buildtrack.mjs');
const STABLE_CMD = STABLE.replace(/\\/g, '/'); // forward slashes survive Git Bash on Windows
const now = () => (process.env.BUILDTRACK_NOW ? +process.env.BUILDTRACK_NOW : Date.now());
const MIN = 60000, DAY = 86400000;

// Fallback list prices in USD per million tokens: [match, input, output, cache write, cache read].
// Only used for sessions where the status line did not report a cost. First match wins.
const PRICES = [
  ['fable-5-2', 8, 40, 10, 0.2], ['mythos-5-2', 8, 40, 10, 0.2],
  ['fable', 10, 50, 12.5, 0.25], ['mythos', 10, 50, 12.5, 0.25],
  ['opus-5-5', 4, 20, 5, 0.2], ['opus', 5, 25, 6.25, 0.5],
  ['sonnet-4', 3, 15, 3.75, 0.3], ['sonnet', 2, 10, 2.5, 0.1],
  ['haiku-4', 1, 5, 1.25, 0.1], ['haiku', 0.1, 0.5, 0.125, 0.01],
];
const DEFAULTS = {
  hourlyRate: 0, currency: 'EUR', usdToCurrency: null,
  humanIdleCapMin: 10, throughputWindowDays: 14, chainStatusline: null, prices: PRICES,
};

// ---------- small helpers ----------
const rj = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const wj = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const t = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(t, JSON.stringify(o, null, 2));
  fs.renameSync(t, f);
};
const config = () => ({ ...DEFAULTS, ...(rj(P(HOME, 'config.json'), {}) || {}) });
const stdin = () => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } };
const dir = (root) => P(root, '.buildtrack');
const cacheDir = (root) => { const c = P(dir(root), 'cache'); fs.mkdirSync(c, { recursive: true }); return c; };
const log = (root, ev) => fs.appendFileSync(P(dir(root), 'events.jsonl'), JSON.stringify({ t: now(), ...ev }) + '\n');
const events = (root) => {
  let txt = ''; try { txt = fs.readFileSync(P(dir(root), 'events.jsonl'), 'utf8'); } catch {}
  const out = [];
  for (const l of txt.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out.sort((a, b) => a.t - b.t);
};

function findRoot(start) {
  const has = (d) => fs.existsSync(P(d, '.buildtrack', 'plan.json'));
  let d = path.resolve(start || process.cwd());
  for (;;) {
    if (has(d) || fs.existsSync(P(d, '.git'))) {
      // In a git worktree, log to the main checkout so parallel worktrees share one log.
      try {
        if (fs.statSync(P(d, '.git')).isFile()) {
          const c = execSync('git rev-parse --path-format=absolute --git-common-dir', { cwd: d, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim();
          if (c && has(path.dirname(c))) return path.dirname(c);
        }
      } catch {}
      if (has(d)) return d;
    }
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}

const hist = () => rj(P(HOME, 'history.json'), { turns: [], agents: {} }) || { turns: [], agents: {} };
function pushHist(kind, type, sec) {
  if (!(sec > 0)) return;
  const h = hist();
  if (kind === 'turns') h.turns = [...(h.turns || []), Math.round(sec)].slice(-300);
  else { h.agents ??= {}; h.agents[type] = [...(h.agents[type] || []), Math.round(sec)].slice(-100); }
  wj(P(HOME, 'history.json'), h);
}
// Median remaining time among past runs that lasted longer than this one already has.
function eta(samples, elapsedSec) {
  if (!samples || samples.length < 3) return null;
  const longer = samples.filter((x) => x > elapsedSec).sort((a, b) => a - b);
  if (!longer.length) return { over: true, n: samples.length };
  return { left: longer[Math.floor(longer.length / 2)] - elapsedSec, n: samples.length };
}

// ---------- formatting ----------
const fd = (m) => {
  if (m == null || Number.isNaN(m)) return '–';
  m = Math.round(m);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
};
const fs_ = (sec) => (sec < 90 ? `${Math.round(sec)}s` : fd(sec / 60));
const usd = (x) => (x == null ? '–' : `$${x < 10 ? x.toFixed(2) : Math.round(x)}`);
const sym = (c) => ({ EUR: '€', USD: '$', GBP: '£' }[c] || c + ' ');
const cur = (x, c) => (x == null ? '–' : `${sym(c)}${Math.round(x)}`);
const bar = (f, w = 20) => { const n = Math.max(0, Math.min(w, Math.round(f * w))); return '█'.repeat(n) + '░'.repeat(w - n); };
const pad = (s, w) => { s = String(s); return s.length > w ? s.slice(0, w - 1) + '…' : s.padEnd(w); };
const rpad = (s, w) => String(s).padStart(w);
const fdate = (t) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

// ---------- the model: plan + events -> actuals + forecast ----------
function compute(root, T = now()) {
  const cfg = config();
  const plan = rj(P(dir(root), 'plan.json'), {}) || {};
  const evs = events(root);
  const steps = [], byId = new Map();
  for (const ph of plan.phases || []) for (const st of ph.steps || []) {
    const o = {
      id: String(st.id), name: st.name || '', tier: st.tier || '', phase: String(ph.id), phaseName: ph.name || '',
      estAi: +st.est?.ai || 0, estMe: +st.est?.me || 0, ai: 0, me: 0, usd: 0, status: 'todo',
    };
    steps.push(o); byId.set(o.id, o);
  }
  const un = { ai: 0, me: 0, usd: 0 }; // work outside any step
  const S = {}, def = [], raw = [], costs = [], runs = [], scope = [], starts = [];
  const ss = (id) => (S[id] ??= { ch: [], open: null, last: null, ended: false });
  const last = (arr) => (arr.length ? arr[arr.length - 1].step : null);
  const slSess = new Set(evs.filter((e) => e.e === 'cost' && e.src === 'sl').map((e) => e.s));

  for (const e of evs) {
    const x = e.s != null ? ss(e.s) : null;
    switch (e.e) {
      case 'step_start': {
        const st = byId.get(String(e.step));
        if (st) { st.status = 'active'; st.startedAt ??= e.t; delete st.doneAt; (st.win ??= []).push({ a: e.t, b: null }); }
        starts.push({ t: e.t, s: e.s, step: String(e.step) });
        def.push({ t: e.t, step: String(e.step) });
        if (x) x.ch.push({ t: e.t, step: String(e.step) });
        break;
      }
      case 'bind': if (x && byId.has(String(e.step))) x.ch.push({ t: e.t, step: String(e.step) }); break;
      case 'step_done': {
        const id = String(e.step), st = byId.get(id);
        if (st) { st.status = 'done'; st.doneAt = e.t; const w = st.win?.[st.win.length - 1]; if (w && w.b == null) w.b = e.t; }
        if (last(def) === id) def.push({ t: e.t, step: null });
        for (const y of Object.values(S)) if (last(y.ch) === id) y.ch.push({ t: e.t, step: null });
        break;
      }
      case 'prompt': {
        if (!x) break;
        if (x.open != null) raw.push({ a: x.open, b: Math.max(x.open, x.last ?? x.open), s: e.s, k: 'ai' });
        // Your time: the gap since this session last did something. A gap longer than the cap
        // means you were away, so only two minutes for writing the prompt are counted.
        const gap = x.last != null ? e.t - x.last : MIN;
        raw.push({ a: e.t - (gap <= cfg.humanIdleCapMin * MIN ? gap : 2 * MIN), b: e.t, s: e.s, k: 'me' });
        x.open = e.t;
        break;
      }
      case 'stop': case 'session_end':
        if (!x) break;
        if (x.open != null) { raw.push({ a: x.open, b: e.t, s: e.s, k: 'ai' }); x.open = null; }
        if (e.e === 'session_end') x.ended = true;
        break;
      case 'session_start': if (x) x.ended = false; break;
      case 'cost': costs.push(e); break;
      case 'tok': if (!slSess.has(e.s)) costs.push(e); break;
      case 'agent_start': {
        // A resumed subagent keeps its id, so it inherits the description and step of its first run.
        const prev = runs.filter((r) => r.id === e.id).pop();
        if (prev && prev.end == null) prev.end = e.t;
        runs.push({ id: e.id, s: e.s, type: e.type || prev?.type || 'agent', desc: e.desc || prev?.desc || '', start: e.t, end: null, prev });
        break;
      }
      case 'agent_stop': { const r = runs.filter((r) => r.id === e.id && r.end == null).pop(); if (r) r.end = e.t; break; }
      case 'plan': scope.push(e); break;
    }
    if (x) x.last = e.t;
  }

  // Turns still running. A session that has been silent for 20 minutes is treated as stalled.
  const running = [];
  for (const [id, x] of Object.entries(S)) {
    if (x.open == null || x.ended) continue;
    const live = T - x.last < 20 * MIN;
    raw.push({ a: x.open, b: live ? T : x.last, s: id, k: 'ai' });
    if (live) running.push({ s: id, since: x.open });
  }

  const stepAt = (s, t) => {
    const f = (arr) => { let v = null; for (const c of arr) { if (c.t <= t) v = c.step; else break; } return v; };
    return (S[s] && f(S[s].ch)) || f(def);
  };
  const pieces = []; // {end, min} for the throughput window
  const busy = []; // every interval in which Claude was working, for elapsed time
  const add = (a, b, s, k) => {
    if (!(b > a)) return;
    const cuts = [...(S[s]?.ch || []), ...def].map((c) => c.t).filter((t) => t > a && t < b).sort((p, q) => p - q);
    const pts = [a, ...cuts, b];
    for (let i = 0; i < pts.length - 1; i++) {
      const m = (pts[i + 1] - pts[i]) / MIN;
      (byId.get(stepAt(s, pts[i])) || un)[k] += m;
      if (k === 'ai') busy.push([pts[i], pts[i + 1]]);
      pieces.push({ end: pts[i + 1], min: m });
    }
  };
  // Which step a subagent works on: its own earlier run, a step id in its description, a step
  // started in the same few seconds, or else whatever step the session is on.
  const activeAt = (st, t) => (st.win || []).some((w) => w.a <= t + 2000 && (w.b == null || w.b >= t));
  for (const r of runs) {
    if (r.prev) { r.step = r.prev.step; continue; }
    let id = null;
    for (const tok of r.desc.match(/\d+(?:\.\d+)*/g) || []) {
      if (byId.has(tok)) { id = tok; break; }
      const c = steps.filter((st) => st.id.endsWith('.' + tok) && activeAt(st, r.start));
      if (c.length === 1) { id = c[0].id; break; }
    }
    if (!id) { const near = starts.filter((x) => x.s === r.s && Math.abs(x.t - r.start) <= 5000); if (near.length === 1) id = near[0].step; }
    r.step = id || stepAt(r.s, r.start);
  }
  // Claude time = every subagent run, plus the main session's turns while no subagent of it runs
  // (otherwise a main session that waits on its subagents would be counted twice).
  for (const r of runs) {
    const live = r.end == null && !S[r.s]?.ended && T - r.start < 6 * 3600000;
    r.live = live;
    const b = r.end ?? (live ? T : null);
    if (b == null || !(b > r.start)) continue;
    const m = (b - r.start) / MIN;
    (byId.get(r.step) || un).ai += m;
    pieces.push({ end: b, min: m });
    busy.push([r.start, b]);
  }
  for (const r of raw) {
    if (r.k !== 'ai') continue;
    let segs = [[r.a, r.b]];
    for (const g of runs) {
      if (g.s !== r.s) continue;
      const ga = g.start, gb = g.end ?? (g.live ? T : g.start);
      segs = segs.flatMap(([a, b2]) => (gb <= a || ga >= b2 ? [[a, b2]] : [[a, Math.min(ga, b2)], [Math.max(gb, a), b2]].filter(([p, q]) => q > p)));
    }
    for (const [a, b2] of segs) add(a, b2, r.s, 'ai');
  }
  // Your time is a union across sessions, so two parallel sessions never double count you.
  let end = 0;
  for (const r of raw.filter((r) => r.k === 'me').sort((p, q) => p.a - q.a)) {
    const a = Math.max(r.a, end);
    if (r.b > a) { add(a, r.b, r.s, 'me'); end = r.b; }
  }
  // The session reports one cost for everything in it, so a cost that arrives while subagents
  // run is shared equally between the steps those subagents are on.
  for (const c of costs) {
    const on = [...new Set(runs.filter((r) => r.s === c.s && r.start <= c.t && (r.end ?? (r.live ? T : r.start)) >= c.t).map((r) => r.step))];
    const ids = on.length ? on : [stepAt(c.s, c.t)];
    for (const id of ids) (byId.get(id) || un).usd += (+c.usd || 0) / ids.length;
  }

  // ---- forecast ----
  const sum = (arr, f) => arr.reduce((n, x) => n + f(x), 0);
  const done = steps.filter((s) => s.status === 'done');
  const estAiAll = sum(steps, (s) => s.estAi), estMeAll = sum(steps, (s) => s.estMe);
  const factor = (k, estK, estAll) => {
    const d = done.filter((s) => s[estK] > 0);
    if (!d.length) return 1;
    const prior = estAll / Math.max(1, steps.length); // one average step of trust in the plan, then the actuals take over
    return (sum(d, (s) => s[k]) + prior) / (sum(d, (s) => s[estK]) + prior);
  };
  const fAi = factor('ai', 'estAi', estAiAll), fMe = factor('me', 'estMe', estMeAll);
  const spent = { ai: sum(steps, (s) => s.ai) + un.ai, me: sum(steps, (s) => s.me) + un.me, usd: sum(steps, (s) => s.usd) + un.usd };
  const oh = (k) => { const a = sum(steps, (s) => s[k]); return a > 0 ? Math.min(1, un[k] / a) : 0; };
  const ohAi = oh('ai'), ohMe = oh('me');
  const tierAi = {}, tierUsd = {};
  for (const s of steps) { tierAi[s.tier] = (tierAi[s.tier] || 0) + s.ai; tierUsd[s.tier] = (tierUsd[s.tier] || 0) + s.usd; }
  const rateAll = spent.ai >= 10 && spent.usd > 0 ? spent.usd / spent.ai : null;
  const rate = (tier) => (tierAi[tier] >= 30 && tierUsd[tier] > 0 ? tierUsd[tier] / tierAi[tier] : rateAll);

  const rem = { ai: 0, me: 0, usd: 0 };
  let usdKnown = true, effDone = 0;
  for (const s of steps) {
    const eAi = s.estAi * fAi, eMe = s.estMe * fMe;
    let rAi = 0, rMe = 0;
    if (s.status === 'todo') { rAi = eAi; rMe = eMe; }
    if (s.status === 'active') { rAi = Math.max(eAi - s.ai, 0.15 * eAi); rMe = Math.max(eMe - s.me, 0.15 * eMe); }
    rAi *= 1 + ohAi; rMe *= 1 + ohMe;
    s.remAi = rAi; s.remMe = rMe;
    rem.ai += rAi; rem.me += rMe;
    if (rAi > 0) { const r = rate(s.tier); if (r == null) usdKnown = false; else rem.usd += rAi * r; }
    const eff = s.estAi + s.estMe;
    if (s.status === 'done') effDone += eff;
    else if (s.status === 'active' && eAi + eMe > 0) effDone += eff * Math.min(0.9, (s.ai + s.me) / (eAi + eMe));
  }
  if (!usdKnown) rem.usd = null;
  const t0 = evs.length ? evs[0].t : T;
  const span = Math.max(1, Math.min(cfg.throughputWindowDays, Math.ceil((T - t0) / DAY)));
  const perDay = sum(pieces.filter((p) => p.end >= T - span * DAY), (p) => p.min) / span;
  const finish = rem.ai + rem.me <= 0 ? T : perDay >= 1 ? T + ((rem.ai + rem.me) / perDay) * DAY : null;

  const h = hist();
  const live = [];
  for (const a of runs) {
    if (!a.live) continue;
    const el = (T - a.start) / 1000;
    const samples = (h.agents?.[a.type]?.length >= 3 ? h.agents[a.type] : Object.values(h.agents || {}).flat());
    live.push({ kind: 'agent', label: a.type, desc: a.desc, elapsed: el, eta: eta(samples, el) });
  }
  for (const r of running) {
    const el = (T - r.since) / 1000;
    live.push({ kind: 'turn', label: 'main turn', desc: String(r.s).slice(0, 6), elapsed: el, eta: eta(h.turns, el), step: stepAt(r.s, T) });
  }

  // Work versus elapsed: agents running side by side add up as work, but you only wait once.
  let wall = 0, upto = 0;
  for (const [a, b] of busy.sort((p, q) => p[0] - q[0])) { const from = Math.max(a, upto); if (b > from) { wall += (b - from) / MIN; upto = b; } }
  const par = wall > 0 ? Math.max(1, spent.ai / wall) : 1;
  const left = rem.ai / par + rem.me; // waiting time from here, at the parallelism seen so far
  const effAll = estAiAll + estMeAll;
  return {
    cfg, plan, steps, un, spent, rem, fAi, fMe, perDay, span, finish, live, scope, wall, par, left,
    pct: effAll > 0 ? effDone / effAll : 0, nDone: done.length,
    active: steps.filter((s) => s.status === 'active'), next: steps.find((s) => s.status === 'todo'),
    youCost: (m) => (cfg.hourlyRate > 0 ? (m / 60) * cfg.hourlyRate : null),
    stepOf: (s) => { const st = byId.get(stepAt(s, T)); return st && st.status === 'active' ? st : null; },
  };
}

// ---------- report ----------
function liveLine(l) {
  const e = l.eta;
  const tail = !e ? 'no history yet' : e.over ? `longer than all ${e.n} past runs` : `~${fs_(e.left)} left (n=${e.n})`;
  return `${l.label}${l.desc ? ` "${l.desc}"` : ''}  ${fs_(l.elapsed)} elapsed, ${tail}`;
}
function report(root) {
  const m = compute(root), c = m.cfg, L = [];
  const name = m.plan.project || path.basename(root);
  L.push(`BUILDTRACK  ${name}    ${fdate(now())}`);
  L.push(`${bar(m.pct, 30)} ${Math.round(m.pct * 100)}% by estimated effort · ${m.nDone}/${m.steps.length} steps done`);
  L.push('');
  L.push(`${pad('Phase / step', 38)}${pad('tier', 7)}${rpad('est', 7)}${rpad('Claude', 8)}${rpad('you', 7)}${rpad('AI cost', 9)}  status`);
  const row = (label, tier, est, ai, me, u, status) =>
    L.push(`${pad(label, 38)}${pad(tier, 7)}${rpad(fd(est), 7)}${rpad(fd(ai), 8)}${rpad(fd(me), 7)}${rpad(usd(u), 9)}  ${status}`);
  let phase = null;
  for (const s of m.steps) {
    if (s.phase !== phase) {
      phase = s.phase;
      const ps = m.steps.filter((x) => x.phase === phase), t = (f) => ps.reduce((n, x) => n + f(x), 0);
      const d = ps.filter((x) => x.status === 'done').length;
      row(`${phase} ${s.phaseName}`, '', t((x) => x.estAi + x.estMe), t((x) => x.ai), t((x) => x.me), t((x) => x.usd), `${bar(d / ps.length, 10)} ${d}/${ps.length}`);
    }
    const est = s.estAi + s.estMe, act = s.ai + s.me;
    const status = s.status === 'done' ? `✓ ×${est > 0 ? (act / est).toFixed(2) : '–'}`
      : s.status === 'active' ? `▶ ~${fd(s.remAi + s.remMe)} left` : '·';
    row(`  ${s.id} ${s.name}`, s.tier, est, s.ai, s.me, s.usd, status);
  }
  if (m.un.ai + m.un.me > 0) row('  (outside any step)', '', null, m.un.ai, m.un.me, m.un.usd, '');
  L.push('');
  const yc = m.youCost(m.spent.me), ycr = m.youCost(m.rem.me);
  const total = (u, y) => (c.usdToCurrency && u != null && y != null ? ` · total ${cur(u * c.usdToCurrency + y, c.currency)}` : '');
  L.push(`Spent      Claude ${fd(m.spent.ai)} of work in ${fd(m.wall)} elapsed${m.par >= 1.05 ? ` (${m.par.toFixed(1)} agents at once on average)` : ''} · you ${fd(m.spent.me)} · AI ${usd(m.spent.usd)}${yc != null ? ` · you ${cur(yc, c.currency)}` : ''}${total(m.spent.usd, yc)}`);
  L.push(`Remaining  Claude ~${fd(m.rem.ai)} of work${m.par >= 1.05 ? `, ~${fd(m.rem.ai / m.par)} elapsed at that rate` : ''} · you ~${fd(m.rem.me)} · AI ~${usd(m.rem.usd)}${ycr != null ? ` · you ~${cur(ycr, c.currency)}` : ''}${total(m.rem.usd, ycr)}`);
  L.push(`Pace       Claude ×${m.fAi.toFixed(2)}, you ×${m.fMe.toFixed(2)} versus estimate (${m.nDone} done step${m.nDone === 1 ? '' : 's'}) · ${fd(m.perDay)} build time per day over the last ${m.span}d`);
  L.push(`Finish     ${m.finish ? (m.rem.ai + m.rem.me <= 0 ? 'done' : `~ ${fdate(m.finish)} at this pace`) : 'not enough activity yet for a date'}`);
  if (m.scope.length > 1) {
    const a = m.scope[0], b = m.scope[m.scope.length - 1];
    L.push(`Scope      plan started at ${fd(a.ai + a.me)} (${a.steps} steps), now ${fd(b.ai + b.me)} (${b.steps} steps)`);
  }
  if (m.live.length) { L.push(''); L.push('Running now'); for (const l of m.live) L.push(`  ▶ ${liveLine(l)}`); }
  return L.join('\n');
}
function reportAll() {
  const roots = (rj(P(HOME, 'projects.json'), []) || []).filter((r) => fs.existsSync(P(r, '.buildtrack', 'plan.json')));
  if (!roots.length) return 'No tracked projects yet.';
  const L = [`${pad('Project', 26)}${pad('progress', 28)}${rpad('elapsed', 8)}${rpad('left', 8)}${rpad('AI cost', 9)}  finish`];
  for (const r of roots) {
    const m = compute(r);
    L.push(`${pad(m.plan.project || path.basename(r), 26)}${bar(m.pct, 20)} ${rpad(Math.round(m.pct * 100) + '%', 4)}   ${rpad(fd(m.wall + m.spent.me), 8)}${rpad(fd(m.left), 8)}${rpad(usd(m.spent.usd), 9)}  ${m.finish ? fdate(m.finish) : '–'}`);
  }
  return L.join('\n');
}

// ---------- status line ----------
function statusline() {
  let inp = {}; const rawIn = stdin(); try { inp = JSON.parse(rawIn || '{}'); } catch {}
  const cfg = config(), out = [];
  if (cfg.chainStatusline) {
    try { const r = spawnSync(cfg.chainStatusline, { shell: true, input: rawIn, timeout: 2000 }); if (r.stdout) out.push(r.stdout.toString().trimEnd()); } catch {}
  }
  const root = findRoot(inp.workspace?.project_dir || inp.cwd || process.cwd());
  if (root) {
    // Claude Code reports the session cost here, so record what was added since the last look.
    const s = inp.session_id, c = inp.cost?.total_cost_usd;
    if (s && typeof c === 'number') {
      const f = P(cacheDir(root), `cost-${s}.json`), st = rj(f);
      if (!st) wj(f, { last: c, at: now() });
      else {
        const delta = c < st.last - 1e-9 ? c : c - st.last;
        if (delta >= 0.05 || (delta > 0.0005 && now() - st.at > MIN)) {
          log(root, { e: 'cost', s, usd: +delta.toFixed(4), src: 'sl' });
          wj(f, { last: c, at: now() });
        }
      }
    }
    const m = compute(root), dim = (x) => `\x1b[2m${x}\x1b[0m`, grn = (x) => `\x1b[32m${x}\x1b[0m`;
    const a = m.stepOf(s) || m.active[0];
    const parts = [`${grn(bar(m.pct, 10))} ${Math.round(m.pct * 100)}%`];
    parts.push(m.active.length > 1 ? `${m.active.length} steps active (${m.active.map((x) => x.id).join(', ')})` : a ? `${a.id} ${pad(a.name, 24).trimEnd()} ${fd(a.ai + a.me)}/~${fd(a.ai + a.me + a.remAi + a.remMe)}` : m.next ? `next ${m.next.id} ${pad(m.next.name, 24).trimEnd()}` : 'plan complete');
    parts.push(`left ~${fd(m.left)}`);
    parts.push(`AI ${usd(m.spent.usd)}${m.rem.usd != null ? `+~${usd(m.rem.usd)}` : ''}`);
    if (m.finish && m.rem.ai + m.rem.me > 0) parts.push(`done ~${new Date(m.finish).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`);
    out.push(`▣ ${m.plan.project || path.basename(root)} ${parts.join(dim(' · '))}`);
    const ag = m.live.filter((l) => l.kind === 'agent' || l.eta);
    if (ag.length) out.push(dim('↻ ' + ag.slice(0, 4).map((l) => {
      const e = l.eta, tail = !e ? '' : e.over ? ' overdue' : ` ~${fs_(e.left)} left`;
      return `${l.label}${l.kind === 'agent' && l.desc ? ` "${pad(l.desc, 22).trimEnd()}"` : ''} ${fs_(l.elapsed)}${tail}`;
    }).join(' · ') + (ag.length > 4 ? ` · +${ag.length - 4}` : '')));
  }
  process.stdout.write(out.join('\n'));
}

// ---------- hooks ----------
function selfInstall() {
  try {
    if (SELF === STABLE) return;
    const src = fs.readFileSync(SELF);
    let same = false; try { same = fs.readFileSync(STABLE).equals(src); } catch {}
    if (!same) { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(STABLE, src); }
  } catch {}
}
// Fallback cost: read new transcript lines and price the tokens. Used when no status line cost exists.
function ingest(root, inp) {
  const s = inp.session_id, tp = inp.transcript_path;
  if (!s || !tp) return;
  const C = cacheDir(root), lock = P(C, `tok-${s}.lock`);
  if (fs.existsSync(P(C, `cost-${s}.json`))) return;
  try { fs.mkdirSync(lock); } catch { try { if (now() - fs.statSync(lock).mtimeMs < 30000) return; } catch { return; } }
  try {
    const files = new Set([tp]);
    if (inp.agent_transcript_path) files.add(inp.agent_transcript_path);
    try { const sub = P(tp.replace(/\.jsonl$/, ''), 'subagents'); for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) files.add(P(sub, f)); } catch {}
    const sf = P(C, `tok-${s}.json`), st = rj(sf, { off: {}, seen: [] }) || { off: {}, seen: [] };
    const seen = new Set(st.seen), groups = {}, prices = config().prices;
    for (const f of files) {
      let buf; try { buf = fs.readFileSync(f); } catch { continue; }
      const from = st.off[f] > buf.length ? 0 : st.off[f] || 0, endAt = buf.lastIndexOf(10) + 1;
      if (endAt <= from) continue;
      for (const line of buf.subarray(from, endAt).toString('utf8').split('\n')) {
        if (!line.includes('"usage"')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        const u = o.message?.usage, id = o.message?.id;
        if (o.type !== 'assistant' || !u || (id && seen.has(id))) continue;
        if (id) seen.add(id);
        const model = o.message.model || 'unknown', ts = Date.parse(o.timestamp) || now();
        const g = (groups[`${model}|${Math.floor(ts / (10 * MIN))}`] ??= { model, t: 0, in: 0, out: 0, cw: 0, cr: 0 });
        g.t = Math.max(g.t, ts); g.in += u.input_tokens || 0; g.out += u.output_tokens || 0;
        g.cw += u.cache_creation_input_tokens || 0; g.cr += u.cache_read_input_tokens || 0;
      }
      st.off[f] = endAt;
    }
    for (const g of Object.values(groups)) {
      const p = prices.find((x) => g.model.includes(x[0]));
      const cost = p ? (g.in * p[1] + g.out * p[2] + g.cw * p[3] + g.cr * p[4]) / 1e6 : 0;
      log(root, { e: 'tok', s, ...g, usd: +cost.toFixed(4) });
    }
    st.seen = [...seen].slice(-500);
    wj(sf, st);
  } finally { try { fs.rmdirSync(lock); } catch {} }
}
function context(root) {
  const m = compute(root), cmd = `node "${STABLE_CMD}"`;
  const a = m.active.map((s) => `${s.id} ${s.name}`).join(', ');
  return [
    `[buildtrack] This project tracks its build in .buildtrack/plan.json: ${Math.round(m.pct * 100)}% done, ${m.nDone}/${m.steps.length} steps.`,
    a ? `Active: ${a}.` : '', m.next ? `Next: ${m.next.id} ${m.next.name}.` : '',
    `When you begin a plan step run \`${cmd} start <id>\`. When its acceptance criteria pass run \`${cmd} done <id>\`.`,
    'Never mark a step done for partial work. Work that belongs to no step needs no command.',
    'When you hand a step to a subagent, start the subagent description with the step id (for example "2.3 week grid"), also for reviews and fix rounds, so its time and cost land on that step.',
  ].filter(Boolean).join(' ') + '\n';
}
function hook() {
  let inp = {}; try { inp = JSON.parse(stdin() || '{}'); } catch {}
  const ev = inp.hook_event_name, s = inp.session_id;
  if (ev === 'SessionStart') { selfInstall(); try { syncOptions(); } catch {} }
  const root = findRoot(process.env.CLAUDE_PROJECT_DIR || inp.cwd || process.cwd());
  if (!root) return;
  const C = cacheDir(root);
  switch (ev) {
    case 'SessionStart': log(root, { e: 'session_start', s, src: inp.source }); process.stdout.write(context(root)); break;
    case 'UserPromptSubmit': log(root, { e: 'prompt', s }); wj(P(C, `turn-${s}.json`), { t: now() }); break;
    case 'Stop': {
      log(root, { e: 'stop', s });
      const f = P(C, `turn-${s}.json`), tu = rj(f);
      if (tu) { pushHist('turns', null, (now() - tu.t) / 1000); try { fs.unlinkSync(f); } catch {} }
      ingest(root, inp);
      break;
    }
    case 'SessionEnd': log(root, { e: 'session_end', s }); ingest(root, inp); break;
    case 'PreToolUse':
      if (/^(Agent|Task)$/.test(inp.tool_name || '')) {
        const f = P(C, `pending-${s}.json`), q = rj(f, []) || [];
        q.push({ type: inp.tool_input?.subagent_type, desc: inp.tool_input?.description });
        wj(f, q.slice(-20));
      }
      break;
    case 'SubagentStart': {
      const f = P(C, `pending-${s}.json`), q = rj(f, []) || [];
      let i = q.findIndex((x) => x.type === inp.agent_type); if (i < 0) i = q.length ? 0 : -1;
      const desc = i >= 0 ? q.splice(i, 1)[0].desc : '';
      if (i >= 0) wj(f, q);
      log(root, { e: 'agent_start', s, id: inp.agent_id, type: inp.agent_type, desc });
      wj(P(C, `agent-${inp.agent_id}.json`), { t: now(), type: inp.agent_type });
      break;
    }
    case 'SubagentStop': {
      const f = P(C, `agent-${inp.agent_id}.json`), a = rj(f);
      const dur = a ? (now() - a.t) / 1000 : null;
      if (a) { pushHist('agents', a.type || 'agent', dur); try { fs.unlinkSync(f); } catch {} }
      log(root, { e: 'agent_stop', s, id: inp.agent_id, dur: dur && Math.round(dur) });
      ingest(root, inp);
      break;
    }
    case 'PostToolUse': {
      // Ties this session to the step it just started, so parallel sessions are kept apart.
      const m = /buildtrack\.mjs["']?\s+start\s+["']?([\w.\-]+)/.exec(inp.tool_input?.command || '');
      if (inp.tool_name === 'Bash' && m) log(root, { e: 'bind', s, step: m[1] });
      break;
    }
  }
}

// ---------- commands ----------
function validate(root) {
  const plan = rj(P(dir(root), 'plan.json'));
  if (!plan || !Array.isArray(plan.phases)) throw new Error('.buildtrack/plan.json is missing or has no "phases" array');
  const ids = new Set(), errs = [];
  let ai = 0, me = 0, n = 0;
  for (const ph of plan.phases) for (const st of ph.steps || []) {
    const id = String(st.id); n++;
    if (ids.has(id)) errs.push(`duplicate step id ${id}`); ids.add(id);
    if (!/^[\w.\-]+$/.test(id)) errs.push(`step id "${id}" may only contain letters, digits, dot, dash, underscore`);
    if (!(+st.est?.ai >= 0) || !(+st.est?.me >= 0)) errs.push(`step ${id} needs est.ai and est.me in minutes`);
    ai += +st.est?.ai || 0; me += +st.est?.me || 0;
  }
  if (errs.length) throw new Error(errs.join('\n'));
  const gi = P(dir(root), '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, 'cache/\nevents.jsonl\n');
  const reg = new Set(rj(P(HOME, 'projects.json'), []) || []);
  if (!reg.has(root)) { reg.add(root); wj(P(HOME, 'projects.json'), [...reg]); }
  const lastScope = events(root).filter((e) => e.e === 'plan').pop();
  if (!lastScope || lastScope.ai !== ai || lastScope.me !== me || lastScope.steps !== n) log(root, { e: 'plan', ai, me, steps: n });
  return `Plan OK: ${plan.phases.length} phases, ${n} steps, estimated ${fd(ai)} Claude + ${fd(me)} you.`;
}
const settingsFile = () => P(process.env.CLAUDE_CONFIG_DIR || P(os.homedir(), '.claude'), 'settings.json');
const cfgFile = () => P(HOME, 'config.json');
function installStatusline() {
  const sf = settingsFile(), st = rj(sf, {}) || {}, msg = [];
  const mine = `node "${STABLE_CMD}" statusline`, prev = st.statusLine?.command;
  if (prev === mine) return ['Status line already installed.'];
  if (prev && !prev.includes('buildtrack')) {
    const c = rj(cfgFile(), {}) || {}; c.chainStatusline = prev; wj(cfgFile(), c);
    msg.push('Your existing status line is kept and shown above the buildtrack line.');
  }
  if (fs.existsSync(sf)) fs.copyFileSync(sf, sf + '.buildtrack-bak');
  st.statusLine = { type: 'command', command: mine, refreshInterval: 5 };
  wj(sf, st);
  msg.push(`Status line installed in ${sf} (backup: settings.json.buildtrack-bak).`);
  return msg;
}
function removeStatusline() {
  const sf = settingsFile(), st = rj(sf, {}) || {}, c = rj(cfgFile(), {}) || {};
  if (!st.statusLine?.command?.includes('buildtrack')) return ['No buildtrack status line is installed.'];
  if (c.chainStatusline) st.statusLine = { type: 'command', command: c.chainStatusline }; else delete st.statusLine;
  delete c.chainStatusline; wj(cfgFile(), c); wj(sf, st);
  return ['Status line removed' + (st.statusLine ? ', your previous one is back.' : '.')];
}
// Settings entered in Claude Code's plugin configuration reach hooks as environment variables.
// Copy them to the config file, because the status line and the commands do not receive them.
function syncOptions() {
  const e = process.env, c = rj(cfgFile(), {}) || {}, g = (k) => { const v = e[`CLAUDE_PLUGIN_OPTION_${k}`]; return v == null || v === '' ? undefined : v; };
  const next = { ...c };
  if (g('HOURLY_RATE') !== undefined && !Number.isNaN(+g('HOURLY_RATE'))) next.hourlyRate = +g('HOURLY_RATE');
  if (g('CURRENCY') !== undefined) next.currency = g('CURRENCY').toUpperCase();
  if (g('USD_RATE') !== undefined) next.usdToCurrency = +g('USD_RATE') > 0 ? +g('USD_RATE') : null;
  if (g('IDLE_CAP_MIN') !== undefined && +g('IDLE_CAP_MIN') > 0) next.humanIdleCapMin = +g('IDLE_CAP_MIN');
  if (JSON.stringify(next) !== JSON.stringify(c)) wj(cfgFile(), next);
  if (/^(true|1)$/i.test(g('STATUS_LINE') || '')) installStatusline();
}
function setup(args) {
  selfInstall();
  const f = cfgFile(), c = rj(f, {}) || {};
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
  if (opt('rate') != null) c.hourlyRate = +opt('rate');
  if (opt('currency')) c.currency = opt('currency').toUpperCase();
  if (opt('fx') != null) c.usdToCurrency = +opt('fx') || null;
  if (opt('idle-cap') != null) c.humanIdleCapMin = +opt('idle-cap');
  wj(f, c);
  const msg = [];
  if (args.includes('--statusline')) msg.push(...installStatusline());
  if (args.includes('--remove-statusline')) msg.push(...removeStatusline());
  const k = config();
  msg.push(`Config: ${k.hourlyRate > 0 ? `${sym(k.currency)}${k.hourlyRate}/h` : 'no hourly rate set'}, idle cap ${k.humanIdleCapMin}m${k.usdToCurrency ? `, $1 = ${sym(k.currency)}${k.usdToCurrency}` : ''}.`);
  return msg.join('\n');
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const root = () => { const r = findRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd()); if (!r) throw new Error('No .buildtrack/plan.json found here. Run /buildtrack:plan first.'); return r; };
  const sid = process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || undefined;
  switch (cmd) {
    case 'hook': try { hook(); } catch {} return; // a tracking failure must never disturb a session
    case 'statusline': try { statusline(); } catch {} return;
    case 'report': console.log(args.includes('--all') ? reportAll() : args.includes('--json') ? JSON.stringify(compute(root()), null, 2) : report(root())); return;
    case 'start': case 'done': {
      const r = root(), id = String(args[0] || ''), plan = rj(P(dir(r), 'plan.json'));
      const st = (plan.phases || []).flatMap((p) => p.steps || []).find((x) => String(x.id) === id);
      if (!st) throw new Error(`No step "${id}" in the plan.`);
      log(r, { e: cmd === 'start' ? 'step_start' : 'step_done', step: id, s: sid });
      const m = compute(r);
      console.log(`buildtrack: ${cmd === 'start' ? 'started' : 'done'} ${id} ${st.name} · ${Math.round(m.pct * 100)}% · ~${fd(m.left)} left${m.next ? ` · next ${m.next.id} ${m.next.name}` : ''}`);
      return;
    }
    case 'validate': console.log(validate(findRoot(process.cwd()) || process.cwd())); return;
    case 'setup': console.log(setup(args)); return;
    default:
      console.log('buildtrack <report [--all|--json] | start <id> | done <id> | validate | setup [--rate N] [--currency EUR] [--fx N] [--idle-cap MIN] [--statusline | --remove-statusline]>');
  }
}
try { main(); } catch (e) { console.error(`buildtrack: ${e.message}`); process.exit(1); }
