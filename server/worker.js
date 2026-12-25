// Kleiner Server für Freunde (Codes, Anfragen, freiwillig geteilter Stand), für das gemeinsame Fitnessstudio (live) und für Erinnerungen per Push. Die App selbst liegt auf GitHub Pages.
import { DurableObject } from 'cloudflare:workers';
import { newServerKeys, push, validSub } from './push.js';

const APP = 'https://4jdhs57rrk-source.github.io/unreal-fitness/', HOME = new URL(APP).origin;
const MAX_FRIENDS = 50, MAX_OPEN = 20, MAX_BODY = 20000, HOUR = 3600e3, DAY = 24 * HOUR;
const WRONG_PER_HOUR = 10, NEW_PER_DAY = 10; // gegen Durchprobieren und Massenanmeldungen
const MAX_DEVICES = 5, QUIET = 30 * DAY, LATE = 2 * HOUR; // nach 30 Tagen ohne Öffnen und bei großer Verspätung nicht mehr erinnern
const GYM_MAX = 400, GYM_LATE = 75e3, GYM_ACTS = ['', 'lift', 'sqt', 'run', 'dance', 'eat', 'wave', 'done']; // wer sich 75 Sekunden nicht meldet, ist nicht mehr im Studio
const MAX_TEAM = 5; // Team-Boss
const month = (t, n = 0) => { const d = new Date(t); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 7); }, next = m => month(Date.parse(m + '-01T00:00:00Z'), 1);
const no = msg => { throw new Error(msg); };
const hex = h => Array.from(new Uint8Array(h), b => b.toString(16).padStart(2, '0')).join('');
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
  if (kind === 'water') return t?.water ? null : { kind, title: 'Wasser trinken', body: 'Dein Wasserziel für heute ist noch offen.' };
  if (kind === 'krea') return t?.krea ? null : { kind, title: 'Kreatin nehmen', body: 'Du hast heute noch kein Kreatin eingetragen.' };
  const train = t ? t.train : p.plan[new Date(d + 'T00:00:00Z').getUTCDay()] === '1';
  return !train || t?.trained ? null : { kind, title: 'Heute ist Trainingstag', body: 'Du hast noch kein Training eingetragen.' };
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === '/widget') { // nur lesen, für die Widgets auf dem Home-Bildschirm
      if (req.method !== 'GET') return new Response('Nicht erlaubt', { status: 405 });
      const q = new URL(req.url).searchParams;
      return Response.json(await env.FRIENDS.get(env.FRIENDS.idFromName('alle')).widget(q.get('n') || '', q.get('k') || '', req.headers.get('CF-Connecting-IP') || ''), { headers: { 'Cache-Control': 'no-store' } });
    }
    if (new URL(req.url).pathname !== '/api') return Response.redirect(APP, 302);
    const from = req.headers.get('Origin'), ok = from === HOME || !!env.TEST_ORIGIN && from === env.TEST_ORIGIN;
    if (!ok) return new Response('Nicht erlaubt', { status: 403 });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(from) });
    if (req.headers.get('Upgrade') === 'websocket') return env.FRIENDS.get(env.FRIENDS.idFromName('alle')).fetch(req);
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
    // Team-Boss: ein Team je Monat. state 'in' dabei, 'ask' eingeladen; hp = Anteil am Leben, since = ab diesem Tag zählt der Schaden
    this.sql('CREATE TABLE IF NOT EXISTS raids (id INTEGER PRIMARY KEY AUTOINCREMENT, m TEXT, won INTEGER)');
    this.sql('CREATE TABLE IF NOT EXISTS raiders (raid INTEGER, user TEXT, state TEXT, asker TEXT, hp INTEGER, dmg INTEGER, since TEXT, PRIMARY KEY (raid, user))');
    this.sql('CREATE TABLE IF NOT EXISTS widgets (num TEXT PRIMARY KEY, user TEXT UNIQUE, data TEXT, seen INTEGER)');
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
      const me = hex(h);
      if (op === 'pushkey') return { key: this.keys.pub };
      if (op === 'push') return await this.setPush(me, msg, ip);
      if (op === 'pushoff') { this.dropPush(me); return { ok: true }; }
      if (op === 'widget') return this.setWidget(me, msg, ip);
      const out = []; // Nachrichten an andere: [Empfänger, Schalter, Nachricht]
      if (op === 'delete') {
        const seen = this.pals(me);
        this.sql('DELETE FROM links WHERE a = ? OR b = ?', me, me);
        this.sql('DELETE FROM users WHERE id = ?', me);
        this.sql('DELETE FROM widgets WHERE user = ?', me);
        for (const x of this.sql('SELECT raid FROM raiders WHERE user = ?', me)) this.quit(x.raid, me);
        this.sql("DELETE FROM raiders WHERE asker = ? AND state = 'ask'", me);
        for (const w of this.gym()) if (w.a.id === me) this.leave(w.ws);
        this.tell(seen);
        return { gone: true };
      }
      const known = this.sql('SELECT 1 FROM users WHERE id = ?', me).length;
      if (!known) { if (op !== 'join') return { gone: true }; this.join(me, ip); }
      if ('name' in msg) {
        const name = String(msg.name).replace(/\s+/g, ' ').trim().slice(0, 30);
        if (!name) no('Trag zuerst deinen Namen ein.');
        const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? JSON.stringify(msg.data) : null;
        this.overtaken(me, name, msg.data, out);
        const old = this.sql('SELECT name, data FROM users WHERE id = ?', me)[0];
        this.sql('UPDATE users SET name = ?, data = ?, seen = ? WHERE id = ?', name, data, Date.now(), me);
        if (old.name !== name || old.data !== data) this.cast(me, { t: 'new' });
      }
      this.hits(me, msg.raid, out);
      const info = op === 'raid' ? this.raid(me, msg, out) : this.act(me, op, msg, out);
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
    const live = this.gym().filter(w => !w.a.h).map(w => w.a.c);
    return {
      code: this.sql('SELECT code FROM users WHERE id = ?', me)[0].code,
      friends: list('l.b', "l.a = ? AND l.state = 'ok'").map(f => ({ code: f.code, name: f.name, data: f.data && JSON.parse(f.data), live: live.includes(f.code) })),
      asks: list('l.a', "l.b = ? AND l.state = 'sent'").map(f => ({ code: f.code, name: f.name })),
      sent: list('l.b', "l.a = ? AND l.state <> 'ok'").map(f => f.code), // ohne Namen, solange nicht angenommen
      raids: this.raidState(me),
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

  /* ---------- Team-Boss: Freunde besiegen zusammen den Boss des Monats ----------
     Gemeinsames Leben = Summe der Anteile aller, die dabei sind. Gespeichert wird je Person nur der Schaden. */
  raiders(id, state = 'in') { return this.sql('SELECT r.*, u.name, u.code FROM raiders r JOIN users u ON u.id = r.user WHERE r.raid = ? AND r.state = ? ORDER BY r.rowid', id, state); }
  /** mein Team in diesem Monat */
  team(me, m) { return this.sql("SELECT s.id, s.won FROM raiders r JOIN raids s ON s.id = r.raid WHERE r.user = ? AND r.state = 'in' AND s.m = ?", me, m)[0]; }
  quit(id, me) {
    this.sql('DELETE FROM raiders WHERE raid = ? AND user = ?', id, me);
    if (!this.raiders(id).length) { this.sql('DELETE FROM raiders WHERE raid = ?', id); this.sql('DELETE FROM raids WHERE id = ?', id); }
    else this.sql("DELETE FROM raiders WHERE raid = ? AND asker = ? AND state = 'ask'", id, me);
  }
  unask(a, b) { this.sql("DELETE FROM raiders WHERE state = 'ask' AND ((user = ? AND asker = ?) OR (user = ? AND asker = ?))", a, b, b, a); }
  raidState(me) {
    const now = Date.now(), pals = new Set(this.pals(me));
    return this.sql('SELECT s.id, s.m, s.won, r.state, r.asker, r.since FROM raiders r JOIN raids s ON s.id = r.raid WHERE r.user = ? AND s.m >= ? ORDER BY s.id', me, month(now, -1)).flatMap(x => {
      const P = this.raiders(x.id), by = P.find(p => p.user === x.asker);
      if (x.state === 'ask') return x.won || !by || x.m < new Date(now - DAY / 2).toISOString().slice(0, 7) ? [] : [{ id: x.id, m: x.m, ask: by.name, n: P.length }];
      return [{ id: x.id, m: x.m, won: !!x.won, since: x.since, team: P.map(p => ({ me: p.user === me, name: p.name, code: p.user === me || pals.has(p.user) ? p.code : '', hp: p.hp, dmg: p.dmg })),
        open: this.raiders(x.id, 'ask').filter(p => p.asker === me).map(p => ({ code: p.code, name: p.name })), full: P.length + this.raiders(x.id, 'ask').length >= MAX_TEAM }];
    });
  }
  /** Schaden melden: [{ id, d }] */
  hits(me, list, out) {
    if (!Array.isArray(list)) return;
    for (const h of list.slice(0, 2)) {
      const d = Math.round(+h?.d), x = Number.isInteger(h?.id) && d >= 0 && this.sql("SELECT s.m, s.won FROM raiders r JOIN raids s ON s.id = r.raid WHERE r.user = ? AND r.raid = ? AND r.state = 'in'", me, h.id)[0];
      if (!x || Date.now() > Date.parse(next(x.m) + '-01T00:00:00Z') + 4 * DAY) continue; // Nachzügler bis zum 4. des Folgemonats
      this.sql('UPDATE raiders SET dmg = ? WHERE raid = ? AND user = ?', Math.min(d, 5e6), h.id, me);
      this.fallen(h.id, me, out);
    }
  }
  fallen(id, me, out) {
    const P = this.raiders(id), sum = k => P.reduce((a, p) => a + p[k], 0);
    if (this.sql('SELECT won FROM raids WHERE id = ?', id)[0]?.won || P.length < 2 || sum('dmg') < sum('hp')) return;
    this.sql('UPDATE raids SET won = ? WHERE id = ?', Date.now(), id);
    this.sql("DELETE FROM raiders WHERE raid = ? AND state = 'ask'", id);
    for (const p of P) if (p.user !== me) out.push([p.user, 'ask', { kind: 'raid', title: 'Team-Boss besiegt', body: 'Ihr habt es zusammen geschafft. Hol dir deine Münzen.' }]);
  }
  raid(me, msg, out) {
    const now = Date.now(), day = String(msg.day || ''), t = Date.parse(day + 'T12:00:00Z'), m = day.slice(0, 7), hp = Math.round(+msg.hp);
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !(Math.abs(t - now) < 1.6 * DAY)) no('Das Datum auf deinem Handy stimmt nicht.');
    const mine = this.team(me, m), myName = () => this.sql('SELECT name FROM users WHERE id = ?', me)[0].name;
    const put = (id, user, state, asker) => this.sql('INSERT INTO raiders (raid, user, state, asker, hp, dmg, since) VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT (raid, user) DO UPDATE SET state = excluded.state, hp = excluded.hp, since = excluded.since', id, user, state, asker, state === 'in' ? hp : 0, state === 'in' ? day : '');
    const enter = id => {
      if (mine) { if (mine.id === id) return ''; if (mine.won || this.raiders(mine.id).length > 1) no('Du bist diesen Monat schon in einem Team.'); this.quit(mine.id, me); }
      const by = this.sql('SELECT asker FROM raiders WHERE raid = ? AND user = ?', id, me)[0].asker;
      put(id, me, 'in', by);
      for (const p of this.raiders(id)) if (p.user !== me) out.push([p.user, 'ask', { kind: 'raid', title: 'Team-Boss', body: `${myName()} kämpft jetzt mit dir.` }]);
      return 'Ihr kämpft jetzt zusammen';
    };
    if (msg.do === 'leave') { if (mine) this.quit(mine.id, me); return ''; }
    if (msg.do === 'no') { this.sql("DELETE FROM raiders WHERE raid = ? AND user = ? AND state = 'ask'", +msg.id || 0, me); return ''; }
    if (msg.do !== 'drop' && !(hp >= 100 && hp <= 1e6)) no('Ungültige Anfrage.');
    if (msg.do === 'yes') {
      if (!this.sql("SELECT 1 FROM raiders r JOIN raids s ON s.id = r.raid WHERE r.raid = ? AND r.user = ? AND r.state = 'ask' AND s.m = ? AND s.won IS NULL", +msg.id || 0, me, m).length) no('Diese Einladung gilt nicht mehr.');
      return enter(+msg.id);
    }
    const pal = this.sql("SELECT u.id, u.name FROM links l JOIN users u ON u.id = l.b WHERE l.a = ? AND l.state = 'ok' AND u.code = ?", me, String(msg.code || ''))[0];
    if (!pal) no('Das geht nur mit Freunden.');
    if (msg.do === 'drop') { if (mine) this.sql("DELETE FROM raiders WHERE raid = ? AND user = ? AND asker = ? AND state = 'ask'", mine.id, pal.id, me); return ''; }
    if (msg.do !== 'ask') no('Unbekannter Befehl.');
    if (mine?.won) no('Ihr habt den Boss schon besiegt.');
    const theirs = this.team(pal.id, m);
    if (mine && theirs?.id === mine.id) no(`${pal.name} ist schon dabei.`);
    if (theirs && !mine && !theirs.won && this.sql("SELECT 1 FROM raiders WHERE raid = ? AND user = ? AND state = 'ask'", theirs.id, me).length) return enter(theirs.id); // hatte mich schon eingeladen
    if (theirs && (theirs.won || this.raiders(theirs.id).length > 1)) no(`${pal.name} ist diesen Monat schon in einem Team.`);
    if (mine && this.sql('SELECT 1 FROM raiders WHERE raid = ? AND user = ?', mine.id, pal.id).length) no(`${pal.name} ist schon eingeladen.`);
    if (mine && this.raiders(mine.id).length + this.raiders(mine.id, 'ask').length >= MAX_TEAM) no(`Mehr als ${MAX_TEAM} gehen nicht in ein Team.`);
    if (this.over(`team ${me} ${pal.id}`, 4, DAY)) no('Du hast heute schon oft gefragt. Versuch es morgen wieder.');
    let id = mine?.id;
    if (!id) {
      for (const x of this.sql('SELECT id FROM raids WHERE m < ?', month(now, -1))) { this.sql('DELETE FROM raiders WHERE raid = ?', x.id); this.sql('DELETE FROM raids WHERE id = ?', x.id); }
      this.sql('INSERT INTO raids (m, won) VALUES (?, NULL)', m); id = this.sql('SELECT last_insert_rowid() AS i')[0].i;
      put(id, me, 'in', me);
    }
    put(id, pal.id, 'ask', me);
    out.push([pal.id, 'ask', { kind: 'raid', title: 'Team-Boss', body: `${myName()} möchte mit dir den Boss des Monats besiegen.` }]);
    return `${pal.name} ist eingeladen`;
  }

  /* ---------- Fitnessstudio: Freunde sehen sich live ----------
     Übertragen wird nur, wohin jemand geht und was er dort macht. Nichts davon wird gespeichert. */
  async fetch(req) {
    const ip = req.headers.get('CF-Connecting-IP') || '', now = Date.now();
    if (this.over('studio ' + ip, 120, HOUR)) return new Response('Zu oft', { status: 429 });
    for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (!a?.id && now - (a?.t || 0) > 20e3) this.leave(ws); }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ t: now });
    return new Response(null, { status: 101, webSocket: client });
  }
  leave(ws, why = 1000) { ws.serializeAttachment(null); try { ws.close(why); } catch { /* schon zu */ } }
  /** alle, die gerade da sind */
  gym() { const L = []; for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (a?.id && Date.now() - a.t < GYM_LATE) L.push({ ws, a }); } return L; }
  pals(me) { return this.sql("SELECT b FROM links WHERE a = ? AND state = 'ok'", me).map(l => l.b); }
  say(ws, m) { try { ws.send(JSON.stringify(m)); } catch { /* Verbindung weg */ } }
  /** an alle meine Freunde im Studio */
  cast(me, m) { const G = this.gym(); if (!G.length) return; const P = new Set(this.pals(me)); for (const w of G) if (P.has(w.a.id)) this.say(w.ws, m); }
  /** diesen Personen sagen, welche ihrer Freunde da sind */
  tell(ids) {
    const G = this.gym(), I = new Set(ids);
    for (const w of G) if (I.has(w.a.id)) { const P = new Set(this.pals(w.a.id)); this.say(w.ws, { t: 'all', L: G.filter(o => !o.a.h && P.has(o.a.id)).map(({ a }) => ({ c: a.c, x: a.x, y: a.y, a: a.a })) }); }
  }
  async webSocketMessage(ws, text) {
    let m = null;
    try { if (typeof text === 'string' && text.length <= GYM_MAX) m = JSON.parse(text); } catch { /* unten */ }
    const a = ws.deserializeAttachment(), now = Date.now(), n = (v, max) => Math.max(0, Math.min(max, Math.round(+v) || 0));
    if (!m || typeof m !== 'object' || !a) return this.leave(ws);
    if (!a.id) {
      if (typeof m.token !== 'string' || !/^[a-z0-9]{32,64}$/.test(m.token)) return this.leave(ws, 4001);
      const id = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m.token))), u = this.sql('SELECT code FROM users WHERE id = ?', id)[0];
      if (!u) return this.leave(ws, 4001);
      for (const w of this.gym()) if (w.a.id === id) this.leave(w.ws, 4000); // nur einmal da, auch mit zwei Geräten
      ws.serializeAttachment({ id, c: u.code, x: n(m.x, 1000), y: n(m.y, 100), a: '', h: !!m.hide, t: now });
      return this.tell([id, ...this.pals(id)]);
    }
    if (this.over('schritt ' + a.id, 40, 10e3)) return;
    const gone = [];
    for (const o of this.ctx.getWebSockets()) { const b = o.deserializeAttachment(); if (b?.id && now - b.t >= GYM_LATE && o !== ws) { gone.push(b.id); this.leave(o); } }
    const b = { ...a, t: now };
    if ('x' in m) Object.assign(b, { x: n(m.x, 1000), y: n(m.y, 100), a: GYM_ACTS.includes(m.a) ? m.a : '' });
    ws.serializeAttachment(b);
    for (const id of gone) this.tell(this.pals(id));
    if (now - a.t >= GYM_LATE) this.tell([a.id, ...this.pals(a.id)]); // war kurz weg
    else if ('x' in m && !a.h) this.cast(a.id, { t: 'go', c: b.c, x: b.x, y: b.y, a: b.a });
  }
  webSocketClose(ws) { const a = ws.deserializeAttachment(); this.leave(ws); if (a?.id) this.tell(this.pals(a.id)); }
  webSocketError(ws) { this.webSocketClose(ws); }

  /* ---------- Widgets ----------
     Eigene 8-stellige Nummer, mit der man nur lesen kann. Gespeichert werden Prozente und Häkchen, keine Mengen. */
  setWidget(me, msg, ip) {
    if (msg.do === 'off') { this.sql('DELETE FROM widgets WHERE user = ?', me); return { ok: true }; }
    const w = msg.w && typeof msg.w === 'object' ? msg.w : {}, n = (v, max) => Math.max(0, Math.min(max, Math.round(+v) || 0)), bits = v => /^[01]{7}$/.test(v) ? v : '0000000', day = v => /^\d{4}-\d\d-\d\d$/.test(v) ? v : '';
    const data = JSON.stringify({ d: day(w.d), p: [0, 1, 2].map(i => n(w.p?.[i], 999)), t: bits(w.t), m: day(w.m), b: n(w.b, 100), co: n(w.co, 1e8), w: bits(w.w), q: bits(w.q), pl: bits(w.pl), r: n(w.r, 1000) });
    const old = this.sql('SELECT num FROM widgets WHERE user = ?', me)[0];
    if (old && msg.do !== 'new') { this.sql('UPDATE widgets SET data = ?, seen = ? WHERE user = ?', data, Date.now(), me); return { num: old.num }; }
    if (msg.do === 'set') return { gone: true };
    if (this.over('nummer ' + ip, NEW_PER_DAY, DAY)) no('Heute wurden hier schon zu viele Nummern geholt. Versuch es morgen wieder.');
    this.sql('DELETE FROM widgets WHERE user = ? OR seen < ?', me, Date.now() - 180 * DAY);
    let num; do num = String(10000000 + crypto.getRandomValues(new Uint32Array(1))[0] % 90000000); while (this.sql('SELECT 1 FROM widgets WHERE num = ?', num).length);
    this.sql('INSERT INTO widgets (num, user, data, seen) VALUES (?, ?, ?, ?)', num, me, data, Date.now());
    return { num };
  }
  /** Antwort für ein Widget: nur, was dieses Widget braucht. Falsche Nummern zählen gegen Durchprobieren */
  widget(num, kind, ip) {
    if (!num) return { none: true };
    const net = 'widget ' + (ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip);
    if (this.over(net, 20, HOUR, false)) return { wait: true };
    const x = /^\d{8}$/.test(num) && this.sql('SELECT user, data FROM widgets WHERE num = ?', num)[0];
    if (!x) { this.over(net, 20, HOUR); return { wrong: true }; }
    const { d, p, t, m, b, co, w, q, pl, r } = JSON.parse(x.data);
    if (kind === 'tag') return { d, p, t, m, b, co };
    if (kind === 'woche') return { m, w, q, pl, r };
    if (kind !== 'freunde') return { none: true };
    const share = f => { const o = JSON.parse(f.data || 'null') || {}; return { n: f.name, r: typeof o.total === 'number' ? Math.round(o.total * 1000) : null, t: o.t || '', a: typeof o.bits === 'number' ? o.bits & 127 : null }; };
    const raid = this.raidState(x.user).filter(s => s.team).at(-1), sum = k => raid.team.reduce((a, s) => a + s[k], 0);
    return { m, w, r, f: this.sql("SELECT u.name, u.data FROM links l JOIN users u ON u.id = l.b WHERE l.a = ? AND l.state = 'ok' ORDER BY u.name COLLATE NOCASE LIMIT 39", x.user).map(share),
      raid: raid ? { m: raid.m, n: raid.team.length, b: raid.won ? 0 : Math.max(1, Math.round((1 - sum('dmg') / (sum('hp') || 1)) * 100)) } : null };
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
    const p = { tz, food: time(q.food), train: time(q.train), supp: time(q.supp), water: time(q.water), krea: time(q.krea), ask: !!q.ask, beat: !!q.beat, plan: /^[01]{7}$/.test(msg.plan) ? msg.plan : '0000000', today: { d: /^\d{4}-\d\d-\d\d$/.test(d.d) ? d.d : '', food: !!d.food, train: !!d.train, trained: !!d.trained, supp: !!d.supp, water: !!d.water, krea: !!d.krea } };
    this.sql('INSERT INTO prefs (user, data, seen) VALUES (?, ?, ?) ON CONFLICT (user) DO UPDATE SET data = excluded.data, seen = excluded.seen', me, JSON.stringify(p), Date.now());
    this.sql('INSERT INTO subs (endpoint, user, p256dh, auth) VALUES (?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user = excluded.user, p256dh = excluded.p256dh, auth = excluded.auth', s.endpoint, me, s.p256dh, s.auth);
    this.sql('DELETE FROM subs WHERE user = ? AND rowid NOT IN (SELECT rowid FROM subs WHERE user = ? ORDER BY rowid DESC LIMIT ?)', me, me, MAX_DEVICES);
    for (const kind of ['food', 'train', 'supp', 'water', 'krea']) {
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
      if (mine === 'ok') { this.sql('DELETE FROM links WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)', me, other.id, other.id, me); this.unask(me, other.id); this.tell([me, other.id]); }
      else if (theirs === 'sent') set(other.id, me, 'no');
      else if (mine === 'sent') this.sql('DELETE FROM links WHERE a = ? AND b = ?', me, other.id); // eine Ablehnung bleibt bestehen
      return '';
    }
    if (mine === 'ok') no(`${other.name} ist schon dein Freund.`);
    const count = (id, s) => this.sql(`SELECT COUNT(*) AS n FROM links WHERE a = ? AND state ${s}`, id)[0].n;
    if (count(me, "= 'ok'") >= MAX_FRIENDS) no('Mehr als 50 Freunde gehen nicht.');
    if (theirs) { // die andere Seite hatte schon gefragt
      if (count(other.id, "= 'ok'") >= MAX_FRIENDS) no(`${other.name} hat schon 50 Freunde.`);
      set(me, other.id, 'ok'); set(other.id, me, 'ok'); this.tell([me, other.id]);
      out.push([other.id, 'ask', { kind: 'friend', title: 'Ihr seid jetzt Freunde', body: `${name()} hat deine Anfrage angenommen.` }]);
      return `${other.name} und du seid jetzt Freunde`;
    }
    if (!mine) { if (count(me, "<> 'ok'") >= MAX_OPEN) no('Du hast schon zu viele offene Anfragen.'); set(me, other.id, 'sent'); out.push([other.id, 'ask', { kind: 'ask', title: 'Neue Freundschaftsanfrage', body: `${name()} möchte dein Freund sein.` }]); }
    return 'Anfrage verschickt';
  }
}
