// FS23 Mobile multiplayer on Cloudflare Workers (no server to run). Same protocol as server/server.js:
//   HTTP  /bridge?action=...   room list      (Durable Object "Directory")
//   WSS   /relay?role=host|guest&room=ID      packet relay      (one Durable Object "Room" per room)
// No access keys: anyone can host or join. A per-host token only protects a room from being taken over.
const ONLINE_TTL_MS = 90 * 1000;
const OFFLINE_KEEP_MS = 30 * 24 * 3600e3;
const MAX_ROOMS = 500;
const MAX_ROOMS_PER_TOKEN = 5;
const PRESENCE_MS = 30 * 1000; // while the host is on the relay, refresh the room every 30 s

const clean = (v, max) => String(v == null ? '' : v).replace(/[\t\r\n]/g, ' ').slice(0, max);
const cleanId = (v) => String(v == null ? '' : v).replace(/[^\w\-]/g, '_').slice(0, 64);
const text = (code, body) => new Response(body, { status: code, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/bridge') return env.DIRECTORY.get(env.DIRECTORY.idFromName('main')).fetch(req);
    if (u.pathname === '/relay') {
      if (req.headers.get('Upgrade') !== 'websocket') return text(426, 'websocket required');
      const id = cleanId(u.searchParams.get('room'));
      if (!id) return text(400, 'no room');
      return env.ROOM.get(env.ROOM.idFromName(id)).fetch(req);
    }
    if (u.pathname === '/' || u.pathname === '/health') {
      const r = await env.DIRECTORY.get(env.DIRECTORY.idFromName('main')).fetch(new Request(u.origin + '/bridge?action=ping'));
      return new Response(JSON.stringify({ ok: true, service: 'FS23 Mobile Multiplayer (Workers)', info: (await r.text()).trim().split('\n').slice(1) }), { headers: { 'Content-Type': 'application/json' } });
    }
    return text(404, 'not found');
  },
};

export class Directory {
  constructor(state) { this.state = state; this.rooms = null; }

  async load() { if (!this.rooms) this.rooms = (await this.state.storage.get('rooms')) || {}; return this.rooms; }
  async save() { await this.state.storage.put('rooms', this.rooms); }
  isOnline(r) { return Date.now() - (r.seen || 0) < ONLINE_TTL_MS; }
  line(id, r) { return [id, clean(r.name, 60), clean(r.map, 60), clean(r.mapId, 60), r.players | 0, r.capacity | 0, r.password ? 1 : 0, this.isOnline(r) ? 1 : 0, clean(r.mods, 2000)].join('\t'); }

  async fetch(req) {
    const rooms = await this.load();
    const q = new URL(req.url).searchParams;
    const action = q.get('action') || '';
    const id = cleanId(q.get('room'));
    const token = clean(q.get('token'), 128);

    if (action === 'ping') return text(200, 'OK\nrooms=' + Object.keys(rooms).length + '\nonline=' + Object.values(rooms).filter((r) => this.isOnline(r)).length + '\n');

    if (action === 'list') {
      const now = Date.now();
      let changed = false;
      for (const k of Object.keys(rooms)) if (now - (rooms[k].seen || rooms[k].created || 0) > OFFLINE_KEEP_MS) { delete rooms[k]; changed = true; }
      if (changed) await this.save();
      const ids = Object.keys(rooms).sort((a, b) => (this.isOnline(rooms[b]) - this.isOnline(rooms[a])) || ((rooms[b].seen || 0) - (rooms[a].seen || 0)));
      return text(200, 'OK\n' + ids.map((i) => this.line(i, rooms[i])).join('\n') + '\n');
    }

    if (action === 'details') { const r = rooms[id]; return r ? text(200, 'OK\n' + this.line(id, r) + '\n') : text(404, 'ERR\nnotfound\n'); }

    // internal: used by Room Durable Object when a host connects to the relay
    if (action === 'check') {
      const r = rooms[id];
      if (!r || r.token !== token) return text(403, 'ERR\nbad_token\n');
      return text(200, 'OK\ncapacity=' + (r.capacity | 0) + '\n');
    }

    if (action === 'register') {
      if (!id || token.length < 8) return text(400, 'ERR\nbad_request\n');
      let r = rooms[id];
      if (r && r.token !== token) return text(403, 'ERR\nroom_taken\n');
      if (!r) {
        if (Object.keys(rooms).length >= MAX_ROOMS) return text(503, 'ERR\nfull\n');
        if (Object.values(rooms).filter((x) => x.token === token).length >= MAX_ROOMS_PER_TOKEN) return text(429, 'ERR\ntoo_many_rooms\n');
        r = rooms[id] = { token, created: Date.now() };
      }
      r.name = clean(q.get('name'), 60) || id;
      r.map = clean(q.get('map'), 60);
      r.mapId = clean(q.get('mapId'), 60) || 'map';
      r.capacity = Math.min(Math.max(parseInt(q.get('capacity') || '16', 10) || 16, 2), 16);
      r.password = q.get('password') === '1';
      r.mods = clean(q.get('mods'), 2000);
      r.players = Math.max(parseInt(q.get('players') || '1', 10) || 1, 0);
      r.seen = Date.now();
      await this.save();
      return text(200, 'OK\nroom=' + id + '\n');
    }

    // internal: sent by the Room Durable Object while the host is connected to the relay (replaces in-game heartbeat)
    if (action === 'presence') {
      const r = rooms[id];
      if (!r || r.token !== token) return text(403, 'ERR\nbad_token\n');
      if (q.get('offline') === '1') { r.seen = 0; r.players = 0; }
      else { r.seen = Date.now(); r.players = Math.max(parseInt(q.get('players') || '1', 10) || 1, 1); }
      await this.save();
      return text(200, 'OK\n');
    }

    if (action === 'heartbeat' || action === 'offline' || action === 'remove') {
      const r = rooms[id];
      if (!r) return text(404, 'ERR\nnotfound\n');
      if (r.token !== token) return text(403, 'ERR\nbad_token\n');
      if (action === 'heartbeat') { r.seen = Date.now(); if (q.has('players')) r.players = Math.max(parseInt(q.get('players'), 10) || 0, 0); }
      if (action === 'offline') { r.seen = 0; r.players = 0; }
      if (action === 'remove') delete rooms[id];
      await this.save();
      return text(200, 'OK\n');
    }
    return text(400, 'ERR\nunknown_action\n');
  }
}

