// Kleiner Server für Freunde (Codes, Anfragen, freiwillig geteilter Stand) und für Erinnerungen per Push. Die App selbst liegt auf GitHub Pages.
import { DurableObject } from 'cloudflare:workers';
import { newServerKeys, push, validSub } from './push.js';

const APP = 'https://4jdhs57rrk-source.github.io/unreal-fitness/', HOME = new URL(APP).origin;
const MAX_FRIENDS = 50, MAX_OPEN = 20, MAX_BODY = 20000, HOUR = 3600e3, DAY = 24 * HOUR;
const WRONG_PER_HOUR = 10, NEW_PER_DAY = 10; // gegen Durchprobieren und Massenanmeldungen
const MAX_DEVICES = 5, QUIET = 30 * DAY, LATE = 2 * HOUR; // nach 30 Tagen ohne Öffnen und bei großer Verspätung nicht mehr erinnern
const no = msg => { throw new Error(msg); };
const cors = o => ({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Max-Age': '86400', Vary: 'Origin' });

/* Uhrzeit vor Ort in Weltzeit umrechnen, auch über die Zeitumstellung hinweg */
const local = (tz, t) => { const p = {}; for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(t)) p[x.type] = +x.value; return p; };
const wall = (tz, t) => { const p = local(tz, t); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); };
export function nextAt(tz, time, from) {
  const p = local(tz, from), [h, m] = time.split(':').map(Number);
  for (let i = 0; ; i++) {
    const want = Date.UTC(p.year, p.month - 1, p.day + i, h, m);
    let t = want - (wall(tz, want) - want);
    t = want - (wall(tz, t) - t);
    if (t > from) return t;
  }
}
/* Was um diese Zeit zu sagen ist, oder nichts, wenn schon alles eingetragen ist */
export function remind(kind, p, now) {
  const l = local(p.tz, now), d = `${l.year}-${String(l.month).padStart(2, '0')}-${String(l.day).padStart(2, '0')}`, t = p.today.d === d ? p.today : null;
  if (kind === 'food') return t?.food ? null : { kind, title: 'Essen eintragen', body: 'Du hast heute noch kein Essen eingetragen.' };
  if (kind === 'supp') return t?.supp ? null : { kind, title: 'Vitamine für heute', body: 'Sieh nach, was dir heute noch fehlt.' };
  const train = t ? t.train : p.plan[new Date(d + 'T00:00:00Z').getUTCDay()] === '1';
  return !train || t?.trained ? null : { kind, title: 'Heute ist Trainingstag', body: 'Du hast noch kein Training eingetragen.' };
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/api') return Response.redirect(APP, 302);
    const from = req.headers.get('Origin'), ok = from === HOME || !!env.TEST_ORIGIN && from === env.TEST_ORIGIN;
    if (!ok) return new Response('Nicht erlaubt', { status: 403 });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(from) });
    if (req.method !== 'POST') return new Response('Nicht erlaubt', { status: 405, headers: cors(from) });
    const text = await req.text();
    let msg = null;
    try { if (text.length <= MAX_BODY) msg = JSON.parse(text); } catch { /* unten */ }
    if (!msg || typeof msg !== 'object') return Response.json({ error: 'Ungültige Anfrage.' }, { status: 400, headers: cors(from) });
    const res = await env.FRIENDS.get(env.FRIENDS.idFromName('alle')).handle(msg, req.headers.get('CF-Connecting-IP') || '');
    return Response.json(res, { headers: cors(from) });
  },
};

