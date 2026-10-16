# Car Tag Arena

> A fast-paced multiplayer car-tag game built for browsers on the same local network.

Car Tag Arena turns the classic game of tag into a compact top-down driving battle. Pick a car, join your friends over LAN, outrun the current **It** player, chase rivals when the role passes to you, and race to the winning score—all without installing anything on the players' devices.

## ✨ Highlights

- Real-time multiplayer for **2–6 players** over WebSockets
- Host-controlled lobby with names, colors, and ready states
- Responsive top-down driving with keyboard controls
- Tagging, shooting, freezing, shields, and temporary invulnerability
- Random power-up spawns and boost pads
- Obstacles, particle effects, sound effects, and a minimap
- Score-limit and time-limit victory conditions
- Automatic host migration when the host disconnects
- A single-page client with no frontend build step

## 🎮 How to Play

One player is randomly selected as **It** and receives a 15% speed bonus. The goal is to score more points than everyone else:

| Action | Effect |
| --- | --- |
| Tag another player while you are **It** | **+3 points**; the tagged player becomes **It** |
| Hit another player with a shot | **+1 point**; freezes them for 5 seconds |
| Reach 30 points | Win the match immediately |
| Lead when the 10-minute timer ends | Win the match |

### Controls

| Key | Action |
| --- | --- |
| `W` / `↑` | Accelerate |
| `S` / `↓` | Reverse / brake |
| `A` / `←` | Steer left |
| `D` / `→` | Steer right |
| `Space` | Fire |

Shots have a one-second cooldown. Each player starts with 10 rounds; using the last round begins a 60-second reload.

### Power-ups

| Power-up | Effect |
| --- | --- |
| 🛡️ Shield | Blocks one incoming shot |
| 👻 Ghost | Prevents tags and shots for 4 seconds |
| 🔫 Ammo | Restores up to 5 rounds and cancels an active reload |
| ⚡ Turbo | Grants a speed boost for 3 seconds |

Yellow boost pads also grant a two-second speed boost.

## 🚀 Quick Start

### Requirements

- Python **3.10+**
- A modern desktop browser
- All players connected to the same local network

### 1. Clone the repository

```bash
git clone https://github.com/kaanguner4/CarTagWebGame.git
cd CarTagWebGame
```

### 2. Create a virtual environment

```bash
python3 -m venv .venv
source .venv/bin/activate
```

On Windows, activate it with:

```powershell
.venv\Scripts\activate
```

### 3. Install the dependencies

```bash
python -m pip install fastapi "uvicorn[standard]"
```

### 4. Start the server

```bash
uvicorn main:app --host 0.0.0.0 --port 8000
```

The host can open [http://localhost:8000](http://localhost:8000). Other players should open:

```text
http://HOST_LOCAL_IP:8000
```

For example, if the host machine's local IP address is `192.168.1.42`, everyone joins at `http://192.168.1.42:8000`.

> If other devices cannot connect, make sure the operating system firewall allows inbound connections to port `8000` and that the Wi-Fi network does not isolate clients.

## 🌍 Play Online (Cloudflare)

The `cloudflare/` folder runs the same game on Cloudflare Workers + a Durable Object, so friends can join from anywhere at **https://cartag.gunerkaan.com** — no LAN, no room codes. There is one global arena; the first player to join is the host.

```bash
cd cloudflare
npm install
npx wrangler login     # once
npm run deploy
```

`wrangler.jsonc` binds the Worker to the `cartag.gunerkaan.com` custom domain (the domain must be on the same Cloudflare account). It fits in the Workers Free plan. `src/index.js` is a 1:1 port of `main.py`; `public/index.html` is the same client. If you change `index.html` in the root, copy it to `cloudflare/public/` before deploying.

Local test: `npm run dev` → http://localhost:8787

## 🏁 Starting a Match

1. The first connected player becomes the host.
2. Each player enters a nickname and selects an available color.
3. Everyone marks themselves as ready.
4. The host starts the match.
5. After the match, the host can return the group to the lobby for another round.

New connections are limited to six players. A match ends early if fewer than two active players remain.

## 🧩 Project Structure

```text
CarTagWebGame/
├── index.html   # Canvas renderer, controls, UI, audio, and client networking
├── main.py      # FastAPI server, WebSocket sessions, lobby, and game rules
└── README.md
```

The server exposes the game at `/` and handles real-time communication at `/ws`. The browser performs local movement and rendering, while the server coordinates the lobby, scores, tags, hits, power-ups, and match state.

## ⚙️ Customization

The main game settings are defined near the top of `main.py`:

```python
MAX_PLAYERS = 6
WIN_SCORE = 30
GAME_DURATION = 600
TAG_POINTS = 3
FREEZE_POINTS = 1
FREEZE_SECONDS = 5.0
GHOST_SECONDS = 4.0
```

You can also edit the map dimensions, obstacles, boost pads, spawn points, player palette, and power-up locations in the same file. Client-side driving, weapon, and visual settings are located near the top of `index.html`.

Restart the server after changing Python settings. Refresh each browser after changing the client.

## 🛠️ Tech Stack

- **Backend:** Python, FastAPI, Uvicorn
- **Networking:** Native WebSockets
- **Frontend:** HTML, CSS, and vanilla JavaScript
- **Rendering:** HTML5 Canvas
- **Audio:** Web Audio API

## 🌐 Notes

- The game is intended for trusted local networks and keeps all state in memory.
- Refreshing or stopping the server resets the current lobby and match.
- No database, account system, or persistent leaderboard is included.
- The in-game interface is currently in Turkish.

---

Gather your friends, start the server, and try not to stay **It** for long. 🏎️💨