export class Room {
  constructor(state, env) { this.state = state; this.env = env; this.host = null; this.guests = new Map(); this.nextId = 1; this.capacity = 16; this.timer = null; this.roomId = ''; this.key = ''; this.origin = ''; }

  // tell the room list that the host is (still) here. No in-game HTTP heartbeat needed.
  presence(offline) {
    const url = this.origin + '/bridge?action=presence&room=' + encodeURIComponent(this.roomId) + '&token=' + encodeURIComponent(this.key) +
      (offline ? '&offline=1' : '&players=' + (this.guests.size + 1));
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('main')).fetch(new Request(url)).catch(() => {});
  }

  async fetch(req) {
    const u = new URL(req.url);
    const role = u.searchParams.get('role');
    const id = cleanId(u.searchParams.get('room'));
    const pair = new WebSocketPair();
    const [client, ws] = Object.values(pair);
    ws.accept();
    const reject = (code, why) => { try { ws.close(code, why); } catch (e) {} return new Response(null, { status: 101, webSocket: client }); };

    if (role === 'host') {
      const key = clean(u.searchParams.get('key'), 128);
      const chk = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('main')).fetch(new Request(u.origin + '/bridge?action=check&room=' + encodeURIComponent(id) + '&token=' + encodeURIComponent(key)));
      if (!chk.ok) return reject(4403, 'bad_token');
      const m = /capacity=(\d+)/.exec(await chk.text());
      this.capacity = m ? parseInt(m[1], 10) : 16;
      if (this.host) try { this.host.close(4001, 'replaced'); } catch (e) {}
      this.host = ws;
      this.roomId = id; this.key = key; this.origin = u.origin;
      if (this.timer) clearInterval(this.timer);
      this.presence(false);
      this.timer = setInterval(() => this.presence(false), PRESENCE_MS);
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' || ev.data.byteLength < 2) return;
        const dv = new DataView(ev.data);
        const g = dv.getUint16(0);
        const guest = this.guests.get(g);
        if (guest) try { guest.send(ev.data.slice(2)); } catch (e) {}
      });
      ws.addEventListener('close', () => {
        if (this.host === ws) { this.host = null; if (this.timer) { clearInterval(this.timer); this.timer = null; } this.presence(true); for (const g of this.guests.values()) try { g.close(4002, 'host_left'); } catch (e) {} this.guests.clear(); }
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === 'guest') {
      if (!this.host) return reject(4405, 'host_offline');
      if (this.guests.size >= this.capacity + 4) return reject(4406, 'full');
      let g = this.nextId;
      for (let n = 0; n < 65535 && this.guests.has(g); n++) g = (g % 65535) + 1;
      this.nextId = (g % 65535) + 1;
      this.guests.set(g, ws);
      try { this.host.send(JSON.stringify({ g, open: true })); } catch (e) {}
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' || !this.host) return;
        const out = new Uint8Array(ev.data.byteLength + 2);
        out[0] = g >> 8; out[1] = g & 255;
        out.set(new Uint8Array(ev.data), 2);
        try { this.host.send(out.buffer); } catch (e) {}
      });
      ws.addEventListener('close', () => {
        this.guests.delete(g);
        if (this.host) try { this.host.send(JSON.stringify({ g, close: true })); } catch (e) {}
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    return reject(4400, 'bad_role');
  }
}
