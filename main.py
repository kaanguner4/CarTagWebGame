from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse
import asyncio
import json
import random
import time

app = FastAPI()

# ---------- Oyun kuralları ----------
MAX_PLAYERS = 6
WIN_SCORE = 30          # bu puana ulaşan kazanır
GAME_DURATION = 600     # 10 dakika (saniye)
TAG_POINTS = 3          # ebeleme puanı
FREEZE_POINTS = 1       # dondurma puanı
FREEZE_SECONDS = 5.0
GHOST_SECONDS = 4.0

# ---------- Harita (tek kaynak: istemciye init ile gönderilir) ----------
WORLD = {"w": 2000, "h": 1400}

OBSTACLES = [
    # köşe L duvarları
    {"x": 200, "y": 200, "w": 300, "h": 40},
    {"x": 200, "y": 240, "w": 40, "h": 220},
    {"x": 1500, "y": 200, "w": 300, "h": 40},
    {"x": 1760, "y": 240, "w": 40, "h": 220},
    {"x": 200, "y": 1160, "w": 300, "h": 40},
    {"x": 200, "y": 940, "w": 40, "h": 220},
    {"x": 1500, "y": 1160, "w": 300, "h": 40},
    {"x": 1760, "y": 940, "w": 40, "h": 220},
    # orta yatay duvarlar
    {"x": 700, "y": 380, "w": 600, "h": 40},
    {"x": 700, "y": 980, "w": 600, "h": 40},
    # merkez blok
    {"x": 940, "y": 640, "w": 120, "h": 120},
    # yan dikey duvarlar
    {"x": 480, "y": 560, "w": 40, "h": 280},
    {"x": 1480, "y": 560, "w": 40, "h": 280},
    # çeşni blokları
    {"x": 950, "y": 140, "w": 100, "h": 50},
    {"x": 950, "y": 1210, "w": 100, "h": 50},
    {"x": 120, "y": 650, "w": 80, "h": 100},
    {"x": 1800, "y": 650, "w": 80, "h": 100},
]

BOOST_PADS = [
    {"x": 1000, "y": 500}, {"x": 1000, "y": 900},
    {"x": 300, "y": 700}, {"x": 1700, "y": 700},
    {"x": 620, "y": 180}, {"x": 1380, "y": 180},
    {"x": 620, "y": 1220}, {"x": 1380, "y": 1220},
]

SPAWNS = [
    {"x": 100, "y": 100}, {"x": 1900, "y": 100},
    {"x": 100, "y": 1300}, {"x": 1900, "y": 1300},
    {"x": 1000, "y": 60}, {"x": 1000, "y": 1340},
]

PALETTE = ["#e74c3c", "#3498db", "#2ecc71", "#f1c40f",
           "#9b59b6", "#e67e22", "#1abc9c", "#fd79a8"]

POWERUP_SPOTS = [
    {"x": 1000, "y": 300}, {"x": 1000, "y": 1100},
    {"x": 700, "y": 700}, {"x": 1300, "y": 700},
    {"x": 400, "y": 400}, {"x": 1600, "y": 400},
    {"x": 400, "y": 1000}, {"x": 1600, "y": 1000},
    {"x": 1000, "y": 470}, {"x": 1000, "y": 930},
    {"x": 250, "y": 700}, {"x": 1750, "y": 700},
]
POWERUP_KINDS = ["shield", "ghost", "ammo", "turbo"]

# ---------- Durum ----------
conns: dict = {}          # pid -> WebSocket
profiles: dict = {}       # pid -> {"name": str, "color": str|None, "ready": bool}
phase = "lobby"           # lobby | playing | ended
host_id = None
game_players: set = set()
scores: dict = {}
it_player = None
frozen_until: dict = {}
shields: set = set()
ghost_until: dict = {}
powerups: dict = {}       # puid -> {"kind","x","y","spot"}
pu_seq = 0
timer_task = None
pu_task = None


async def _send_safe(pid, conn, payload, dead):
    try:
        await conn.send_text(payload)
    except Exception:
        dead.append(pid)


