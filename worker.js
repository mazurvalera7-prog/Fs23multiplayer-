// FS23 Mobile multiplayer + voice on Cloudflare Workers
// Original relay protocol kept 100% compatible.
// New: WSS /voice?room=ID&uid=USERID   — voice frames are broadcast to all other participants in the room.

const ONLINE_TTL_MS = 90 * 1000;
const OFFLINE_KEEP_MS = 30 * 24 * 3600e3;
const MAX_ROOMS = 500;
const MAX_ROOMS_PER_TOKEN = 5;
const PRESENCE_MS = 30 * 1000;
const MAX_VOICE_FRAME = 512; // drop larger frames
const MAX_VOICE_PEERS = 24;   // sockets per room
const MAX_VOICE_FPS = 100;    // frames per second accepted from one socket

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
    if (u.pathname === '/voice') {
      if (req.headers.get('Upgrade') !== 'websocket') return text(426, 'websocket required');
      const id = cleanId(u.searchParams.get('room'));
      if (!id) return text(400, 'no room');
      return env.ROOM.get(env.ROOM.idFromName(id)).fetch(req); // same Room DO, different path
    }
    if (u.pathname === '/' || u.pathname === '/health') {
      const r = await env.DIRECTORY.get(env.DIRECTORY.idFromName('main')).fetch(new Request(u.origin + '/bridge?action=ping'));
      return new Response(JSON.stringify({ ok: true, service: 'FS23 Mobile Multiplayer + Voice v2 STAMPED (Workers)', info: (await r.text()).trim().split('\n').slice(1) }), { headers: { 'Content-Type': 'application/json' } });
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
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.host = null;
    this.guests = new Map();
    this.voice = new Map(); // uid -> WebSocket  (voice chat)
    this.voiceChecked = false;
    this.voiceIds = new Map(); // uid -> numeric sender id
    this.nextVoiceId = 1;
    this.nextId = 1;
    this.capacity = 16;
    this.timer = null;
    this.roomId = '';
    this.key = '';
    this.origin = '';
  }

  presence(offline) {
    const url = this.origin + '/bridge?action=presence&room=' + encodeURIComponent(this.roomId) + '&token=' + encodeURIComponent(this.key) +
      (offline ? '&offline=1' : '&players=' + (this.guests.size + 1));
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('main')).fetch(new Request(url)).catch(() => {});
  }

  // Broadcast a binary voice frame to everyone except the sender
  broadcastVoice(senderUid, data) {
    for (const [uid, ws] of this.voice) {
      if (uid === senderUid) continue;
      try { ws.send(data); } catch (e) {}
    }
  }

  async fetch(req) {
    const u = new URL(req.url);
    const path = u.pathname;

    // ========== VOICE endpoint ==========
    if (path === '/voice') {
      const room = cleanId(u.searchParams.get('room'));
      const uid = cleanId(u.searchParams.get('uid') || ('u' + Math.random().toString(36).slice(2, 10)));
      if (!room) return text(400, 'no room');

      // only rooms that are registered in the room list may use voice (stops random room names from creating objects)
      if (!this.voiceChecked) {
        const chk = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('main')).fetch(new Request(u.origin + '/bridge?action=details&room=' + encodeURIComponent(room))).catch(() => null);
        if (!chk || !chk.ok) return text(404, 'no such room');
        this.voiceChecked = true;
      }

      const pair = new WebSocketPair();
      const [client, ws] = Object.values(pair);
      ws.accept();

      if (!this.voice.has(uid) && this.voice.size >= MAX_VOICE_PEERS) {
        try { ws.close(4406, 'full'); } catch (e) {}
        return new Response(null, { status: 101, webSocket: client });
      }

      // replace previous connection of same uid
      if (this.voice.has(uid)) {
        try { this.voice.get(uid).close(4001, 'replaced'); } catch (e) {}
      }
      this.voice.set(uid, ws);

      let winStart = Date.now(), winCount = 0;
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') return;
        if (ev.data.byteLength > MAX_VOICE_FRAME) return; // drop oversized
        const now = Date.now();
        if (now - winStart >= 1000) { winStart = now; winCount = 0; }
        if (++winCount > MAX_VOICE_FPS) return;           // rate limit
        // client frame:  [ver][seq 2][pred 2][idx 1][adpcm...]
        // server frame:  [ver][senderId 2][seq 2][pred 2][idx 1][adpcm...]   (server assigns senderId, clients cannot spoof it)
        const src = new Uint8Array(ev.data);
        if (src.length < 6) return;
        let sid = this.voiceIds.get(uid);
        if (sid === undefined) { sid = this.nextVoiceId; this.nextVoiceId = (this.nextVoiceId % 65535) + 1; this.voiceIds.set(uid, sid); }
        const out = new Uint8Array(src.length + 2);
        out[0] = src[0]; out[1] = sid >> 8; out[2] = sid & 255;
        out.set(src.subarray(1), 3);
        this.broadcastVoice(uid, out.buffer);
      });

      ws.addEventListener('close', () => {
        if (this.voice.get(uid) === ws) this.voice.delete(uid);
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    // ========== original /relay logic (unchanged) ==========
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
        if (this.host === ws) {
          this.host = null;
          if (this.timer) { clearInterval(this.timer); this.timer = null; }
          this.presence(true);
          for (const g of this.guests.values()) try { g.close(4002, 'host_left'); } catch (e) {}
          this.guests.clear();
        }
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