/** Ein einziges Objekt für alle, damit beide Seiten immer denselben Stand haben. */
export class Friends extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = (q, ...v) => ctx.storage.sql.exec(q, ...v).toArray();
    this.sql('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, data TEXT, seen INTEGER)');
    // aus Sicht von a: 'sent' angefragt, 'ok' befreundet, 'no' abgelehnt (das erfährt a nicht)
    this.sql('CREATE TABLE IF NOT EXISTS links (a TEXT, b TEXT, state TEXT, PRIMARY KEY (a, b))');
    this.sql('CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, user TEXT, p256dh TEXT, auth TEXT)');
    this.sql('CREATE TABLE IF NOT EXISTS prefs (user TEXT PRIMARY KEY, data TEXT, seen INTEGER)');
    this.sql('CREATE TABLE IF NOT EXISTS due (user TEXT, kind TEXT, next INTEGER, PRIMARY KEY (user, kind))');
    ctx.blockConcurrencyWhile(async () => {
      this.keys = await ctx.storage.get('keys');
      if (!this.keys) await ctx.storage.put('keys', this.keys = await newServerKeys());
    });
    this.tries = new Map(); // nur im Arbeitsspeicher, wird nie gespeichert
  }

  /** zählt Ereignisse je Schlüssel in einem Zeitfenster */
  over(key, max, span, add = true) {
    const t = Date.now(), L = (this.tries.get(key) || []).filter(x => t - x < span);
    if (L.length >= max) return true;
    if (add) { L.push(t); if (this.tries.size > 5000) this.tries.clear(); this.tries.set(key, L); }
    return false;
  }

  async handle(msg, ip) {
    try {
      const { token, op } = msg;
      if (typeof token !== 'string' || !/^[a-z0-9]{32,64}$/.test(token)) no('Ungültige Anmeldung.');
      const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)); // gespeichert wird nur der Fingerabdruck
      const me = Array.from(new Uint8Array(h), b => b.toString(16).padStart(2, '0')).join('');
      if (op === 'pushkey') return { key: this.keys.pub };
      if (op === 'push') return await this.setPush(me, msg, ip);
      if (op === 'pushoff') { this.dropPush(me); return { ok: true }; }
      const out = []; // Nachrichten an andere: [Empfänger, Schalter, Nachricht]
      if (op === 'delete') {
        this.sql('DELETE FROM links WHERE a = ? OR b = ?', me, me);
        this.sql('DELETE FROM users WHERE id = ?', me);
        return { gone: true };
      }
      const known = this.sql('SELECT 1 FROM users WHERE id = ?', me).length;
      if (!known) { if (op !== 'join') return { gone: true }; this.join(me, ip); }
      if ('name' in msg) {
        const name = String(msg.name).replace(/\s+/g, ' ').trim().slice(0, 30);
        if (!name) no('Trag zuerst deinen Namen ein.');
        const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? JSON.stringify(msg.data) : null;
        this.overtaken(me, name, msg.data, out);
        this.sql('UPDATE users SET name = ?, data = ?, seen = ? WHERE id = ?', name, data, Date.now(), me);
      }
      const info = this.act(me, op, msg, out);
      if (out.length) this.ctx.waitUntil(Promise.all(out.map(([to, sw, m]) => this.prefs(to)?.[sw] && this.notify(to, m, 3 * DAY / 1000))));
      return { info, ...this.state(me) };
    } catch (e) { return { error: e.message }; }
  }

  join(me, ip) {
    if (this.over('neu ' + ip, NEW_PER_DAY, DAY)) no('Heute wurden hier schon zu viele Codes geholt. Versuch es morgen wieder.');
    const free = () => { const used = new Set(this.sql('SELECT code FROM users').map(u => u.code)), L = []; for (let i = 1000; i < 10000; i++) if (!used.has('' + i)) L.push('' + i); return L; };
    let L = free();
    if (L.length < 1000) { // lange nicht genutzte Codes ohne Freunde wieder freigeben
      this.sql("DELETE FROM users WHERE seen < ? AND id NOT IN (SELECT a FROM links WHERE state = 'ok')", Date.now() - 90 * DAY);
      this.sql('DELETE FROM links WHERE a NOT IN (SELECT id FROM users) OR b NOT IN (SELECT id FROM users)');
      L = free();
    }
    if (!L.length) no('Gerade sind alle Codes vergeben.');
    this.sql('INSERT INTO users (id, code, name, data, seen) VALUES (?, ?, ?, NULL, ?)', me, L[crypto.getRandomValues(new Uint32Array(1))[0] % L.length], 'Neu', Date.now());
  }

  state(me) {
    const list = (on, where) => this.sql(`SELECT u.code, u.name, u.data FROM links l JOIN users u ON u.id = ${on} WHERE ${where} ORDER BY u.name COLLATE NOCASE`, me);
    return {
      code: this.sql('SELECT code FROM users WHERE id = ?', me)[0].code,
      friends: list('l.b', "l.a = ? AND l.state = 'ok'").map(f => ({ code: f.code, name: f.name, data: f.data && JSON.parse(f.data) })),
      asks: list('l.a', "l.b = ? AND l.state = 'sent'").map(f => ({ code: f.code, name: f.name })),
      sent: list('l.b', "l.a = ? AND l.state <> 'ok'").map(f => f.code), // ohne Namen, solange nicht angenommen
    };
  }

  /** Freunde, an denen ich gerade im Rang vorbeigezogen bin; je Paar höchstens einmal am Tag */
  overtaken(me, name, data, out) {
    const before = JSON.parse(this.sql('SELECT data FROM users WHERE id = ?', me)[0].data || 'null')?.total, now = data?.total;
    if (typeof before !== 'number' || typeof now !== 'number' || now <= before) return;
    for (const f of this.sql("SELECT u.id, u.data FROM links l JOIN users u ON u.id = l.b WHERE l.a = ? AND l.state = 'ok'", me)) {
      const t = JSON.parse(f.data || 'null')?.total;
      if (typeof t === 'number' && t > 0 && before <= t && now > t && !this.over(`vorbei ${me} ${f.id}`, 1, DAY)) out.push([f.id, 'beat', { kind: 'beat', title: `${name} hat dich überholt`, body: 'Hol dir deinen Platz zurück.' }]);
    }
  }

  /* ---------- Benachrichtigungen ---------- */
  prefs(user) { const p = this.sql('SELECT data FROM prefs WHERE user = ?', user)[0]; return p && JSON.parse(p.data); }

  async setPush(me, msg, ip) {
    const s = msg.sub || {}, q = msg.prefs || {}, d = msg.today || {}, time = x => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : null;
    if (!validSub(s, this.env.TEST_PUSH)) no('Dieses Gerät unterstützt keine Benachrichtigungen.');
    let tz = 'Europe/Berlin';
    try { new Intl.DateTimeFormat('en', { timeZone: q.tz }); if (typeof q.tz === 'string' && q.tz.length < 60) tz = q.tz; } catch { /* dann deutsche Zeit */ }
    const old = this.prefs(me), fresh = !this.sql('SELECT 1 FROM subs WHERE endpoint = ? AND user = ?', s.endpoint, me).length;
    if (!old && this.over('push ' + ip, NEW_PER_DAY, DAY)) no('Das ging heute schon zu oft. Versuch es morgen wieder.');
    const p = { tz, food: time(q.food), train: time(q.train), supp: time(q.supp), ask: !!q.ask, beat: !!q.beat, plan: /^[01]{7}$/.test(msg.plan) ? msg.plan : '0000000', today: { d: /^\d{4}-\d\d-\d\d$/.test(d.d) ? d.d : '', food: !!d.food, train: !!d.train, trained: !!d.trained, supp: !!d.supp } };
    this.sql('INSERT INTO prefs (user, data, seen) VALUES (?, ?, ?) ON CONFLICT (user) DO UPDATE SET data = excluded.data, seen = excluded.seen', me, JSON.stringify(p), Date.now());
    this.sql('INSERT INTO subs (endpoint, user, p256dh, auth) VALUES (?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user = excluded.user, p256dh = excluded.p256dh, auth = excluded.auth', s.endpoint, me, s.p256dh, s.auth);
    this.sql('DELETE FROM subs WHERE user = ? AND rowid NOT IN (SELECT rowid FROM subs WHERE user = ? ORDER BY rowid DESC LIMIT ?)', me, me, MAX_DEVICES);
    for (const kind of ['food', 'train', 'supp']) {
      if (!p[kind]) this.sql('DELETE FROM due WHERE user = ? AND kind = ?', me, kind);
      else if (p[kind] !== old?.[kind] || tz !== old.tz || !this.sql('SELECT 1 FROM due WHERE user = ? AND kind = ?', me, kind).length)
        this.sql('INSERT INTO due (user, kind, next) VALUES (?, ?, ?) ON CONFLICT (user, kind) DO UPDATE SET next = excluded.next', me, kind, nextAt(tz, p[kind], Date.now()));
    }
    await this.wake();
    if (fresh && msg.hello) this.ctx.waitUntil(this.notify(me, { kind: 'hello', title: 'Benachrichtigungen sind an', body: 'So sehen deine Erinnerungen aus.' }, 600));
    return { ok: true };
  }
  dropPush(me) { for (const t of ['subs', 'prefs', 'due']) this.sql(`DELETE FROM ${t} WHERE user = ?`, me); }

  async wake() {
    const n = this.sql('SELECT MIN(next) AS n FROM due')[0].n;
    if (n) await this.ctx.storage.setAlarm(Math.max(n, Date.now() + 200)); else await this.ctx.storage.deleteAlarm();
  }
  /** Weckruf zur nächsten fälligen Erinnerung. Wenige auf einmal, der Rest folgt sofort danach */
  async alarm() {
    const now = Date.now(), jobs = [];
    for (const { user, kind, next } of this.sql('SELECT user, kind, next FROM due WHERE next <= ? ORDER BY next LIMIT 8', now)) {
      const p = this.prefs(user), seen = p && this.sql('SELECT seen FROM prefs WHERE user = ?', user)[0].seen;
      if (!p?.[kind]) { this.sql('DELETE FROM due WHERE user = ? AND kind = ?', user, kind); continue; }
      this.sql('UPDATE due SET next = ? WHERE user = ? AND kind = ?', nextAt(p.tz, p[kind], now), user, kind);
      const m = now - next < LATE && now - seen < QUIET && remind(kind, p, next);
      if (m) jobs.push(this.notify(user, m, 3 * 3600));
    }
    await this.wake();
    await Promise.all(jobs);
  }
  async notify(user, message, ttl) {
    const subs = this.sql('SELECT endpoint, p256dh, auth FROM subs WHERE user = ?', user);
    const res = await Promise.all(subs.map(s => push(s, message, this.keys, APP, ttl)));
    res.forEach((r, i) => { if (r === 'gone') this.sql('DELETE FROM subs WHERE endpoint = ?', subs[i].endpoint); });
    if (subs.length && !this.sql('SELECT 1 FROM subs WHERE user = ?', user).length) this.dropPush(user);
  }

  act(me, op, msg, out) {
    if (op === 'join' || op === 'sync') return '';
    if (op !== 'add' && op !== 'remove') no('Unbekannter Befehl.');
    const code = String(msg.code || '');
    if (op === 'add' && this.over('falsch ' + me, WRONG_PER_HOUR, HOUR, false)) no('Zu viele falsche Codes. Versuch es in einer Stunde wieder.');
    const other = /^\d{4}$/.test(code) && this.sql('SELECT id, name FROM users WHERE code = ?', code)[0];
    if (!other) { if (op === 'add') this.over('falsch ' + me, WRONG_PER_HOUR, HOUR); no('Diesen Code gibt es nicht.'); }
    if (other.id === me) no('Das ist dein eigener Code.');
    const link = (a, b) => this.sql('SELECT state FROM links WHERE a = ? AND b = ?', a, b)[0]?.state, mine = link(me, other.id), theirs = link(other.id, me);
    const set = (a, b, s) => this.sql('INSERT INTO links (a, b, state) VALUES (?, ?, ?) ON CONFLICT (a, b) DO UPDATE SET state = excluded.state', a, b, s);
    const name = () => this.sql('SELECT name FROM users WHERE id = ?', me)[0].name;
    if (op === 'remove') {
      if (mine === 'ok') this.sql('DELETE FROM links WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)', me, other.id, other.id, me);
      else if (theirs === 'sent') set(other.id, me, 'no');
      else if (mine === 'sent') this.sql('DELETE FROM links WHERE a = ? AND b = ?', me, other.id); // eine Ablehnung bleibt bestehen
      return '';
    }
    if (mine === 'ok') no(`${other.name} ist schon dein Freund.`);
    const count = (id, s) => this.sql(`SELECT COUNT(*) AS n FROM links WHERE a = ? AND state ${s}`, id)[0].n;
    if (count(me, "= 'ok'") >= MAX_FRIENDS) no('Mehr als 50 Freunde gehen nicht.');
    if (theirs) { // die andere Seite hatte schon gefragt
      if (count(other.id, "= 'ok'") >= MAX_FRIENDS) no(`${other.name} hat schon 50 Freunde.`);
      set(me, other.id, 'ok'); set(other.id, me, 'ok');
      out.push([other.id, 'ask', { kind: 'friend', title: 'Ihr seid jetzt Freunde', body: `${name()} hat deine Anfrage angenommen.` }]);
      return `${other.name} und du seid jetzt Freunde`;
    }
    if (!mine) { if (count(me, "<> 'ok'") >= MAX_OPEN) no('Du hast schon zu viele offene Anfragen.'); set(me, other.id, 'sent'); out.push([other.id, 'ask', { kind: 'ask', title: 'Neue Freundschaftsanfrage', body: `${name()} möchte dein Freund sein.` }]); }
    return 'Anfrage verschickt';
  }
}