async def broadcast(payload: str, exclude: str | None = None):
    dead: list = []
    tasks = [_send_safe(pid, conn, payload, dead)
             for pid, conn in list(conns.items()) if pid != exclude]
    if tasks:
        await asyncio.gather(*tasks)
    for pid in dead:
        conns.pop(pid, None)


def lobby_payload() -> str:
    return json.dumps({
        "type": "lobby",
        "phase": phase,
        "host": host_id,
        "players": {pid: profiles[pid] for pid in conns if pid in profiles}
    })


def state_payload(by=None, tagged=None) -> str:
    return json.dumps({
        "type": "state_update",
        "scores": scores,
        "it_player": it_player,
        "by": by,
        "tagged": tagged
    })


def all_ready() -> bool:
    if len(conns) < 2:
        return False
    return all(
        profiles[pid]["ready"] and profiles[pid]["name"] and profiles[pid]["color"]
        for pid in conns
    )


async def end_game(reason: str):
    global phase
    if phase != "playing":
        return
    phase = "ended"
    cur = asyncio.current_task()
    for t in (timer_task, pu_task):
        if t and t is not cur:
            t.cancel()
    best = max(scores.values()) if scores else 0
    winners = [p for p, s in scores.items() if s == best]
    await broadcast(json.dumps({
        "type": "game_over",
        "scores": scores,
        "winners": winners,
        "reason": reason
    }))


async def game_timer():
    try:
        await asyncio.sleep(GAME_DURATION)
        await end_game("time")
    except asyncio.CancelledError:
        pass


async def powerup_spawner():
    global pu_seq
    try:
        while phase == "playing":
            await asyncio.sleep(random.uniform(6, 11))
            if phase != "playing" or len(powerups) >= 5:
                continue
            used_spots = {pu["spot"] for pu in powerups.values()}
            free = [i for i in range(len(POWERUP_SPOTS)) if i not in used_spots]
            if not free:
                continue
            spot_i = random.choice(free)
            spot = POWERUP_SPOTS[spot_i]
            kind = random.choice(POWERUP_KINDS)
            pu_seq += 1
            puid = f"u{pu_seq}"
            powerups[puid] = {"kind": kind, "x": spot["x"], "y": spot["y"], "spot": spot_i}
            await broadcast(json.dumps({
                "type": "powerup_spawn",
                "id": puid, "kind": kind, "x": spot["x"], "y": spot["y"]
            }))
    except asyncio.CancelledError:
        pass


async def start_game():
    global phase, it_player, timer_task, pu_task, game_players
    phase = "playing"
    game_players = set(conns.keys())
    scores.clear()
    frozen_until.clear()
    shields.clear()
    ghost_until.clear()
    powerups.clear()
    ordered = sorted(game_players, key=lambda p: int(p[1:]))
    for pid in ordered:
        scores[pid] = 0
    it_player = random.choice(ordered)
    payload_players = {
        pid: {
            "name": profiles[pid]["name"],
            "color": profiles[pid]["color"],
            "spawn": i % len(SPAWNS)
        }
        for i, pid in enumerate(ordered)
    }
    await broadcast(json.dumps({
        "type": "game_start",
        "it_player": it_player,
        "duration": GAME_DURATION,
        "win_score": WIN_SCORE,
        "players": payload_players,
        "scores": scores
    }))
    timer_task = asyncio.create_task(game_timer())
    pu_task = asyncio.create_task(powerup_spawner())


async def check_win():
    if scores and max(scores.values()) >= WIN_SCORE:
        await end_game("score")


