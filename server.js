const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || "dev_secret_change_me";
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}

const ARENA = { w: 2600, h: 1700 };
const PLAYER_R = 22;
const HIT_R = 26;
const RESPAWN_MS = 3000;
const MAX_ROOM_PLAYERS = 4;      // 2 на команду
const TICK = 50;                 // мс на тик зомби

// ---------- оружие и магазин ----------
const WEAPONS = {
  pistol:  { name: "Пистолет",   dmg: 25, range: 480,  cd: 260, price: 0,    ammoMax: 30, spread: 0.02 },
  shotgun: { name: "Дробовик",   dmg: 22, range: 320,  cd: 700, price: 300,  ammoMax: 16, spread: 0.13, pellets: 5 },
  rifle:   { name: "Автомат",    dmg: 16, range: 700,  cd: 90,  price: 700,  ammoMax: 60, spread: 0.05 },
  minigun: { name: "Миниган",    dmg: 12, range: 620,  cd: 55,  price: 1600, ammoMax: 200, spread: 0.16 }
};
const MEDKIT_PRICE = 200;

// ---------- БД ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const db = new Database(process.env.DB_PATH || path.join(__dirname, "game.db"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    score INTEGER NOT NULL,
    wave INTEGER NOT NULL,
    kills INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_scores_user ON scores(user_id, score DESC);
