// Car Tag Arena — Cloudflare Worker + Durable Object
// main.py'nin birebir JS karşılığı. Tek global oda ("arena").

import { DurableObject } from "cloudflare:workers";

// ---------- Oyun kuralları ----------
const MAX_PLAYERS = 6;
const WIN_SCORE = 30;
const GAME_DURATION = 600;
const TAG_POINTS = 3;
const FREEZE_POINTS = 1;
const FREEZE_SECONDS = 5.0;
const GHOST_SECONDS = 4.0;

// ---------- Harita ----------
const WORLD = { w: 2000, h: 1400 };

const OBSTACLES = [
  { x: 200, y: 200, w: 300, h: 40 },
  { x: 200, y: 240, w: 40, h: 220 },
  { x: 1500, y: 200, w: 300, h: 40 },
  { x: 1760, y: 240, w: 40, h: 220 },
  { x: 200, y: 1160, w: 300, h: 40 },
  { x: 200, y: 940, w: 40, h: 220 },
  { x: 1500, y: 1160, w: 300, h: 40 },
  { x: 1760, y: 940, w: 40, h: 220 },
  { x: 700, y: 380, w: 600, h: 40 },
  { x: 700, y: 980, w: 600, h: 40 },
  { x: 940, y: 640, w: 120, h: 120 },
  { x: 480, y: 560, w: 40, h: 280 },
  { x: 1480, y: 560, w: 40, h: 280 },
  { x: 950, y: 140, w: 100, h: 50 },
  { x: 950, y: 1210, w: 100, h: 50 },
  { x: 120, y: 650, w: 80, h: 100 },
  { x: 1800, y: 650, w: 80, h: 100 },
];

const BOOST_PADS = [
  { x: 1000, y: 500 }, { x: 1000, y: 900 },
  { x: 300, y: 700 }, { x: 1700, y: 700 },
  { x: 620, y: 180 }, { x: 1380, y: 180 },
  { x: 620, y: 1220 }, { x: 1380, y: 1220 },
];

const SPAWNS = [
  { x: 100, y: 100 }, { x: 1900, y: 100 },
  { x: 100, y: 1300 }, { x: 1900, y: 1300 },
  { x: 1000, y: 60 }, { x: 1000, y: 1340 },
];

const PALETTE = ["#e74c3c", "#3498db", "#2ecc71", "#f1c40f",
  "#9b59b6", "#e67e22", "#1abc9c", "#fd79a8"];

const POWERUP_SPOTS = [
  { x: 1000, y: 300 }, { x: 1000, y: 1100 },
  { x: 700, y: 700 }, { x: 1300, y: 700 },
  { x: 400, y: 400 }, { x: 1600, y: 400 },
  { x: 400, y: 1000 }, { x: 1600, y: 1000 },
  { x: 1000, y: 470 }, { x: 1000, y: 930 },
  { x: 250, y: 700 }, { x: 1750, y: 700 },
];
const POWERUP_KINDS = ["shield", "ghost", "ammo", "turbo"];

const now = () => Date.now() / 1000;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ---------- Worker giriş noktası ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const stub = env.ARENA.get(env.ARENA.idFromName("arena"));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