@app.get("/")
async def get():
    with open("index.html", "r", encoding="utf-8") as f:
        return HTMLResponse(f.read())


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    global host_id, it_player, phase
    await websocket.accept()

    player_id = None
    for i in range(1, MAX_PLAYERS + 1):
        pid = f"p{i}"
        if pid not in conns:
            player_id = pid
            break
    if not player_id:
        await websocket.close()
        return

    conns[player_id] = websocket
    profiles[player_id] = {"name": "", "color": None, "ready": False}
    if host_id is None or host_id not in conns:
        host_id = player_id

    try:
        await websocket.send_text(json.dumps({
            "type": "init",
            "id": player_id,
            "phase": phase,
            "host": host_id,
            "world": WORLD,
            "obstacles": OBSTACLES,
            "boost_pads": BOOST_PADS,
            "spawns": SPAWNS,
            "palette": PALETTE,
            "win_score": WIN_SCORE,
            "duration": GAME_DURATION,
            "players": {pid: profiles[pid] for pid in conns}
        }))
        await broadcast(lobby_payload())

        while True:
            data = await websocket.receive_text()
            msg = json.loads(data)
            mtype = msg.get("type")

            if mtype == "update":
                await broadcast(data, exclude=player_id)

            elif mtype == "ping":
                await websocket.send_text(json.dumps({"type": "pong", "t": msg.get("t", 0)}))

            elif mtype == "set_profile":
                prof = profiles[player_id]
                if not prof["ready"]:  # hazırken değiştirilemez
                    name = str(msg.get("name", ""))[:12].strip()
                    prof["name"] = name
                    color = msg.get("color")
                    taken = {profiles[p]["color"] for p in conns if p != player_id}
                    if color in PALETTE and color not in taken:
                        prof["color"] = color
                    await broadcast(lobby_payload())

            elif mtype == "ready":
                prof = profiles[player_id]
                want = bool(msg.get("ready"))
                prof["ready"] = want and bool(prof["name"]) and bool(prof["color"])
                await broadcast(lobby_payload())

            elif mtype == "start_game":
                if player_id == host_id and phase == "lobby" and all_ready():
                    await start_game()

            elif mtype == "back_to_lobby":
                if player_id == host_id and phase == "ended":
                    phase = "lobby"
                    for pid in profiles:
                        profiles[pid]["ready"] = False
                    await broadcast(lobby_payload())

            elif mtype == "shoot":
                if phase == "playing":
                    await broadcast(data, exclude=player_id)

            elif mtype == "hit":
                target = msg.get("target")
                now = time.monotonic()
                if (phase == "playing"
                        and target in conns and target in game_players
                        and player_id in game_players and target != player_id
                        and now >= ghost_until.get(target, 0)):
                    if target in shields:
                        shields.discard(target)
                        await broadcast(json.dumps({
                            "type": "shield_break", "id": target, "by": player_id
                        }))
                    elif now >= frozen_until.get(target, 0):
                        frozen_until[target] = now + FREEZE_SECONDS
                        scores[player_id] = scores.get(player_id, 0) + FREEZE_POINTS
                        await broadcast(json.dumps({
                            "type": "freeze", "id": target, "by": player_id,
                            "duration": int(FREEZE_SECONDS * 1000),
                            "scores": scores
                        }))
                        await check_win()

            elif mtype == "tagged":
                tagged_id = msg.get("tagged_id")
                now = time.monotonic()
                if (phase == "playing" and it_player == player_id
                        and tagged_id in conns and tagged_id in game_players
                        and tagged_id != player_id
                        and now >= ghost_until.get(tagged_id, 0)):
                    scores[player_id] = scores.get(player_id, 0) + TAG_POINTS
                    it_player = tagged_id
                    await broadcast(state_payload(by=player_id, tagged=tagged_id))
                    await check_win()

            elif mtype == "pickup":
                puid = msg.get("id")
                if phase == "playing" and puid in powerups and player_id in game_players:
                    pu = powerups.pop(puid)
                    now = time.monotonic()
                    if pu["kind"] == "shield":
                        shields.add(player_id)
                    elif pu["kind"] == "ghost":
                        ghost_until[player_id] = now + GHOST_SECONDS
                    await broadcast(json.dumps({
                        "type": "powerup_taken",
                        "id": puid, "by": player_id, "kind": pu["kind"]
                    }))

    except WebSocketDisconnect:
        pass
    finally:
        conns.pop(player_id, None)
        profiles.pop(player_id, None)
        if host_id == player_id:
            host_id = next(iter(conns), None)
        if phase == "playing" and player_id in game_players:
            game_players.discard(player_id)
            remaining = [p for p in game_players if p in conns]
            if len(remaining) < 2:
                await end_game("players")
            elif it_player == player_id:
                it_player = random.choice(remaining)
                await broadcast(state_payload())
        await broadcast(lobby_payload())
