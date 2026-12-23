// Kleiner Server für Freunde: Codes, Anfragen und der freiwillig geteilte Stand. Die App selbst liegt auf GitHub Pages.
import { DurableObject } from 'cloudflare:workers';

const APP = 'https://4jdhs57rrk-source.github.io/unreal-fitness/', HOME = new URL(APP).origin;
const MAX_FRIENDS = 50, MAX_OPEN = 20, MAX_BODY = 20000, HOUR = 3600e3, DAY = 24 * HOUR;
const WRONG_PER_HOUR = 10, NEW_PER_DAY = 10; // gegen Durchprobieren und Massenanmeldungen
const no = msg => { throw new Error(msg); };
const cors = o => ({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Max-Age': '86400', Vary: 'Origin' });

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
        this.sql('UPDATE users SET name = ?, data = ?, seen = ? WHERE id = ?', name, data, Date.now(), me);
      }
      const info = this.act(me, op, msg);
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

  act(me, op, msg) {
    if (op === 'join' || op === 'sync') return '';
    if (op !== 'add' && op !== 'remove') no('Unbekannter Befehl.');
    const code = String(msg.code || '');
    if (op === 'add' && this.over('falsch ' + me, WRONG_PER_HOUR, HOUR, false)) no('Zu viele falsche Codes. Versuch es in einer Stunde wieder.');
    const other = /^\d{4}$/.test(code) && this.sql('SELECT id, name FROM users WHERE code = ?', code)[0];
    if (!other) { if (op === 'add') this.over('falsch ' + me, WRONG_PER_HOUR, HOUR); no('Diesen Code gibt es nicht.'); }
    if (other.id === me) no('Das ist dein eigener Code.');
    const link = (a, b) => this.sql('SELECT state FROM links WHERE a = ? AND b = ?', a, b)[0]?.state, mine = link(me, other.id), theirs = link(other.id, me);
    const set = (a, b, s) => this.sql('INSERT INTO links (a, b, state) VALUES (?, ?, ?) ON CONFLICT (a, b) DO UPDATE SET state = excluded.state', a, b, s);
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
      return `${other.name} und du seid jetzt Freunde`;
    }
    if (!mine) { if (count(me, "<> 'ok'") >= MAX_OPEN) no('Du hast schon zu viele offene Anfragen.'); set(me, other.id, 'sent'); }
    return 'Anfrage verschickt';
  }
}
