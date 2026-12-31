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

const ARENA = { w: 800, h: 1300 };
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
const VEST_PRICE = 50;
const ACCESSORY_SLOTS = 5;
const ACCESSORIES = {
  heart: { name: "Подвеска здоровья", price: 100, maxHp: 25 },
  guard: { name: "Защитный талисман", price: 120, damageReduction: 0.1 },
  power: { name: "Силовой модуль", price: 150, damageBonus: 0.15 },
  boots: { name: "Быстрые ботинки", price: 100, speedBonus: 0.15 },
  scavenger: { name: "Жетон мародёра", price: 150, coinBonus: 0.2 }
};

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
    coins INTEGER NOT NULL DEFAULT 0,
    has_vest INTEGER NOT NULL DEFAULT 0,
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
const userColumns = new Set(db.pragma("table_info(users)").map(column => column.name));
if (!userColumns.has("coins")) db.exec("ALTER TABLE users ADD COLUMN coins INTEGER NOT NULL DEFAULT 0");
if (!userColumns.has("has_vest")) db.exec("ALTER TABLE users ADD COLUMN has_vest INTEGER NOT NULL DEFAULT 0");
db.exec(`
  CREATE TABLE IF NOT EXISTS user_accessories (
    user_id INTEGER NOT NULL,
    accessory TEXT NOT NULL,
    slot INTEGER NOT NULL,
    PRIMARY KEY (user_id, accessory),
    UNIQUE (user_id, slot)
  );
  CREATE TABLE IF NOT EXISTS friendships (
    user_id INTEGER NOT NULL,
    friend_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id)
  );
  CREATE TABLE IF NOT EXISTS friend_requests (
    requester_id INTEGER NOT NULL,
    receiver_id INTEGER NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (requester_id, receiver_id)
  );
`);

const sign = (u) => jwt.sign({
  uid: u.id || u.uid,
  name: u.username || u.name
}, SECRET, { expiresIn: "30d" });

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
app.get("/api/accessories", (req, res) => res.json({
  items: ACCESSORIES, slots: ACCESSORY_SLOTS, vestPrice: VEST_PRICE
}));

// ---------- Комнаты ----------
const rooms = new Map(); // id -> room
const onlineUsers = new Map();
const sessionInvites = new Map();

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
    maxhp: p.maxhp, hasVest: p.hasVest, accessories: p.accessories,
    speedMultiplier: 1 + accessoryBonus(p, "speedBonus"),
    score: p.score, kills: p.kills, deaths: p.deaths, alive: p.alive,
    respawnAt: p.respawnAt, weapon: p.weapon, ammo: p.ammo, points: p.points
  };
}
function publicZombie(z) {
  return { id: z.id, type: z.type, x: z.x, y: z.y, r: z.r, hp: z.hp, maxhp: z.maxhp, ph: z.ph };
}