// ---------- Oda ----------
export class Arena extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.conns = new Map();      // pid -> WebSocket
    this.profiles = new Map();   // pid -> {name, color, ready}
    this.phase = "lobby";
    this.hostId = null;
    this.gamePlayers = new Set();
    this.scores = {};
    this.itPlayer = null;
    this.frozenUntil = {};
    this.shields = new Set();
    this.ghostUntil = {};
    this.powerups = {};
    this.puSeq = 0;
    this.gameTimer = null;
    this.puTimer = null;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    let playerId = null;
    for (let i = 1; i <= MAX_PLAYERS; i++) {
      if (!this.conns.has(`p${i}`)) { playerId = `p${i}`; break; }
    }
    if (!playerId) {
      server.close(1013, "Oda dolu");
      return new Response(null, { status: 101, webSocket: client });
    }

    this.conns.set(playerId, server);
    this.profiles.set(playerId, { name: "", color: null, ready: false });
    if (this.hostId === null || !this.conns.has(this.hostId)) this.hostId = playerId;

    this.sendTo(playerId, server, JSON.stringify({
      type: "init",
      id: playerId,
      phase: this.phase,
      host: this.hostId,
      world: WORLD,
      obstacles: OBSTACLES,
      boost_pads: BOOST_PADS,
      spawns: SPAWNS,
      palette: PALETTE,
      win_score: WIN_SCORE,
      duration: GAME_DURATION,
      players: this.profilesObj(),
    }));
    this.broadcast(this.lobbyPayload());

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.onDisconnect(playerId, server);
    };

    server.addEventListener("message", (ev) => {
      try {
        this.onMessage(playerId, server, ev.data);
      } catch (e) {
        // bozuk mesaj -> Python'daki gibi bağlantıyı kopar
        try { server.close(1003, "bad message"); } catch {}
        cleanup();
      }
    });
    server.addEventListener("close", cleanup);
    server.addEventListener("error", cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- Yardımcılar ----------
  profilesObj() {
    const out = {};
    for (const pid of this.conns.keys()) {
      if (this.profiles.has(pid)) out[pid] = this.profiles.get(pid);
    }
    return out;
  }

  sendTo(pid, ws, payload) {
    try {
      ws.send(payload);
      return true;
    } catch {
      if (this.conns.get(pid) === ws) this.conns.delete(pid);
      return false;
    }
  }

  broadcast(payload, exclude = null) {
    for (const [pid, ws] of [...this.conns]) {
      if (pid !== exclude) this.sendTo(pid, ws, payload);
    }
  }

  lobbyPayload() {
    return JSON.stringify({
      type: "lobby",
      phase: this.phase,
      host: this.hostId,
      players: this.profilesObj(),
    });
  }

  statePayload(by = null, tagged = null) {
    return JSON.stringify({
      type: "state_update",
      scores: this.scores,
      it_player: this.itPlayer,
      by,
      tagged,
    });
  }

  allReady() {
    if (this.conns.size < 2) return false;
    for (const pid of this.conns.keys()) {
      const p = this.profiles.get(pid);
      if (!p || !p.ready || !p.name || !p.color) return false;
    }
    return true;
  }

  stopTimers() {
    if (this.gameTimer) { clearTimeout(this.gameTimer); this.gameTimer = null; }
    if (this.puTimer) { clearTimeout(this.puTimer); this.puTimer = null; }
  }

  endGame(reason) {
    if (this.phase !== "playing") return;
    this.phase = "ended";
    this.stopTimers();
    const vals = Object.values(this.scores);
    const best = vals.length ? Math.max(...vals) : 0;
    const winners = Object.entries(this.scores).filter(([, s]) => s === best).map(([p]) => p);
    this.broadcast(JSON.stringify({
      type: "game_over",
      scores: this.scores,
      winners,
      reason,
    }));
  }

  schedulePowerup() {
    const delay = (6 + Math.random() * 5) * 1000;
    this.puTimer = setTimeout(() => {
      this.puTimer = null;
      if (this.phase !== "playing") return;
      if (Object.keys(this.powerups).length < 5) {
        const used = new Set(Object.values(this.powerups).map((p) => p.spot));
        const free = POWERUP_SPOTS.map((_, i) => i).filter((i) => !used.has(i));
        if (free.length) {
          const spotI = pick(free);
          const spot = POWERUP_SPOTS[spotI];
          const kind = pick(POWERUP_KINDS);
          this.puSeq += 1;
          const puid = `u${this.puSeq}`;
          this.powerups[puid] = { kind, x: spot.x, y: spot.y, spot: spotI };
          this.broadcast(JSON.stringify({
            type: "powerup_spawn", id: puid, kind, x: spot.x, y: spot.y,
          }));
        }
      }
      this.schedulePowerup();
    }, delay);
  }

  startGame() {
    this.phase = "playing";
    this.gamePlayers = new Set(this.conns.keys());
    this.scores = {};
    this.frozenUntil = {};
    this.shields = new Set();
    this.ghostUntil = {};
    this.powerups = {};
    const ordered = [...this.gamePlayers].sort((a, b) => parseInt(a.slice(1)) - parseInt(b.slice(1)));
    for (const pid of ordered) this.scores[pid] = 0;
    this.itPlayer = pick(ordered);
    const payloadPlayers = {};
    ordered.forEach((pid, i) => {
      const prof = this.profiles.get(pid);
      payloadPlayers[pid] = { name: prof.name, color: prof.color, spawn: i % SPAWNS.length };
    });
    this.broadcast(JSON.stringify({
      type: "game_start",
      it_player: this.itPlayer,
      duration: GAME_DURATION,
      win_score: WIN_SCORE,
      players: payloadPlayers,
      scores: this.scores,
    }));
    this.stopTimers();
    this.gameTimer = setTimeout(() => this.endGame("time"), GAME_DURATION * 1000);
    this.schedulePowerup();
  }

  checkWin() {
    const vals = Object.values(this.scores);
    if (vals.length && Math.max(...vals) >= WIN_SCORE) this.endGame("score");
  }

  // ---------- Mesajlar ----------
  onMessage(playerId, ws, data) {
    if (typeof data !== "string") return;
    const msg = JSON.parse(data);
    const mtype = msg.type;

    if (mtype === "update") {
      this.broadcast(data, playerId);

    } else if (mtype === "ping") {
      this.sendTo(playerId, ws, JSON.stringify({ type: "pong", t: msg.t ?? 0 }));

    } else if (mtype === "set_profile") {
      const prof = this.profiles.get(playerId);
      if (prof && !prof.ready) {
        prof.name = String(msg.name ?? "").slice(0, 12).trim();
        const color = msg.color;
        const taken = new Set();
        for (const p of this.conns.keys()) {
          if (p !== playerId && this.profiles.has(p)) taken.add(this.profiles.get(p).color);
        }
        if (PALETTE.includes(color) && !taken.has(color)) prof.color = color;
        this.broadcast(this.lobbyPayload());
      }

    } else if (mtype === "ready") {
      const prof = this.profiles.get(playerId);
      if (prof) {
        prof.ready = Boolean(msg.ready) && Boolean(prof.name) && Boolean(prof.color);
        this.broadcast(this.lobbyPayload());
      }

    } else if (mtype === "start_game") {
      if (playerId === this.hostId && this.phase === "lobby" && this.allReady()) this.startGame();

    } else if (mtype === "back_to_lobby") {
      if (playerId === this.hostId && this.phase === "ended") {
        this.phase = "lobby";
        for (const p of this.profiles.values()) p.ready = false;
        this.broadcast(this.lobbyPayload());
      }

    } else if (mtype === "shoot") {
      if (this.phase === "playing") this.broadcast(data, playerId);

    } else if (mtype === "hit") {
      const target = msg.target;
      const t = now();
      if (this.phase === "playing"
        && this.conns.has(target) && this.gamePlayers.has(target)
        && this.gamePlayers.has(playerId) && target !== playerId
        && t >= (this.ghostUntil[target] ?? 0)) {
        if (this.shields.has(target)) {
          this.shields.delete(target);
          this.broadcast(JSON.stringify({ type: "shield_break", id: target, by: playerId }));
        } else if (t >= (this.frozenUntil[target] ?? 0)) {
          this.frozenUntil[target] = t + FREEZE_SECONDS;
          this.scores[playerId] = (this.scores[playerId] ?? 0) + FREEZE_POINTS;
          this.broadcast(JSON.stringify({
            type: "freeze", id: target, by: playerId,
            duration: Math.floor(FREEZE_SECONDS * 1000),
            scores: this.scores,
          }));
          this.checkWin();
        }
      }

    } else if (mtype === "tagged") {
      const taggedId = msg.tagged_id;
      const t = now();
      if (this.phase === "playing" && this.itPlayer === playerId
        && this.conns.has(taggedId) && this.gamePlayers.has(taggedId)
        && taggedId !== playerId
        && t >= (this.ghostUntil[taggedId] ?? 0)) {
        this.scores[playerId] = (this.scores[playerId] ?? 0) + TAG_POINTS;
        this.itPlayer = taggedId;
        this.broadcast(this.statePayload(playerId, taggedId));
        this.checkWin();
      }

    } else if (mtype === "pickup") {
      const puid = msg.id;
      if (this.phase === "playing" && puid in this.powerups && this.gamePlayers.has(playerId)) {
        const pu = this.powerups[puid];
        delete this.powerups[puid];
        const t = now();
        if (pu.kind === "shield") this.shields.add(playerId);
        else if (pu.kind === "ghost") this.ghostUntil[playerId] = t + GHOST_SECONDS;
        this.broadcast(JSON.stringify({
          type: "powerup_taken", id: puid, by: playerId, kind: pu.kind,
        }));
      }
    }
  }

  onDisconnect(playerId, ws) {
    // Aynı slot yeni biri tarafından alınmışsa ona dokunma
    if (this.conns.get(playerId) === ws) {
      this.conns.delete(playerId);
      this.profiles.delete(playerId);
    } else if (!this.conns.has(playerId)) {
      this.profiles.delete(playerId);
    }
    if (this.hostId === playerId && !this.conns.has(playerId)) {
      const next = this.conns.keys().next();
      this.hostId = next.done ? null : next.value;
    }
    if (this.phase === "playing" && this.gamePlayers.has(playerId) && !this.conns.has(playerId)) {
      this.gamePlayers.delete(playerId);
      const remaining = [...this.gamePlayers].filter((p) => this.conns.has(p));
      if (remaining.length < 2) {
        this.endGame("players");
      } else if (this.itPlayer === playerId) {
        this.itPlayer = pick(remaining);
        this.broadcast(this.statePayload());
      }
    }
    // Herkes çıktıysa odayı sıfırla
    if (this.conns.size === 0) {
      this.stopTimers();
      this.phase = "lobby";
      this.hostId = null;
    }
    this.broadcast(this.lobbyPayload());
  }
}