`);

const sign = (u) => jwt.sign({ uid: u.id, name: u.username }, SECRET, { expiresIn: "30d" });

function auth(req, res, next) {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  try { req.user = jwt.verify(t, SECRET); next(); }
  catch { res.status(401).json({ error: "Токен недействителен" }); }
}

app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password || password.length < 6)
    return res.status(400).json({ error: "Логин и пароль от 6 символов" });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const info = db.prepare("INSERT INTO users (username, pass_hash) VALUES (?,?)").run(username, hash);
    res.json({ token: sign({ id: info.lastInsertRowid, name: username }) });
  } catch { res.status(400).json({ error: "Логин занят" }); }
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
  if (!u || !bcrypt.compareSync(password, u.pass_hash))
    return res.status(401).json({ error: "Неверный логин или пароль" });
  res.json({ token: sign(u) });
});

app.get("/api/me", auth, (req, res) => {
  const b = db.prepare("SELECT MAX(score) best FROM scores WHERE user_id = ?").get(req.user.uid);
  res.json({ name: req.user.name, best: b.best || 0 });
});

app.post("/api/score", auth, (req, res) => {
  const { score, wave, kills } = req.body || {};
  db.prepare("INSERT INTO scores (user_id, score, wave, kills) VALUES (?,?,?,?)")
    .run(req.user.uid, score | 0, wave | 0, kills | 0);
  res.json({ ok: true });
});

app.get("/api/leaderboard", (req, res) => {
  res.json(db.prepare(`
    SELECT u.username, MAX(s.score) score, MAX(s.wave) wave, SUM(s.kills) kills
    FROM scores s JOIN users u ON u.id = s.user_id
    GROUP BY u.id ORDER BY score DESC LIMIT 50`).all());
});

app.get("/api/weapons", (req, res) => res.json(WEAPONS));

// ---------- Комнаты ----------
const rooms = new Map(); // id -> room

function makeRoom(id, opts = {}) {
  const room = {
    id,
    name: opts.name || "Арена",
    password: opts.password || null,
    public: !opts.password,
    players: new Map(),     // socketId -> state
    zombies: [],
    wave: 0,
    waveTimer: 0,
    waveActive: false,
    spawnTimer: 0,
    roundScore: { red: 0, blue: 0 },
    tick: null
  };
  rooms.set(id, room);
  return room;
}
makeRoom("public");

function roomList() {
  return [...rooms.values()].map(r => ({
    id: r.id, name: r.name, players: r.players.size, max: MAX_ROOM_PLAYERS,
    public: r.public, wave: r.wave, round: r.roundScore
  }));
}

function publicPlayer(p) {
  return {
    id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, hp: p.hp,
    score: p.score, kills: p.kills, deaths: p.deaths, alive: p.alive,
    respawnAt: p.respawnAt, weapon: p.weapon, ammo: p.ammo, points: p.points
  };
}
function publicZombie(z) {
  return { id: z.id, x: z.x, y: z.y, r: z.r, hp: z.hp, maxhp: z.maxhp, ph: z.ph };
}

function broadcastRoom(room) {
  io.to(room.id).emit("state", {
    players: [...room.players.values()].map(publicPlayer),
    zombies: room.zombies.map(publicZombie),
    wave: room.wave,
    waveActive: room.waveActive,
    round: room.roundScore,
    arena: ARENA
  });
}

function makePlayer(id, name) {
  const r = Math.random() * ARENA.w, y = Math.random() * ARENA.h;
  return {
    id, name, team: null, x: r, y, hp: 100, score: 0, kills: 0, deaths: 0,
    alive: true, respawnAt: 0, lastShot: 0, lastMove: 0,
    weapon: "pistol", ammo: WEAPONS.pistol.ammoMax, points: 0
  };
}

function assignTeam(room) {
  const counts = { red: 0, blue: 0 };
  for (const p of room.players.values()) counts[p.team]++;
  return counts.red <= counts.blue ? "red" : "blue";
}

function removeFromRooms(socket) {
  for (const room of rooms.values()) {
    const p = room.players.get(socket.id);
    if (p) {
      room.players.delete(socket.id);
      socket.leave(room.id);
      broadcastRoom(room);
      break;
    }
  }
}

// ---------- Зомби и волны ----------
let zombieId = 0;

function startWave(room) {
  room.wave++;
  room.waveActive = true;
  const n = 4 + room.wave * 3;
  for (let i = 0; i < n; i++) spawnZombie(room);
  io.to(room.id).emit("wave_start", room.wave);
  broadcastRoom(room);
}

function spawnZombie(room) {
  const edge = Math.random() * 4;
  let x, y;
  if (edge < 1) { x = Math.random() * ARENA.w; y = -40; }
  else if (edge < 2) { x = ARENA.w + 40; y = Math.random() * ARENA.h; }
  else if (edge < 3) { x = Math.random() * ARENA.w; y = ARENA.h + 40; }
  else { x = -40; y = Math.random() * ARENA.h; }
  const hp = 60 + room.wave * 18;
  room.zombies.push({ id: "z" + (++zombieId), x, y, r: 20, hp, maxhp: hp, sp: 0.55 + room.wave * 0.07 + Math.random() * 0.35, ph: Math.random() * 6, target: null });
}

function damageZombie(room, z, dmg) {
  z.hp -= dmg;
  if (z.hp <= 0) {
    const i = room.zombies.indexOf(z);
    if (i >= 0) room.zombies.splice(i, 1);
    // очки и нагрузка на ближайшего стрелка
    const shooter = z.lastHitBy && room.players.get(z.lastHitBy);
    if (shooter) { shooter.points += 10; shooter.score += 10; }
    room.roundScore.red += 0;
    return true;
  }
  return false;
}

function tickRoom(room) {
  // зомби идут к ближайшему живому игроку
  const alive = [...room.players.values()].filter(p => p.alive);
  for (const z of room.zombies) {
    z.ph += 0.15;
    if (!alive.length) continue;
    let best = null, bd = Infinity;
    for (const p of alive) {
      const d = Math.hypot(p.x - z.x, p.y - z.y);
      if (d < bd) { bd = d; best = p; }
    }
    if (!best) continue;
    const a = Math.atan2(best.y - z.y, best.x - z.x);
    z.x += Math.cos(a) * z.sp;
    z.y += Math.sin(a) * z.sp;
    if (bd < z.r + PLAYER_R) {
      best.hp -= 8 * z.sp * 10 * 0.1;
      best.inv = (best.inv || 0) + 1;
      if (best.hp <= 0) killPlayer(room, best.id, null, "зомби");
    }
  }
  // респавн игроков
  const now = Date.now();
  for (const p of room.players.values()) {
    if (!p.alive && p.respawnAt && now >= p.respawnAt) {
      p.alive = true; p.hp = 100;
      p.x = Math.random() * ARENA.w; p.y = Math.random() * ARENA.h;
    }
  }
  // волны
  if (room.waveActive) {
    room.spawnTimer -= TICK;
    if (room.spawnTimer <= 0 && room.zombies.length < 4 + room.wave * 3) {
      spawnZombie(room);
      room.spawnTimer = Math.max(400, 2200 - room.wave * 120);
    }
    if (room.zombies.length === 0) {
      room.waveActive = false;
      room.waveTimer = 8000;
      io.to(room.id).emit("wave_clear", room.wave);
      for (const p of room.players.values()) { p.points += 100 + room.wave * 20; p.score += 100 + room.wave * 20; }
      broadcastRoom(room);
    }
  } else {
    room.waveTimer -= TICK;
    if (room.waveTimer <= 0 && room.players.size > 0) startWave(room);
  }
  broadcastRoom(room);
}

function killPlayer(room, id, killerId, cause) {
  const v = room.players.get(id);
  if (!v || !v.alive) return;
  v.alive = false; v.hp = 0; v.deaths++; v.respawnAt = Date.now() + RESPAWN_MS;
  const killer = killerId ? room.players.get(killerId) : null;
  if (killer && killerId !== id) {
    killer.kills++; killer.score += 60; killer.points += 60;
    room.roundScore[killer.team] += 60;
  }
  io.to(room.id).emit("kill", { victim: v.name, killer: killer ? killer.name : (cause || "мир") });
}

// ---------- Сокеты ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

io.on("connection", (socket) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  let user = null;
  try { user = jwt.verify(token, SECRET); } catch {}
  socket.user = user;

  socket.on("rooms", () => socket.emit("rooms", roomList()));

  socket.on("create_room", (opts, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const id = "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const room = makeRoom(id, { name: (opts && opts.name) || "Комната " + id.slice(1, 4), password: opts && opts.password });
    room.tick = setInterval(() => tickRoom(room), TICK);
    io.emit("rooms", roomList());
    cb && cb({ id });
  });

  socket.on("join_room", (id, password, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const room = rooms.get(id);
    if (!room) return cb && cb({ error: "Комната не найдена" });
    if (!room.public && room.password !== password) return cb && cb({ error: "Неверный пароль" });
    if (room.players.size >= MAX_ROOM_PLAYERS) return cb && cb({ error: "Комната заполнена" });

    removeFromRooms(socket);
    const p = makePlayer(socket.id, user.name);
    p.team = assignTeam(room);
    room.players.set(socket.id, p);
    socket.join(id);
    socket.roomId = id;
    socket.emit("joined", { roomId: id, playerId: socket.id, arena: ARENA, players: room.players.size });
    broadcastRoom(room);
    io.emit("rooms", roomList());
    cb && cb({ ok: true });
  });

  socket.on("leave_room", () => { removeFromRooms(socket); io.emit("rooms", roomList()); });

  socket.on("move", (d) => {
    const room = rooms.get(socket.roomId);
    if (!room || !d) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    const now = Date.now();
    const moveElapsed = p.lastMove ? now - p.lastMove : 40;
    if (moveElapsed < 40) return;
    p.lastMove = now;
    const dx = Number(d.x) - p.x, dy = Number(d.y) - p.y;
    const dist = Math.hypot(dx, dy);
    const maxStep = Math.min(moveElapsed, 100) * 0.35;
    if (dist <= maxStep) { p.x = Number(d.x); p.y = Number(d.y); }
    else { const k = maxStep / dist; p.x += dx * k; p.y += dy * k; }
    p.x = Math.max(0, Math.min(ARENA.w, p.x));
    p.y = Math.max(0, Math.min(ARENA.h, p.y));
    socket.to(room.id).emit("move", { id: socket.id, x: p.x, y: p.y });
  });

  socket.on("shoot", (a) => {
    const room = rooms.get(socket.roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    const now = Date.now();
    const w = WEAPONS[p.weapon] || WEAPONS.pistol;
    if (now - p.lastShot < w.cd) return;
    if (p.ammo <= 0) return;
    p.lastShot = now; p.ammo--;

    let ang = Number(a);
    if (!Number.isFinite(ang)) return;
    const pellets = w.pellets || 1;
    for (let i = 0; i < pellets; i++) {
      const a2 = ang + (Math.random() - 0.5) * w.spread * 2;
      const dx = Math.cos(a2), dy = Math.sin(a2);
      let target = null, bestT = w.range;
      for (const q of room.players.values()) {
        if (q.id === socket.id || !q.alive || q.team === p.team) continue;
        const px = q.x - p.x, py = q.y - p.y;
        const t = px * dx + py * dy;
        if (t < 0 || t > bestT) continue;
        const perp = Math.abs(px * dy - py * dx);
        if (perp <= HIT_R + PLAYER_R * 0.5) { bestT = t; target = q; }
      }
      // зомби
      let ztarget = null, zt = w.range;
      for (const z of room.zombies) {
        const px = z.x - p.x, py = z.y - p.y;
        const t = px * dx + py * dy;
        if (t < 0 || t > zt) continue;
        const perp = Math.abs(px * dy - py * dx);
        if (perp <= z.r + 4) { zt = t; ztarget = z; }
      }
      if (ztarget && (!target || zt < bestT)) {
        ztarget.lastHitBy = socket.id;
        if (damageZombie(room, ztarget, w.dmg)) {
          room.roundScore[p.team] += 10;
          io.to(room.id).emit("zombie_died", { id: ztarget.id, x: ztarget.x, y: ztarget.y });
        }
      } else if (target) {
        target.hp -= w.dmg;
        io.to(room.id).emit("damage", { id: target.id, amount: w.dmg, from: p.name });
        if (target.hp <= 0) { target.hp = 0; killPlayer(room, target.id, socket.id, " PvP "); }
      }
      socket.to(room.id).emit("shot", { id: socket.id, x: p.x, y: p.y, a: a2 });
    }
    broadcastRoom(room);
  });

  // ---------- магазин ----------
  socket.on("buy", (item, cb) => {
    const room = rooms.get(socket.roomId);
    if (!room) return cb && cb({ error: "Не в комнате" });
    const p = room.players.get(socket.id);
    if (!p) return cb && cb({ error: "Не в комнате" });
    if (item === "medkit") {
      if (p.points < MEDKIT_PRICE) return cb && cb({ error: "Мало очков" });
      if (p.hp >= 100) return cb && cb({ error: "HP уже полные" });
      p.points -= MEDKIT_PRICE; p.hp = Math.min(100, p.hp + 50);
      broadcastRoom(room);
      return cb && cb({ ok: true });
    }
    const w = WEAPONS[item];
    if (!w) return cb && cb({ error: "Нет такого оружия" });
    if (p.points < w.price) return cb && cb({ error: "Мало очков" });
    p.points -= w.price;
    p.weapon = item;
    p.ammo = w.ammoMax;
    broadcastRoom(room);
    cb && cb({ ok: true });
  });

  socket.on("reload", (cb) => {
    const room = rooms.get(socket.roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;
    const w = WEAPONS[p.weapon] || WEAPONS.pistol;
    if (p.points < 30) return cb && cb({ error: "Мало очков на патроны" });
    p.points -= 30; p.ammo = w.ammoMax;
    broadcastRoom(room);
    cb && cb({ ok: true });
  });

  socket.on("disconnect", () => {
    const room = rooms.get(socket.roomId);
    removeFromRooms(socket);
    io.emit("rooms", roomList());
    if (room && room.players.size === 0 && !room.public) {
      clearInterval(room.tick);
      rooms.delete(room.id);
    }
  });
});

// тик публичной комнаты
const pub = rooms.get("public");
pub.tick = setInterval(() => tickRoom(pub), TICK);

server.listen(PORT, "0.0.0.0", () => console.log(`Zombie Arena v2 → http://localhost:${PORT}`));