function accessoryBonus(p, key) {
  return p.accessories.reduce((total, id) => {
    const accessory = ACCESSORIES[id];
    return total + (accessory ? accessory[key] || 0 : 0);
  }, 0);
}
function maxHealth(p) {
  return 100 + accessoryBonus(p, "maxHp");
}
function reducePlayerDamage(p, amount) {
  const reduction = Math.min(0.6, (p.hasVest ? 0.2 : 0) + accessoryBonus(p, "damageReduction"));
  return Math.max(1, amount * (1 - reduction));
}
function awardCoins(p, amount) {
  const earned = Math.round(amount * (1 + accessoryBonus(p, "coinBonus")));
  db.prepare("UPDATE users SET coins = coins + ? WHERE id = ?").run(earned, p.userId);
  p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
}
function spendCoins(p, amount) {
  const info = db.prepare("UPDATE users SET coins = coins - ? WHERE id = ? AND coins >= ?")
    .run(amount, p.userId, amount);
  if (!info.changes) {
    p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
    return false;
  }
  p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
  return true;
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

function makePlayer(id, user) {
  const r = Math.random() * ARENA.w, y = Math.random() * ARENA.h;
  const account = db.prepare("SELECT coins, has_vest FROM users WHERE id = ?").get(user.uid);
  const accessories = db.prepare("SELECT accessory FROM user_accessories WHERE user_id = ? ORDER BY slot")
    .all(user.uid).map(row => row.accessory);
  const player = {
    id, userId: user.uid, name: user.name, team: null, x: r, y, hp: 100, maxhp: 100,
    score: 0, kills: 0, deaths: 0, alive: true, respawnAt: 0, lastShot: 0, lastMove: 0,
    weapon: "pistol", ammo: WEAPONS.pistol.ammoMax, points: account.coins,
    hasVest: !!account.has_vest, accessories
  };
  player.maxhp = maxHealth(player);
  player.hp = player.maxhp;
  return player;
}

function assignTeam(room) {
  const counts = { red: 0, blue: 0 };
  for (const p of room.players.values()) counts[p.team]++;
  return counts.red <= counts.blue ? "red" : "blue";
}

function removeFromRooms(socket) {
  let removedRoom = null;
  for (const room of rooms.values()) {
    const p = room.players.get(socket.id);
    if (p) {
      if (p.score > 0) {
        db.prepare("INSERT INTO scores (user_id, score, wave, kills) VALUES (?,?,?,?)")
          .run(p.userId, p.score, room.wave, p.kills);
      }
      room.players.delete(socket.id);
      socket.leave(room.id);
      broadcastRoom(room);
      removedRoom = room;
      break;
    }
  }
  socket.roomId = null;
  if (removedRoom && removedRoom.players.size === 0 && !removedRoom.public) {
    clearInterval(removedRoom.tick);
    rooms.delete(removedRoom.id);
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
  const roll = Math.random();
  let type, hp, sp, r, reward, damage, armor = 0;
  if (roll < 0.25) {
    type = "runner"; hp = 45 + room.wave * 10; sp = 1.15 + room.wave * 0.05; r = 16; reward = 25; damage = 9;
  } else if (roll < 0.4) {
    type = "brute"; hp = 140 + room.wave * 30; sp = 0.38 + room.wave * 0.03; r = 28; reward = 60; damage = 16;
  } else if (roll < 0.5) {
    type = "armored"; hp = 110 + room.wave * 24; sp = 0.48 + room.wave * 0.04; r = 23; reward = 40; damage = 10; armor = 0.2;
  } else {
    type = "walker"; hp = 60 + room.wave * 18; sp = 0.55 + room.wave * 0.07; r = 20; reward = 10; damage = 8;
  }
  room.zombies.push({
    id: "z" + (++zombieId), type, x, y, r, hp, maxhp: hp,
    sp: sp + Math.random() * 0.25, ph: Math.random() * 6, reward, damage, armor
  });
}

function damageZombie(room, z, dmg) {
  z.hp -= dmg * (1 - z.armor);
  if (z.hp <= 0) {
    const i = room.zombies.indexOf(z);
    if (i >= 0) room.zombies.splice(i, 1);
    const shooter = z.lastHitBy && room.players.get(z.lastHitBy);
    if (shooter) {
      awardCoins(shooter, z.reward);
      shooter.score += z.reward;
      room.roundScore[shooter.team] += z.reward;
    }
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
      best.hp -= reducePlayerDamage(best, z.damage * z.sp);
      best.inv = (best.inv || 0) + 1;
      if (best.hp <= 0) killPlayer(room, best.id, null, "зомби");
    }
  }
  // респавн игроков
  const now = Date.now();
  for (const p of room.players.values()) {
    if (!p.alive && p.respawnAt && now >= p.respawnAt) {
      p.alive = true; p.hp = maxHealth(p);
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
      for (const p of room.players.values()) {
        const reward = 100 + room.wave * 20;
        awardCoins(p, reward);
        p.score += reward;
      }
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
    killer.kills++; killer.score += 60; awardCoins(killer, 60);
    room.roundScore[killer.team] += 60;
  }
  io.to(room.id).emit("kill", { victim: v.name, killer: killer ? killer.name : (cause || "мир") });
}

// ---------- Сокеты ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

function emitToUser(userId, event, data) {
  const sockets = onlineUsers.get(userId);
  if (!sockets) return;
  for (const socketId of sockets) io.to(socketId).emit(event, data);
}

function friendSnapshot(userId) {
  const friends = db.prepare(`
    SELECT u.id, u.username
    FROM friendships f JOIN users u ON u.id = f.friend_id
    WHERE f.user_id = ? ORDER BY u.username COLLATE NOCASE
  `).all(userId).map(friend => ({
    id: friend.id,
    username: friend.username,
    online: (onlineUsers.get(friend.id) || new Set()).size > 0
  }));
  const requests = db.prepare(`
    SELECT u.id, u.username
    FROM friend_requests r JOIN users u ON u.id = r.requester_id
    WHERE r.receiver_id = ? ORDER BY r.created_at
  `).all(userId);
  return { friends, requests };
}

function areFriends(userId, friendId) {
  return !!db.prepare("SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?")
    .get(userId, friendId);
}

function joinRoom(socket, id, password, cb, acceptedInvite) {
  const user = socket.user;
  if (!user) return cb && cb({ error: "Нужна авторизация" });
  const room = rooms.get(id);
  if (!room) return cb && cb({ error: "Комната не найдена" });
  if (!acceptedInvite && !room.public && room.password !== password)
    return cb && cb({ error: "Неверный пароль" });
  if (room.players.has(socket.id)) return cb && cb({ ok: true });
  if (room.players.size >= MAX_ROOM_PLAYERS) return cb && cb({ error: "Комната заполнена" });

  removeFromRooms(socket);
  const p = makePlayer(socket.id, user);
  p.team = assignTeam(room);
  room.players.set(socket.id, p);
  socket.join(id);
  socket.roomId = id;
  socket.emit("joined", { roomId: id, playerId: socket.id, arena: ARENA, players: room.players.size });
  broadcastRoom(room);
  io.emit("rooms", roomList());
  cb && cb({ ok: true });
}

io.on("connection", (socket) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  let user = null;
  try { user = jwt.verify(token, SECRET); } catch {}
  socket.user = user;
  if (user) {
    let sockets = onlineUsers.get(user.uid);
    if (!sockets) {
      sockets = new Set();
      onlineUsers.set(user.uid, sockets);
    }
    sockets.add(socket.id);
    const friends = db.prepare("SELECT friend_id FROM friendships WHERE user_id = ?").all(user.uid);
    for (const friend of friends) emitToUser(friend.friend_id, "friend_data_changed");
  }

  socket.on("rooms", () => socket.emit("rooms", roomList()));

  socket.on("get_friends", (cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    cb && cb(friendSnapshot(user.uid));
  });

  socket.on("add_friend", (username, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const target = db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE")
      .get(String(username || "").trim());
    if (!target) return cb && cb({ error: "Игрок не найден" });
    if (target.id === user.uid) return cb && cb({ error: "Нельзя добавить самого себя" });
    if (areFriends(user.uid, target.id)) return cb && cb({ error: "Вы уже друзья" });

    const acceptedIncoming = db.transaction(() => {
      const incoming = db.prepare("SELECT 1 FROM friend_requests WHERE requester_id = ? AND receiver_id = ?")
        .get(target.id, user.uid);
      if (!incoming) {
        db.prepare("INSERT OR IGNORE INTO friend_requests (requester_id, receiver_id) VALUES (?,?)")
          .run(user.uid, target.id);
        return false;
      }
      db.prepare("INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?,?)")
        .run(user.uid, target.id);
      db.prepare("INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?,?)")
        .run(target.id, user.uid);
      db.prepare("DELETE FROM friend_requests WHERE requester_id = ? AND receiver_id = ?")
        .run(target.id, user.uid);
      return true;
    })();

    if (acceptedIncoming) {
      emitToUser(target.id, "friend_data_changed");
      emitToUser(user.uid, "friend_data_changed");
      return cb && cb({ ok: true, accepted: true });
    }
    emitToUser(target.id, "friend_request_received", { requesterId: user.uid, username: user.name });
    cb && cb({ ok: true, pending: true });
  });

  socket.on("respond_friend_request", (requesterId, accepted, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const request = db.prepare("SELECT 1 FROM friend_requests WHERE requester_id = ? AND receiver_id = ?")
      .get(requesterId, user.uid);
    if (!request) return cb && cb({ error: "Заявка не найдена" });
    const respond = db.transaction(() => {
      if (accepted) {
        db.prepare("INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?,?)")
          .run(user.uid, requesterId);
        db.prepare("INSERT OR IGNORE INTO friendships (user_id, friend_id) VALUES (?,?)")
          .run(requesterId, user.uid);
      }
      db.prepare("DELETE FROM friend_requests WHERE requester_id = ? AND receiver_id = ?")
        .run(requesterId, user.uid);
    });
    respond();
    emitToUser(requesterId, "friend_data_changed");
    emitToUser(user.uid, "friend_data_changed");
    cb && cb({ ok: true });
  });

  socket.on("invite_friend", (friendId, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const room = rooms.get(socket.roomId);
    if (!room || !room.players.has(socket.id)) return cb && cb({ error: "Сначала войдите в комнату" });
    if (!areFriends(user.uid, friendId)) return cb && cb({ error: "Игрок не в списке друзей" });
    if (room.players.size >= MAX_ROOM_PLAYERS) return cb && cb({ error: "Комната заполнена" });
    const targetSockets = onlineUsers.get(friendId);
    if (!targetSockets || targetSockets.size === 0) return cb && cb({ error: "Друг не в сети" });

    const inviteId = require("crypto").randomBytes(16).toString("hex");
    sessionInvites.set(inviteId, {
      inviteId, roomId: room.id, inviterSocketId: socket.id, inviterName: user.name,
      receiverId: friendId, createdAt: Date.now()
    });
    emitToUser(friendId, "session_invite", {
      inviteId, inviterName: user.name, roomName: room.name
    });
    cb && cb({ ok: true });
  });

  socket.on("respond_session_invite", (inviteId, accepted, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const invite = sessionInvites.get(inviteId);
    if (!invite || invite.receiverId !== user.uid) return cb && cb({ error: "Приглашение недействительно" });
    sessionInvites.delete(inviteId);
    if (!accepted) return cb && cb({ ok: true });
    if (Date.now() - invite.createdAt > 120000) return cb && cb({ error: "Приглашение истекло" });
    const room = rooms.get(invite.roomId);
    if (!room || !room.players.has(invite.inviterSocketId))
      return cb && cb({ error: "Сессия друга уже закончилась" });
    joinRoom(socket, invite.roomId, null, cb, true);
  });

  socket.on("create_room", (opts, cb) => {
    if (!user) return cb && cb({ error: "Нужна авторизация" });
    const id = "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const room = makeRoom(id, { name: (opts && opts.name) || "Комната " + id.slice(1, 4), password: opts && opts.password });
    room.tick = setInterval(() => tickRoom(room), TICK);
    io.emit("rooms", roomList());
    cb && cb({ id });
  });

  socket.on("join_room", (id, password, cb) => joinRoom(socket, id, password, cb, false));

  socket.on("leave_room", (cb) => {
    removeFromRooms(socket);
    io.emit("rooms", roomList());
    cb && cb({ ok: true });
  });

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
    const maxStep = Math.min(moveElapsed, 100) * 0.35 * (1 + accessoryBonus(p, "speedBonus"));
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
    const request = a && typeof a === "object" ? a : null;
    let ang = Number(request ? request.angle : a);
    if (!Number.isFinite(ang)) return;
    const now = Date.now();
    const w = WEAPONS[p.weapon] || WEAPONS.pistol;
    if (now - p.lastShot < w.cd) return;
    if (p.ammo <= 0) return;
    const aimedZombie = request && request.targetId
      ? room.zombies.find(z => z.id === request.targetId)
      : null;
    const aimDistance = aimedZombie ? Math.hypot(aimedZombie.x - p.x, aimedZombie.y - p.y) : Infinity;
    const useAimAssist = !!aimedZombie && aimDistance <= w.range;
    if (useAimAssist) ang = Math.atan2(aimedZombie.y - p.y, aimedZombie.x - p.x);
    p.lastShot = now; p.ammo--;

    const damage = Math.round(w.dmg * (1 + accessoryBonus(p, "damageBonus")));
    const pellets = w.pellets || 1;
    for (let i = 0; i < pellets; i++) {
      const a2 = useAimAssist ? ang : ang + (Math.random() - 0.5) * w.spread * 2;
      const dx = Math.cos(a2), dy = Math.sin(a2);
      let target = null, bestT = w.range;
      let shotDistance = w.range;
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
        shotDistance = zt;
        ztarget.lastHitBy = socket.id;
        if (damageZombie(room, ztarget, damage)) {
          io.to(room.id).emit("zombie_died", { id: ztarget.id, x: ztarget.x, y: ztarget.y });
        }
      } else if (target) {
        shotDistance = bestT;
        const appliedDamage = reducePlayerDamage(target, damage);
        target.hp -= appliedDamage;
        io.to(room.id).emit("damage", { id: target.id, amount: appliedDamage, from: p.name });
        if (target.hp <= 0) { target.hp = 0; killPlayer(room, target.id, socket.id, " PvP "); }
      }
      io.to(room.id).emit("shot", { id: socket.id, x: p.x, y: p.y, a: a2, distance: shotDistance });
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
      if (p.hp >= p.maxhp) return cb && cb({ error: "HP уже полные" });
      if (!spendCoins(p, MEDKIT_PRICE)) return cb && cb({ error: "Мало очков" });
      p.hp = Math.min(p.maxhp, p.hp + 50);
      broadcastRoom(room);
      return cb && cb({ ok: true });
    }
    const w = WEAPONS[item];
    if (!w) return cb && cb({ error: "Нет такого оружия" });
    if (p.points < w.price) return cb && cb({ error: "Мало очков" });
    if (!spendCoins(p, w.price)) return cb && cb({ error: "Мало очков" });
    p.weapon = item;
    p.ammo = w.ammoMax;
    broadcastRoom(room);
    cb && cb({ ok: true });
  });

  socket.on("buy_accessory", (item, cb) => {
    const room = rooms.get(socket.roomId);
    const p = room && room.players.get(socket.id);
    const accessory = ACCESSORIES[item];
    if (!p) return cb && cb({ error: "Не в комнате" });
    if (!accessory) return cb && cb({ error: "Нет такого аксессуара" });
    if (p.accessories.includes(item)) return cb && cb({ error: "Аксессуар уже экипирован" });

    const transaction = db.transaction(() => {
      const slots = db.prepare("SELECT slot FROM user_accessories WHERE user_id = ?").all(p.userId);
      const usedSlots = new Set(slots.map(row => row.slot));
      let slot = 1;
      while (slot <= ACCESSORY_SLOTS && usedSlots.has(slot)) slot++;
      if (slot > ACCESSORY_SLOTS) return { error: "Все 5 слотов заняты" };
      const spent = db.prepare("UPDATE users SET coins = coins - ? WHERE id = ? AND coins >= ?")
        .run(accessory.price, p.userId, accessory.price);
      if (!spent.changes) return { error: "Мало монет" };
      db.prepare("INSERT INTO user_accessories (user_id, accessory, slot) VALUES (?,?,?)")
        .run(p.userId, item, slot);
      return { slot };
    });
    const result = transaction();
    if (result.error) {
      p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
      return cb && cb(result);
    }

    p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
    p.accessories.push(item);
    p.maxhp = maxHealth(p);
    if (accessory.maxHp) p.hp = Math.min(p.maxhp, p.hp + accessory.maxHp);
    broadcastRoom(room);
    cb && cb({ ok: true, slot: result.slot });
  });

  socket.on("buy_vest", (cb) => {
    const room = rooms.get(socket.roomId);
    const p = room && room.players.get(socket.id);
    if (!p) return cb && cb({ error: "Не в комнате" });
    if (p.hasVest) return cb && cb({ error: "Бронежилет уже куплен" });
    const spent = db.prepare("UPDATE users SET coins = coins - ?, has_vest = 1 WHERE id = ? AND coins >= ? AND has_vest = 0")
      .run(VEST_PRICE, p.userId, VEST_PRICE);
    if (!spent.changes) {
      p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
      return cb && cb({ error: "Не хватает монет или бронежилет уже куплен" });
    }
    p.points = db.prepare("SELECT coins FROM users WHERE id = ?").get(p.userId).coins;
    p.hasVest = true;
    broadcastRoom(room);
    cb && cb({ ok: true });
  });

  socket.on("reload", (cb) => {
    const room = rooms.get(socket.roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;
    const w = WEAPONS[p.weapon] || WEAPONS.pistol;
    if (!spendCoins(p, 30)) return cb && cb({ error: "Нужно 30 монет на патроны" });
    p.ammo = w.ammoMax;
    broadcastRoom(room);
    cb && cb({ ok: true });
  });

  socket.on("disconnect", () => {
    removeFromRooms(socket);
    if (user) {
      const sockets = onlineUsers.get(user.uid);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) onlineUsers.delete(user.uid);
      }
      const friends = db.prepare("SELECT friend_id FROM friendships WHERE user_id = ?").all(user.uid);
      for (const friend of friends) emitToUser(friend.friend_id, "friend_data_changed");
    }
    io.emit("rooms", roomList());
  });
});

// тик публичной комнаты
const pub = rooms.get("public");
pub.tick = setInterval(() => tickRoom(pub), TICK);

server.listen(PORT, "0.0.0.0", () => console.log(`Zombie Arena v2 → http://localhost:${PORT}`));