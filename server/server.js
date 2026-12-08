import path from "path";
import fs from "fs";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import express from "express";
import { WebSocketServer } from "ws";

import { state, initGame, areAllies } from "../public/js/state.js";
import { TERRAIN } from "../public/js/terrain.js";
import { getMapById } from "../public/js/maps.js";
import { COLOR_CHOICES, DEFAULT_PLAYER_COLOR_IDS } from "../public/js/units.js";
import { BUILD } from "../public/js/build.js";
import { computeChecksum } from "../public/js/checksum.js";
import {
  applyMove,
  applyAttack,
  applyRecruit,
  applySendGold,
  applyEndTurn,
  eliminatePlayer,
  calculateDamage
} from "../public/js/logic.js";
import { planBotAction } from "./bots.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const MAX_SPECTATORS = 4;

const SAVES_DIR = process.env.SAVES_DIR
  ? path.resolve(process.env.SAVES_DIR)
  : path.join(__dirname, "..", "saves");
const SAVE_VERSION = 2;
const SAVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SAVES = 64;
fs.mkdirSync(SAVES_DIR, { recursive: true });

// Тайминги можно укоротить переменными окружения — это нужно E2E-тестам,
// чтобы не ждать 30 секунд на сценариях потери игрока. В проде значения прежние.
const AUTO_TURN_DELAY_MS = Number(process.env.AUTO_TURN_DELAY_MS) || 4000;
const BOT_FIRST_STEP_MS = Number(process.env.BOT_FIRST_STEP_MS) || 900;
const BOT_STEP_DELAY_MS = Number(process.env.BOT_STEP_DELAY_MS) || 500;
const BOT_MAX_STEPS = 40;
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 30000;
const TURN_TIME_MS = Number(process.env.TURN_TIME_MS) || 60000;
const MESSAGE_RATE_LIMIT = Number(process.env.MESSAGE_RATE_LIMIT) || 120;
const MESSAGE_RATE_WINDOW_MS = 10000;
const ENTRY_RATE_LIMIT = Number(process.env.ENTRY_RATE_LIMIT) || 30;
const ENTRY_RATE_WINDOW_MS = 60000;
const ENTRY_MESSAGE_TYPES = new Set(["createRoom", "joinRoom", "resumeGame", "rejoinRoom"]);
const entryRateByIp = new Map();

// Допустимые типы игровых действий от клиента
const GAME_ACTION_KINDS = new Set(["move", "attack", "recruit", "sendGold", "endTurn"]);

const REL_MIN = -100;
const REL_MAX = 100;
const REL_DECAY = 0.97;
const REL_PARDON = 2;
const PARDON_PROX = 3;

const ROOM_CODE_RE = /^[A-Z0-9]{4}$/;

function safeCode(raw) {
  const code = String(raw || "").toUpperCase();
  return ROOM_CODE_RE.test(code) ? code : null;
}

function issueSeatToken(room, playerId) {
  if (!room.seatTokens) room.seatTokens = {};
  const token = crypto.randomBytes(32).toString("hex");
  room.seatTokens[playerId] = token;
  return token;
}

function isSeatTokenValid(room, playerId, token) {
  const expected = room.seatTokens?.[playerId];
  if (!expected || typeof token !== "string") return false;
  const expectedBytes = Buffer.from(expected);
  const tokenBytes = Buffer.from(token);
  return expectedBytes.length === tokenBytes.length &&
    crypto.timingSafeEqual(expectedBytes, tokenBytes);
}

function consumeMessageRate(ws) {
  const now = Date.now();
  if (!ws.messageRate || now >= ws.messageRate.resetAt) {
    ws.messageRate = { count: 0, resetAt: now + MESSAGE_RATE_WINDOW_MS };
  }
  ws.messageRate.count += 1;
  return ws.messageRate.count <= MESSAGE_RATE_LIMIT;
}

function consumeEntryRate(ip) {
  const now = Date.now();
  let bucket = entryRateByIp.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + ENTRY_RATE_WINDOW_MS };
    entryRateByIp.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count <= ENTRY_RATE_LIMIT;
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) return String(forwarded).split(",")[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || "unknown";
}

// Вместимость текущей карты комнаты (максимум мест)
function mapMaxSeats(room) {
  const def = getMapById(room.mapId);
  const arr = def && Array.isArray(def.players) && def.players.length
    ? def.players
    : [2];
  return Math.min(MAX_PLAYERS, arr[arr.length - 1]);
}

const app = express();

app.use(
  express.static(path.join(__dirname, "..", "public"), {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
    }
  })
);

// Адреса в локальной сети — чтобы открыть игру с телефона
function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

const httpServer = app.listen(PORT, () => {
  console.log(`Сервер запущен на порту ${PORT} (build ${BUILD})`);
  for (const address of lanAddresses()) {
    console.log(`  в локальной сети: http://${address}:${PORT}`);
  }
});

const wss = new WebSocketServer({ server: httpServer, maxPayload: 64 * 1024 });
console.log("WebSocket готов");

const rooms = new Map();
const roomAliases = new Map();

// Health-check для портала выбора игр.
app.get("/health", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, game: "v1", build: BUILD, rooms: rooms.size });
});

// ---------- Сохранения ----------

function savePath(code) {
  return path.join(SAVES_DIR, `${code}.json`);
}

function cleanOldSaves() {
  let files = [];
  try { files = fs.readdirSync(SAVES_DIR); } catch { return; }
  const now = Date.now();
  const valid = [];

  for (const file of files) {
    const full = path.join(SAVES_DIR, file);
    try {
      const save = JSON.parse(fs.readFileSync(full, "utf8"));
      if (!save || now - (save.savedAt || 0) > SAVE_TTL_MS) {
        fs.unlinkSync(full);
      } else {
        valid.push({ full, savedAt: save.savedAt || 0 });
      }
    } catch {
      try { fs.unlinkSync(full); } catch {}
    }
  }

  valid.sort((a, b) => b.savedAt - a.savedAt);
  for (const entry of valid.slice(MAX_SAVES)) {
    try { fs.unlinkSync(entry.full); } catch {}
  }
}
cleanOldSaves();

function readSave(code) {
  try {
    const save = JSON.parse(fs.readFileSync(savePath(code), "utf8"));
    if (!save || save.version !== SAVE_VERSION) return { error: "saveIncompatible" };
    if (Date.now() - (save.savedAt || 0) > SAVE_TTL_MS) {
      try { fs.unlinkSync(savePath(code)); } catch {}
      return { error: "saveNotFound" };
    }
    return { save };
  } catch {
    return { error: "saveNotFound" };
  }
}

// ---------- Зеркало состояния ----------

function loadMirror(room) {
  const m = room.mirror;
  state.map = m.map;
  state.units = m.units;
  state.owners = new Map(m.owners);
  state.players = m.players;
  state.teams = m.teams || {};
  state.playerColors = m.playerColors || {};
  state.currentPlayer = m.currentPlayer;
  state.eliminated = new Set(m.eliminated);
  state.seatKinds = m.seatKinds;
  state.gameOver = m.gameOver;
  state.winner = m.winner;
}

function saveMirror(room) {
  room.mirror = {
    map: state.map,
    units: state.units,
    owners: Array.from(state.owners.entries()),
    players: state.players,
    teams: state.teams,
    playerColors: state.playerColors,
    currentPlayer: state.currentPlayer,
    eliminated: Array.from(state.eliminated),
    seatKinds: state.seatKinds,
    gameOver: state.gameOver,
    winner: state.winner
  };
}

// ---------- Контрольные суммы (защита от рассинхрона) ----------

// После каждой смены хода рассылаем сумму серверного зеркала:
// клиент сверяет со своей и при расхождении молча тянет fullState из зеркала
function sendTurnChecksum(room) {
  if (!room.mirror) return;
  loadMirror(room);
  const checksum = computeChecksum(state);
  broadcastToRoom(room, { type: "turnChecksum", checksum });
}

function broadcastGameOver(room) {
  if (!room.mirror || !room.mirror.gameOver || room.gameOverNotified) return;
  room.gameOverNotified = true;
  clearTimeout(room.autoTimer);
  room.autoTimer = null;
  broadcastToRoom(room, { type: "gameOver", winner: room.mirror.winner });
  closeRoom(room, room.code, false);
}

// ---------- Отношения ----------

function initRelations(room) {
  room.relations = {};
  for (const seat of room.seats) room.relations[seat.id] = {};
  room.lastTurnAttacked = new Set();
}

function normalizeRelations(room) {
  if (!room.relations) room.relations = {};
  const live = new Set(room.seats.map(s => s.id));
  for (const a of Object.keys(room.relations)) {
    if (!live.has(Number(a))) { delete room.relations[a]; continue; }
    for (const b of Object.keys(room.relations[a])) {
      if (!live.has(Number(b))) delete room.relations[a][b];
    }
  }
  for (const id of live) if (!room.relations[id]) room.relations[id] = {};
  if (!room.lastTurnAttacked) room.lastTurnAttacked = new Set();
}

function pruneRelations(room, id) {
  if (room.relations) {
    delete room.relations[id];
    for (const a of Object.keys(room.relations)) delete room.relations[a][id];
  }
  if (room.lastTurnAttacked) room.lastTurnAttacked.delete(id);
}

function bumpRelation(room, a, b, delta) {
  if (!room.relations[a]) room.relations[a] = {};
  const v = (room.relations[a][b] || 0) + delta;
  room.relations[a][b] = Math.max(REL_MIN, Math.min(REL_MAX, Math.round(v)));
}

function decayRelations(room) {
  if (!room.relations) return;
  for (const a of Object.keys(room.relations)) {
    for (const b of Object.keys(room.relations[a])) {
      let v = room.relations[a][b] * REL_DECAY;
      if (Math.abs(v) < 1) v = 0;
      room.relations[a][b] = Math.round(v);
    }
  }
}

function recordAttackEvent(room, attacker, defender, damage, killed) {
  if (!attacker || !defender || attacker === defender) return;
  const delta = 4 + Math.round(damage / 8) + (killed ? 12 : 0);
  bumpRelation(room, defender, attacker, -delta);
  room.lastTurnAttacked.add(defender);
}

function recordCaptureEvent(room, newOwner, oldOwner) {
  if (!newOwner || !oldOwner || newOwner === oldOwner) return;
  bumpRelation(room, oldOwner, newOwner, -20);
  room.lastTurnAttacked.add(oldOwner);
}

function applyPardon(room, me) {
  if (!room.relations) return;

  const myUnits = state.units.filter(u => u.owner === me);
  if (myUnits.length === 0) return;

  const size = state.map.length;
  for (const seat of room.seats) {
    const other = seat.id;
    if (areAllies(other, me) || room.lastTurnAttacked.has(other)) continue;

    let prox = false;
    outer:
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const t = state.map[y][x];
        if (t !== TERRAIN.CASTLE && t !== TERRAIN.VILLAGE) continue;
        if (state.owners.get(`${x},${y}`) !== other) continue;
        for (const u of myUnits) {
          if (Math.abs(u.x - x) + Math.abs(u.y - y) <= PARDON_PROX) {
            prox = true; break outer;
          }
        }
      }
    }
    if (prox) bumpRelation(room, other, me, REL_PARDON);
  }
}

function snapshotBuildingOwners() {
  const map = new Map();
  const size = state.map.length;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const t = state.map[y][x];
      if (t === TERRAIN.CASTLE || t === TERRAIN.VILLAGE) {
        map.set(`${x},${y}`, state.owners.get(`${x},${y}`) || 0);
      }
    }
  }
  return map;
}

function applyActionWithRelations(room, action, meId) {
  loadMirror(room);

  let before = null;
  let atkInfo = null;

  if (action.kind === "attack") {
    const a = state.units.find(u => u.id === action.attackerId);
    const d = state.units.find(u => u.id === action.targetId);
    if (a && d && a.owner !== d.owner) {
      const dmg = calculateDamage(a, d);
      atkInfo = { attacker: a.owner, defender: d.owner, damage: dmg, killed: dmg >= d.hp };
    }
  }
  if (action.kind === "move" || action.kind === "attack") {
    before = snapshotBuildingOwners();
  }

  let result;
  if (action.kind === "move") result = applyMove(action.unitId, action.x, action.y);
  else if (action.kind === "attack") result = applyAttack(action.attackerId, action.targetId);
  else if (action.kind === "recruit") result = applyRecruit(action.type, action.x, action.y);
  else if (action.kind === "sendGold") result = applySendGold(action.targetPlayer, action.x, action.y, action.amount);
  else if (action.kind === "endTurn") {
    applyEndTurn();
    result = { success: true };
  } else return { success: false };

  if (!result.success) return result;

  if (before) {
    for (const [key, oldOwner] of before) {
      const newOwner = state.owners.get(key) || 0;
      if (oldOwner !== 0 && newOwner !== 0 && oldOwner !== newOwner) {
        recordCaptureEvent(room, newOwner, oldOwner);
      }
    }
  }
  if (atkInfo) {
    recordAttackEvent(room, atkInfo.attacker, atkInfo.defender, atkInfo.damage, atkInfo.killed);
  }
  if (action.kind === "endTurn") {
    applyPardon(room, meId);
    room.lastTurnAttacked = new Set();
    decayRelations(room);
  }

  saveMirror(room);
  return result;
}

function sendRelations(room) {
  broadcastToRoom(room, { type: "relationsUpdate", relations: room.relations || {} });
}

// ---------- Вспомогательные ----------

function getRoom(ws) {
  if (!ws.roomCode) return null;
  return rooms.get(ws.roomCode) || null;
}

function resolveRoomCode(code) {
  let current = code;
  const seen = new Set();
  while (roomAliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = roomAliases.get(current);
  }
  return current;
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  while (true) {
    let code = "";
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(code) && !roomAliases.has(code) && !fs.existsSync(savePath(code))) {
      return code;
    }
  }
}

function migrateRoom(room, previousCode) {
  const code = generateRoomCode();
  rooms.delete(previousCode);
  roomAliases.set(previousCode, code);
  rooms.set(code, room);
  room.code = code;

  const targets = [...room.players, ...(room.guests || []), ...(room.spectators || [])];
  for (const slot of targets) {
    if (slot.ws) slot.ws.roomCode = code;
  }
  broadcastToRoom(room, { type: "roomMigrated", previousCode, roomCode: code });
  console.log(`Комната ${previousCode} перенесена на код ${code}`);
  return code;
}

function closeRoom(room, code = room.code, notify = true) {
  clearTimeout(room.autoTimer);
  for (const player of room.players) clearTimeout(player.disconnectTimer);
  const targets = [...room.players, ...(room.guests || []), ...(room.spectators || [])];
  if (notify) {
    for (const slot of targets) sendTo(slot.ws, { type: "gameGone", roomCode: code });
  }
  for (const slot of targets) {
    if (!slot.ws) continue;
    slot.ws.roomCode = null;
    slot.ws.playerId = null;
    slot.ws.guestId = null;
    slot.ws.spectatorId = null;
  }
  rooms.delete(code);
  room.seatTokens = {};
  for (const [alias] of roomAliases) {
    if (resolveRoomCode(alias) === code) roomAliases.delete(alias);
  }
}

function broadcastToRoom(room, message) {
  const text = JSON.stringify(message);
  const targets = [...room.players, ...(room.spectators || [])];
  for (const slot of targets) {
    try {
      if (slot.ws && slot.ws.readyState === 1) slot.ws.send(text);
    } catch (error) {
      console.error("Не удалось отправить сообщение:", error.message);
    }
  }
}

function sendTo(ws, message) {
  try {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
  } catch (error) {
    console.error("Не удалось отправить сообщение:", error.message);
  }
}

function releaseGuestSeat(room, guestId) {
  if (!room.resumeLobby || !room.seatDraft) return;
  for (const draft of Object.values(room.seatDraft)) {
    if (draft.kind === "human" && draft.guestId === guestId) {
      draft.kind = "passive";
      draft.guestId = null;
    }
  }
}

function lobbyColor(room, seatId) {
  const selected = room.lobbyColors?.[seatId];
  return COLOR_CHOICES.some(color => color.id === selected)
    ? selected
    : DEFAULT_PLAYER_COLOR_IDS[seatId] || "blue";
}

function normalizeLobbyColors(room, preferredSeatId = null) {
  let seatIds = room.resumeLobby
    ? Object.entries(room.seatDraft || {})
      .filter(([, draft]) => draft.kind !== "eliminate")
      .map(([id]) => Number(id))
    : [...room.players, ...room.lobbyBots].map(seat => seat.id);
  seatIds.sort((a, b) => a - b);

  if (preferredSeatId !== null) {
    seatIds = [preferredSeatId, ...seatIds.filter(id => id !== preferredSeatId)];
  }

  const used = new Set();
  for (const seatId of seatIds) {
    let color = lobbyColor(room, seatId);
    if (used.has(color)) {
      color = COLOR_CHOICES.find(choice => !used.has(choice.id)).id;
      room.lobbyColors[seatId] = color;
    }
    used.add(color);
  }
}

function sendRoomUpdate(room) {
  const colors = {};
  for (let seatId = 1; seatId <= mapMaxSeats(room); seatId++) {
    colors[seatId] = lobbyColor(room, seatId);
  }

  broadcastToRoom(room, {
    type: "roomUpdate",
    mapId: room.mapId,
    resumeLobby: !!room.resumeLobby,
    seatDraft: room.seatDraft || null,
    bots: room.lobbyBots || null,
    teams: room.lobbyTeams || {},
    colors,
    spectators: (room.spectators || []).map(s => ({ id: s.id, name: s.name })),
    saveInfo: room.saveData
      ? { seats: room.saveData.players, turn: room.saveData.turn }
      : null,
    guests: (room.guests || []).map(g => ({ guestId: g.guestId, name: g.name, requestedSeat: g.requestedSeat })),
    players: room.players.map(player => ({ id: player.id, name: player.name, ready: player.ready }))
  });
}

function nextSeat(room, fromId) {
  const ids = (room.seats || []).map(s => s.id).sort((a, b) => a - b);
  if (ids.length === 0) return fromId;
  const index = ids.indexOf(fromId);
  const start = index === -1 ? 0 : index + 1;
  return ids[start % ids.length];
}

function seatKind(room, id) {
  const seat = (room.seats || []).find(s => s.id === id);
  return seat ? seat.kind : null;
}

// ---------- Драйвер хода и автоматических мест ----------

function completeAutomaticTurn(room, expectedTurn) {
  if (
    room.phase !== "game" || !room.mirror || room.mirror.gameOver ||
    room.turn !== expectedTurn
  ) return;

  const me = room.turn;
  const action = { kind: "endTurn", auto: true, playerId: me };
  applyActionWithRelations(room, action, me);
  action.next = room.mirror.currentPlayer;
  room.turn = action.next;
  broadcastToRoom(room, { type: "gameAction", action });
  sendRelations(room);
  sendTurnChecksum(room);
  broadcastGameOver(room);
  armTurnDriver(room);
}

function armTurnDriver(room) {
  clearTimeout(room.autoTimer);
  room.autoTimer = null;
  room.turnDeadline = null;
  if (room.phase !== "game" || !room.mirror || room.mirror.gameOver) return;

  const kind = seatKind(room, room.turn);

  if (kind === "human") {
    const slot = room.players.find(p => p.id === room.turn);
    if (!slot || slot.disconnected) return;
    const expectedTurn = room.turn;
    const delay = Number.isFinite(room.turnRemaining)
      ? Math.max(0, room.turnRemaining)
      : TURN_TIME_MS;
    room.turnRemaining = null;
    room.turnDeadline = Date.now() + delay;
    room.autoTimer = setTimeout(() => completeAutomaticTurn(room, expectedTurn), delay);
    return;
  }

  if (kind === "passive") {
    const expectedTurn = room.turn;
    room.turnRemaining = null;
    room.autoTimer = setTimeout(
      () => completeAutomaticTurn(room, expectedTurn),
      AUTO_TURN_DELAY_MS
    );
    return;
  }

  if (kind === "bot") {
    room.turnRemaining = null;
    room.botSteps = 0;
    room.botTargetUsage = new Map();
    if (!room.botMemories) room.botMemories = {};
    if (!room.botMemories[room.turn]) {
      room.botMemories[room.turn] = { assignments: {}, previous: {} };
    }
    room.botMemories[room.turn].aidGiven = false;
    room.autoTimer = setTimeout(() => botStep(room), BOT_FIRST_STEP_MS);
  }
}

function botStep(room) {
  if (room.phase !== "game" || !room.mirror) return;
  if (seatKind(room, room.turn) !== "bot") return;

  const me = room.turn;

  try {
    loadMirror(room);

    if (state.gameOver) {
      saveMirror(room);
      broadcastGameOver(room);
      return;
    }
    if (state.currentPlayer !== me) {
      saveMirror(room);
      return;
    }

    const seat = room.seats.find(s => s.id === me);
    const ctx = {
      me,
      relations: (room.relations && room.relations[me]) || {},
      usage: room.botTargetUsage || new Map(),
      memory: room.botMemories?.[me],
      defense: false
    };

    const action = room.botSteps < BOT_MAX_STEPS
      ? planBotAction(state, seat.personality || "balanced", ctx)
      : null;

    if (action) {
      room.botSteps += 1;
      const result = applyActionWithRelations(room, action, me);
      if (result.success) {
        broadcastToRoom(room, { type: "gameAction", action });
        if (room.mirror.gameOver) {
          broadcastGameOver(room);
          return;
        }
        room.autoTimer = setTimeout(() => botStep(room), BOT_STEP_DELAY_MS);
        return;
      }
      console.error(`[bot] место ${me}: действие отклонено`, action);
    }

    const endAction = { kind: "endTurn" };
    applyActionWithRelations(room, endAction, me);
    endAction.next = room.mirror.currentPlayer;
    broadcastToRoom(room, { type: "gameAction", action: endAction });
    room.turn = endAction.next;
    sendRelations(room);
    sendTurnChecksum(room);
    broadcastGameOver(room);
    armTurnDriver(room);
  } catch (error) {
    console.error(`[bot] место ${me} упало в планере:`, (error && error.stack) || error);
    try {
      const endAction = { kind: "endTurn" };
      applyActionWithRelations(room, endAction, me);
      endAction.next = room.mirror ? room.mirror.currentPlayer : nextSeat(room, me);
      broadcastToRoom(room, { type: "gameAction", action: endAction });
      room.turn = endAction.next;
      sendTurnChecksum(room);
      broadcastGameOver(room);
      armTurnDriver(room);
    } catch (fatal) {
      console.error(`[bot] место ${me}: не удалось завершить ход:`, (fatal && fatal.stack) || fatal);
    }
  }
}

// ---------- Восстановление из авторитетного зеркала ----------

function getTurnRemaining(room) {
  if (!room.turnDeadline) return null;
  return Math.max(0, Math.ceil((room.turnDeadline - Date.now()) / 1000));
}

function restorePlayerState(room, slot) {
  if (!slot || !slot.ws) return;
  if (!room.mirror) {
    const wsTarget = slot.ws;
    slot.disconnected = true;
    slot.ws = null;
    slot.hasState = false;
    sendTo(wsTarget, { type: "gameGone", roomCode: wsTarget.roomCode });
    return;
  }

  slot.hasState = true;
  sendTo(slot.ws, {
    type: "fullState",
    roomCode: slot.ws.roomCode,
    playerId: slot.id,
    state: room.mirror,
    turnRemaining: getTurnRemaining(room)
  });
}

function substituteSeatWithBot(room, code, playerId) {
  const slot = room.players.find(p => p.id === playerId);
  const seat = (room.seats || []).find(s => s.id === playerId && s.kind === "human");
  if (!slot || !seat) return;

  clearTimeout(slot.disconnectTimer);
  if (room.turn === playerId) clearTimeout(room.autoTimer);
  room.players = room.players.filter(p => p !== slot);
  seat.kind = "bot";
  seat.personality = "balanced";
  seat.substitute = true;

  loadMirror(room);
  state.seatKinds[playerId] = "bot";
  saveMirror(room);

  if (room.players.length === 0) {
    closeRoom(room, code);
    console.log(`Комната ${code} завершена: людей не осталось`);
    return;
  }

  if (playerId === 1) code = migrateRoom(room, code);
  broadcastToRoom(room, {
    type: "playerReplaced",
    playerId,
    kind: "bot",
    seats: room.seats.slice()
  });
  sendRelations(room);
  sendTurnChecksum(room);
  if (room.turn === playerId) armTurnDriver(room);
}

function expireDisconnect(room, code, playerId) {
  const slot = room.players.find(p => p.id === playerId);
  if (!slot || !slot.disconnected) return;
  substituteSeatWithBot(room, code, playerId);
}

function returnPlayer(room, ws, playerId, name, requestedCode, seatToken) {
  const seat = (room.seats || []).find(s => s.id === playerId);
  let slot = room.players.find(p => p.id === playerId);
  const disconnected = slot && slot.disconnected && seat?.kind === "human";
  const substituted = !slot && seat?.kind === "bot" && seat.substitute;
  if (!disconnected && !substituted) return false;
  if (!isSeatTokenValid(room, playerId, seatToken)) return "unauthorized";

  if (room.turn === playerId) clearTimeout(room.autoTimer);
  if (slot) {
    clearTimeout(slot.disconnectTimer);
    slot.disconnectTimer = null;
  } else {
    slot = { id: playerId, name, ready: true };
    room.players.push(slot);
  }

  slot.ws = ws;
  slot.disconnected = false;
  slot.hasState = false;
  seat.kind = "human";
  seat.personality = null;
  seat.substitute = false;
  ws.roomCode = room.code;
  ws.playerId = playerId;
  ws.guestId = null;
  ws.spectatorId = null;

  if (requestedCode !== room.code) {
    sendTo(ws, {
      type: "roomMigrated",
      previousCode: requestedCode,
      roomCode: room.code
    });
  }
  sendTo(ws, { type: "rejoinOk", playerId, roomCode: room.code, seatToken: room.seatTokens[playerId] });
  broadcastToRoom(room, {
    type: "playerReturned",
    playerId,
    seats: room.seats.slice()
  });

  loadMirror(room);
  state.seatKinds[playerId] = "human";
  saveMirror(room);
  if (room.turn === playerId) armTurnDriver(room);
  restorePlayerState(room, slot);
  sendRelations(room);
  sendTurnChecksum(room);
  return true;
}

// ---------- Боевое устранение ----------

function eliminateSeat(room, code, playerId) {
  const slot = room.players.find(p => p.id === playerId);
  if (slot) clearTimeout(slot.disconnectTimer);
  clearTimeout(room.autoTimer);
  if (!room.eliminatedSeats) room.eliminatedSeats = new Set();
  room.eliminatedSeats.add(playerId);

  room.players = room.players.filter(p => p.id !== playerId);
  room.seats = (room.seats || []).filter(s => s.id !== playerId);
  delete room.seatTokens[playerId];
  pruneRelations(room, playerId);

  if (room.turn === playerId || !room.seats.some(s => s.id === room.turn)) {
    room.turn = nextSeat(room, playerId);
  }

  let canSpectate = false;
  if (room.mirror) {
    loadMirror(room);
    eliminatePlayer(playerId, room.turn);
    saveMirror(room);
    canSpectate = !state.gameOver && (room.spectators || []).length < MAX_SPECTATORS;
  }

  sendTo(slot && slot.ws, {
    type: "playerEliminated",
    playerId,
    nextTurn: room.turn,
    canSpectate
  });
  broadcastToRoom(room, {
    type: "playerEliminated",
    playerId,
    nextTurn: room.turn,
    canSpectate
  });
  sendRelations(room);
  sendTurnChecksum(room);
  broadcastGameOver(room);
  if (room.mirror.gameOver) return;

  if (room.players.length === 0) {
    closeRoom(room, code);
    return;
  }

  armTurnDriver(room);
  console.log(`Игрок ${playerId} устранён в комнате ${code}, ход: ${room.turn}`);
}

// ---------- Heartbeat ----------

const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

const rateLimitCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of entryRateByIp) {
    if (now >= bucket.resetAt) entryRateByIp.delete(ip);
  }
}, ENTRY_RATE_WINDOW_MS);
rateLimitCleanupInterval.unref();

wss.on("close", () => {
  clearInterval(heartbeatInterval);
  clearInterval(rateLimitCleanupInterval);
});
wss.on("error", (error) => console.error("Ошибка WebSocket-сервера:", error));

wss.on("connection", (ws, req) => {
  console.log("Игрок подключился");
  ws.clientIp = getClientIp(req);
  ws.messageRate = null;
  ws.roomCode = null;
  ws.playerId = null;
  ws.guestId = null;
  ws.spectatorId = null;
  ws.isAlive = true;

  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", (error) => console.error("Ошибка соединения игрока:", error.message));

  ws.on("message", (data) => {
    // Любая ошибка при обработке сообщения не должна ронять процесс
    try {
    if (!consumeMessageRate(ws)) {
      sendTo(ws, { type: "error", code: "rateLimited" });
      ws.close(1008, "rate limit");
      return;
    }
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }

    // ---------- Версионный гейт на точках входа ----------
    // Старая вкладка держит старый штамп build.js в памяти и не сможет
    // создать/войти/возобновить комнату: получит понятную ошибку
    if (
      (message.type === "createRoom" || message.type === "joinRoom" || message.type === "resumeGame") &&
      message.build !== BUILD
    ) {
      sendTo(ws, { type: "error", code: "clientOutdated" });
      return;
    }

    if (ENTRY_MESSAGE_TYPES.has(message.type) && !consumeEntryRate(ws.clientIp)) {
      sendTo(ws, { type: "error", code: "rateLimited" });
      return;
    }

    // ---------- Создание комнаты ----------
    if (message.type === "createRoom") {
      const code = generateRoomCode();
      const room = {
        code,
        players: [],
        guests: [],
        spectators: [],
        lobbyBots: [],
        lobbyTeams: {},
        lobbyColors: {},
        seatTokens: {},
        eliminatedSeats: new Set(),
        phase: "lobby",
        resumeLobby: false,
        turn: 1,
        mapId: "classic",
        nextGuestId: 1,
        nextSpectatorId: 1,
        relations: {},
        lastTurnAttacked: new Set()
      };
      rooms.set(code, room);

      room.players.push({
        ws, id: 1,
        name: String(message.name || "Игрок 1").slice(0, 24),
        ready: false, hasState: false
      });

      ws.roomCode = code;
      ws.playerId = 1;
      const seatToken = issueSeatToken(room, 1);

      sendTo(ws, { type: "roomCreated", roomCode: code, playerId: 1, mapId: room.mapId, seatToken });
      sendRoomUpdate(room);
      console.log(`Создана комната ${code}`);
      return;
    }

    // ---------- Назначение места хостом (селект в лобби) ----------
    if (message.type === "setLobbySeat") {
      const room = getRoom(ws);
      if (!room || room.phase !== "lobby" || room.resumeLobby || ws.playerId !== 1) return;
      const seatId = message.seatId;
      const maxSeats = mapMaxSeats(room);
      if (!Number.isInteger(seatId) || seatId < 2 || seatId > maxSeats) return;

      const kind = message.kind; // "bot" | "spectator" | "none"
      if (kind !== "bot" && kind !== "spectator" && kind !== "none") return;
      const occupant = room.players.find(player => player.id === seatId);
      const spec = kind === "spectator"
        ? (room.spectators || []).find(s => s.id === message.spectatorId)
        : null;
      if (kind === "spectator" && !spec) return;
      if (occupant && room.spectators.length >= MAX_SPECTATORS) return;

      room.lobbyBots = room.lobbyBots.filter(b => b.id !== seatId);
      if (occupant) {
        room.players = room.players.filter(player => player !== occupant);
        delete room.seatTokens[seatId];
        const spectatorId = room.nextSpectatorId++;
        room.spectators.push({ ws: occupant.ws, id: spectatorId, name: occupant.name });
        occupant.ws.playerId = null;
        occupant.ws.spectatorId = spectatorId;
        sendTo(occupant.ws, {
          type: "roomJoined",
          roomCode: room.code,
          playerId: null,
          spectatorId,
          mapId: room.mapId
        });
      }

      if (kind === "bot") {
        const personality = message.personality === "aggressive" ? "aggressive" : "balanced";
        room.lobbyBots.push({ id: seatId, personality });
      } else if (kind === "spectator") {
        room.spectators = room.spectators.filter(s => s !== spec);
        room.players.push({ ws: spec.ws, id: seatId, name: spec.name, ready: false, hasState: false });
        spec.ws.playerId = seatId;
        spec.ws.spectatorId = null;
        const seatToken = issueSeatToken(room, seatId);
        sendTo(spec.ws, { type: "roomJoined", roomCode: spec.ws.roomCode, playerId: seatId, mapId: room.mapId, seatToken });
      }

      normalizeLobbyColors(room);
      sendRoomUpdate(room);
      console.log(`Место ${seatId} в комнате ${ws.roomCode}: ${kind}`);
      return;
    }

    if (message.type === "setLobbyTeam") {
      const room = getRoom(ws);
      if (!room || room.phase !== "lobby" || room.resumeLobby || ws.playerId !== 1) return;
      const seatId = message.seatId;
      const team = message.team;
      if (!Number.isInteger(seatId) || seatId < 1 || seatId > mapMaxSeats(room)) return;
      if (!Number.isInteger(team) || team < 1 || team > MAX_PLAYERS) return;
      room.lobbyTeams[seatId] = team;
      sendRoomUpdate(room);
      return;
    }

    if (message.type === "setLobbyColor") {
      const room = getRoom(ws);
      if (!room || room.phase !== "lobby") return;
      const seatId = message.seatId;
      if (!Number.isInteger(seatId) || seatId < 1 || seatId > mapMaxSeats(room)) return;
      if (!COLOR_CHOICES.some(color => color.id === message.color)) return;

      const ownHumanSeat = seatId === ws.playerId &&
        room.players.some(player => player.id === seatId);
      const hostBotSeat = ws.playerId === 1 && (room.resumeLobby
        ? room.seatDraft?.[seatId]?.kind === "bot"
        : room.lobbyBots.some(bot => bot.id === seatId));
      if (!ownHumanSeat && !hostBotSeat) return;

      room.lobbyColors[seatId] = message.color;
      normalizeLobbyColors(room, seatId);
      sendRoomUpdate(room);
      return;
    }

    // ---------- Сохранение партии ----------
    if (message.type === "saveGame") {
      const room = getRoom(ws);
      if (!room || room.phase !== "game" || ws.playerId !== 1) return;

      const token = crypto.randomBytes(8).toString("hex");
      const save = {
        version: SAVE_VERSION,
        savedAt: Date.now(),
        mapId: room.mapId,
        turn: room.turn,
        players: (room.seats || []).map(s => {
          const human = room.players.find(p => p.id === s.id);
          return {
            id: s.id,
            kind: s.kind,
            personality: s.personality || null,
            team: s.team || s.id,
            color: s.color || room.mirror?.playerColors?.[s.id] || null,
            name: human ? human.name : null
          };
        }),
        state: room.mirror || message.state,
        relations: room.relations || {},
        token
      };

      try {
        fs.writeFileSync(savePath(ws.roomCode), JSON.stringify(save));
        cleanOldSaves();
        const info = {
          savedAt: save.savedAt,
          mapId: save.mapId,
          turn: save.turn,
          seats: save.players.length
        };
        sendTo(ws, { type: "saveOk", token, ...info });
        for (const player of room.players) {
          if (player.ws !== ws) sendTo(player.ws, { type: "saveAvailable", ...info });
        }
        console.log(`Игра сохранена: комната ${ws.roomCode}`);
      } catch (error) {
        console.error("Не удалось сохранить игру:", error.message);
      }
      return;
    }

    // ---------- Возобновление ----------
    if (message.type === "resumeGame") {
      const code = safeCode(message.roomCode);
      if (!code) { sendTo(ws, { type: "error", code: "roomNotFound" }); return; }

      if (rooms.has(code)) {
        const existing = rooms.get(code);
        const finished = existing.mirror && existing.mirror.gameOver;
        const statefulConnected = existing.players.some(p => !p.disconnected && p.hasState);
        if (!finished && statefulConnected) {
          sendTo(ws, { type: "error", code: "gameInProgress" });
          return;
        }

        clearTimeout(existing.autoTimer);
        for (const p of existing.players) clearTimeout(p.disconnectTimer);
        for (const guest of existing.guests || []) sendTo(guest.ws, { type: "roomClosed", code: "hostLeft" });
        rooms.delete(code);
      }

      const { save, error } = readSave(code);
      if (error) { sendTo(ws, { type: "error", code: error }); return; }
      if (!save.token || save.token !== message.token) {
        sendTo(ws, { type: "error", code: "resumeNotHost" });
        return;
      }

      const room = {
        code,
        players: [],
        guests: [],
        spectators: [],
        lobbyBots: [],
        lobbyTeams: {},
        lobbyColors: Object.fromEntries(
          save.players.map(seat => [seat.id, seat.color || save.state.playerColors?.[seat.id] || null])
        ),
        seatTokens: {},
        eliminatedSeats: new Set(),
        phase: "lobby",
        resumeLobby: true,
        saveData: save,
        mapId: save.mapId,
        turn: save.turn,
        nextGuestId: 1,
        nextSpectatorId: 1,
        seatDraft: {},
        relations: save.relations || {},
        lastTurnAttacked: new Set()
      };

      for (const seat of save.players) {
        if (seat.id === 1) {
          room.seatDraft[seat.id] = { kind: "human", guestId: null };
        } else if (seat.kind === "bot") {
          room.seatDraft[seat.id] = { kind: "bot", personality: seat.personality || "balanced", guestId: null };
        } else {
          room.seatDraft[seat.id] = { kind: "passive", guestId: null };
        }
      }

      normalizeLobbyColors(room);
      rooms.set(code, room);
      room.players.push({ ws, id: 1, name: String(message.name || "Игрок 1").slice(0, 24), ready: true, hasState: false });
      ws.roomCode = code;
      ws.playerId = 1;

      const seatToken = issueSeatToken(room, 1);
      sendTo(ws, { type: "roomJoined", roomCode: code, playerId: 1, mapId: room.mapId, resumeLobby: true, seatToken });
      sendRoomUpdate(room);
      console.log(`Комната ${code} возобновлена из сохранения`);
      return;
    }

    // ---------- Вход в комнату ----------
    if (message.type === "joinRoom") {
      const code = safeCode(message.roomCode);
      const resolvedCode = code && !message.resumeSaved ? resolveRoomCode(code) : code;
      const room = resolvedCode ? rooms.get(resolvedCode) : null;
      if (!room) {
        const { save } = readSave(code || "");
        sendTo(ws, { type: "error", code: save ? "resumeNotOpened" : "roomNotFound", roomCode: code });
        return;
      }

      const name = String(message.name || "Игрок").slice(0, 24);

      if (room.phase === "game") {
        if (room.mirror && room.mirror.gameOver) {
          sendTo(ws, { type: "gameGone", roomCode: code });
          return;
        }
        if (message.resumeSaved) {
          sendTo(ws, { type: "error", code: "resumeNotOpened", roomCode: code });
          return;
        }

        const wanted = message.preferredSeat;
        const seat = (room.seats || []).find(s => s.id === wanted);

        if (message.joinAsSpectator && room.eliminatedSeats?.has(wanted)) {
          if ((room.spectators || []).length >= MAX_SPECTATORS) {
            sendTo(ws, { type: "error", code: "spectatorsFull", roomCode: code });
            return;
          }
          const spectatorId = room.nextSpectatorId++;
          room.spectators.push({ ws, id: spectatorId, name });
          ws.roomCode = room.code;
          ws.spectatorId = spectatorId;
          if (code !== room.code) {
            sendTo(ws, {
              type: "roomMigrated",
              previousCode: code,
              roomCode: room.code
            });
          }
          sendTo(ws, {
            type: "roomJoined",
            roomCode: room.code,
            playerId: null,
            spectatorId,
            mapId: room.mapId
          });
          sendTo(ws, {
            type: "fullState",
            roomCode: room.code,
            playerId: null,
            state: room.mirror,
            eliminatedReturn: true
          });
          return;
        }

        if (seat) {
          const returned = returnPlayer(room, ws, wanted, name, code, message.seatToken);
          if (returned === "unauthorized") {
            sendTo(ws, { type: "error", code: "rejoinUnauthorized", roomCode: code });
            return;
          }
          if (returned) return;
        }

        if (seat && seat.kind === "passive") {
          const guestId = room.nextGuestId++;
          room.guests.push({ ws, guestId, name, requestedSeat: wanted });
          ws.roomCode = room.code;
          ws.guestId = guestId;
          sendTo(ws, { type: "waitingApproval" });
          const host = room.players.find(p => p.id === 1);
          sendTo(host && host.ws, { type: "guestRequest", guestId, name, seatId: wanted });
          return;
        }

        sendTo(ws, { type: "error", code: "roomFull", roomCode: code });
        return;
      }

      if (room.resumeLobby) {
        const guestId = room.nextGuestId++;
        const preferred = message.preferredSeat;
        const draft = preferred ? room.seatDraft[preferred] : null;
        let autoSeated = false;
        if (draft && draft.kind === "passive") { draft.kind = "human"; draft.guestId = guestId; autoSeated = true; }
        room.guests.push({ ws, guestId, name, requestedSeat: autoSeated ? preferred : null });
        ws.roomCode = room.code;
        ws.guestId = guestId;
        sendTo(ws, { type: "roomJoined", roomCode: room.code, playerId: null, guestId, mapId: room.mapId, resumeLobby: true });
        sendRoomUpdate(room);
        return;
      }

      // Новое лобби: свободное место В ПРЕДЕЛАХ вместимости карты -> авто-посадка
      const maxSeats = mapMaxSeats(room);
      const usedIds = [
        ...room.players.map(p => p.id),
        ...room.lobbyBots.map(b => b.id)
      ];
      let newId = null;
      for (let id = 1; id <= maxSeats; id++) {
        if (!usedIds.includes(id)) { newId = id; break; }
      }

      if (newId !== null) {
        room.players.push({ ws, id: newId, name, ready: false, hasState: false });
        ws.roomCode = room.code;
        ws.playerId = newId;
        const seatToken = issueSeatToken(room, newId);
        sendTo(ws, { type: "roomJoined", roomCode: room.code, playerId: newId, mapId: room.mapId, seatToken });
        sendRoomUpdate(room);
        console.log(`Игрок ${newId} зашёл в комнату ${room.code}`);
        return;
      }

      // Мест нет: наблюдатель (лимит MAX_SPECTATORS)
      if ((room.spectators || []).length >= MAX_SPECTATORS) {
        sendTo(ws, { type: "error", code: "spectatorsFull" });
        return;
      }

      const spectatorId = room.nextSpectatorId++;
      room.spectators.push({ ws, id: spectatorId, name });
      ws.roomCode = room.code;
      ws.spectatorId = spectatorId;
      sendTo(ws, { type: "roomJoined", roomCode: room.code, playerId: null, spectatorId, mapId: room.mapId });
      sendRoomUpdate(room);

      // Хосту — только информационное сообщение, без кнопок
      const host = room.players.find(p => p.id === 1);
      sendTo(host && host.ws, { type: "spectatorJoined", spectatorId, name });
      console.log(`Наблюдатель ${spectatorId} (${name}) в комнате ${room.code}`);
      return;
    }

    // ---------- Готовность / карта ----------
    if (message.type === "setReady") {
      const room = getRoom(ws);
      if (!room || room.resumeLobby) return;
      const player = room.players.find(p => p.ws === ws);
      if (!player) return;
      player.ready = !!message.ready;
      sendRoomUpdate(room);
      return;
    }

    if (message.type === "setMap") {
      const room = getRoom(ws);
      if (!room || room.phase !== "lobby" || ws.playerId !== 1) return;
      if (room.resumeLobby || room.saveData) return;
      room.mapId = String(message.mapId || "classic").slice(0, 32);

      // Смена карты на меньшую вместимость: срезаем лишние места
      const maxSeats = mapMaxSeats(room);
      room.lobbyBots = room.lobbyBots.filter(b => b.id <= maxSeats);
      const excess = room.players.filter(p => p.id !== 1 && p.id > maxSeats);
      for (const p of excess) {
        const spectatorId = room.nextSpectatorId++;
        room.spectators.push({ ws: p.ws, id: spectatorId, name: p.name });
        delete room.seatTokens[p.id];
        p.ws.playerId = null;
        p.ws.spectatorId = spectatorId;
        sendTo(p.ws, { type: "roomJoined", roomCode: p.ws.roomCode, playerId: null, spectatorId, mapId: room.mapId });
      }
      room.players = room.players.filter(p => p.id === 1 || p.id <= maxSeats);

      sendRoomUpdate(room);
      return;
    }

    // ---------- Рассадка в лобби возврата ----------
    if (message.type === "setSeat") {
      const room = getRoom(ws);
      if (!room || !room.resumeLobby || ws.playerId !== 1) return;
      const seatId = message.seatId;
      const kind = message.kind;
      if (!room.seatDraft[seatId] || seatId === 1) return;
      if (kind !== "human" && kind !== "passive" && kind !== "eliminate" && kind !== "bot") return;

      const guestId = kind === "human" ? message.guestId : null;
      const personality = message.personality === "aggressive" ? "aggressive" : "balanced";
      if (guestId !== null) {
        for (const key of Object.keys(room.seatDraft)) {
          const d = room.seatDraft[key];
          if (d.guestId === guestId && Number(key) !== seatId) { d.kind = "passive"; d.guestId = null; }
        }
      }
      room.seatDraft[seatId] = kind === "bot"
        ? { kind: "bot", personality, guestId: null }
        : { kind, guestId };
      sendRoomUpdate(room);
      return;
    }

    // ---------- Старт обычной игры ----------
    if (message.type === "startGame") {
      const room = getRoom(ws);
      if (!room || room.resumeLobby) return;
      if (ws.playerId !== 1) return;

      normalizeLobbyColors(room);
      const seats = [
        ...room.players.map(p => ({
          id: p.id,
          kind: "human",
          team: room.lobbyTeams[p.id] || p.id,
          color: lobbyColor(room, p.id)
        })),
        ...room.lobbyBots.map(b => ({
          id: b.id,
          kind: "bot",
          personality: b.personality,
          team: room.lobbyTeams[b.id] || b.id,
          color: lobbyColor(room, b.id)
        }))
      ];

      const mapDef = getMapById(room.mapId);
      const maxSeats = mapMaxSeats(room);

      if (seats.length < 2 || seats.length > maxSeats) return;
      if (!mapDef.players.includes(seats.length)) return;
      if (seats.some(s => s.id > maxSeats)) return;
      if (!room.players.every(p => p.ready)) return;

      const uniq = new Set(seats.map(s => s.id));
      if (uniq.size !== seats.length) {
        console.error(`Старт отклонён: дубли мест в комнате ${ws.roomCode}`);
        sendTo(ws, { type: "error", code: "roomFull" });
        return;
      }

      room.phase = "game";
      room.turn = 1;
      room.seats = seats;

      const teams = Object.fromEntries(seats.map(seat => [seat.id, seat.team]));
      const colors = Object.fromEntries(seats.map(seat => [seat.id, seat.color]));
      initGame(null, null, { mapId: room.mapId, seats: seats.map(s => s.id), teams, colors });
      state.seatKinds = {};
      for (const seat of seats) state.seatKinds[seat.id] = seat.kind;
      saveMirror(room);
      initRelations(room);

      for (const player of room.players) player.hasState = true;

      broadcastToRoom(room, {
        type: "gameStart",
        mapId: room.mapId,
        seats: seats.slice(),
        eliminated: [],
        turn: 1,
        relations: room.relations
      });
      sendTurnChecksum(room);
      armTurnDriver(room);
      console.log(`Игра началась в комнате ${ws.roomCode}: ` + seats.map(s => `${s.id}:${s.kind}`).join(", "));
      return;
    }

    // ---------- Старт возобновлённой игры ----------
    if (message.type === "startResumeGame") {
      const room = getRoom(ws);
      if (!room || !room.resumeLobby || ws.playerId !== 1) return;

      normalizeLobbyColors(room);
      const eliminated = [];
      const seats = [];
      const players = [];
      const savedIds = room.saveData.players.map(p => p.id).sort((a, b) => a - b);

      for (const seatId of savedIds) {
        const draft = room.seatDraft[seatId] || { kind: "passive" };
        const savedSeat = room.saveData.players.find(p => p.id === seatId);
        if (draft.kind === "eliminate") {
          eliminated.push(seatId);
          room.eliminatedSeats.add(seatId);
          continue;
        }
        seats.push({
          id: seatId,
          kind: draft.kind,
          personality: draft.personality || null,
          team: savedSeat?.team || room.saveData.state.teams?.[seatId] || seatId,
          color: lobbyColor(room, seatId),
          substitute: false
        });
        if (draft.kind === "human") {
          if (seatId === 1) {
            players.push(room.players.find(p => p.id === 1));
          } else {
            const guest = (room.guests || []).find(g => g.guestId === draft.guestId);
            if (guest) {
              players.push({ ws: guest.ws, id: seatId, name: guest.name, ready: true, hasState: false });
            } else {
              seats[seats.length - 1].kind = "passive";
              seats[seats.length - 1].personality = null;
            }
          }
        }
      }
      if (players.length === 0) return;

      const seatedGuestIds = new Set(
        Object.values(room.seatDraft).filter(d => d.kind === "human" && d.guestId !== null).map(d => d.guestId)
      );
      for (const guest of room.guests || []) {
        if (!seatedGuestIds.has(guest.guestId)) {
          sendTo(guest.ws, { type: "resumeStartedWithoutYou" });
          guest.ws.roomCode = null;
          guest.ws.guestId = null;
        }
      }

      room.players = players;
      room.guests = [];
      room.seats = seats;
      room.resumeLobby = false;
      room.phase = "game";

      for (const player of players) {
        player.ws.playerId = player.id;
        player.ws.roomCode = ws.roomCode;
        player.ws.guestId = null;
        const seatToken = room.seatTokens[player.id] || issueSeatToken(room, player.id);
        sendTo(player.ws, { type: "roomJoined", roomCode: ws.roomCode, playerId: player.id, mapId: room.mapId, seatToken });
      }

      let turn = room.saveData.turn;
      if (!seats.some(s => s.id === turn)) turn = nextSeat(room, turn);
      room.turn = turn;

      room.mirror = room.saveData.state;
      loadMirror(room);
      state.teams = Object.fromEntries(seats.map(seat => [seat.id, seat.team]));
      state.playerColors = Object.fromEntries(seats.map(seat => [seat.id, seat.color]));
      for (const id of eliminated) eliminatePlayer(id, id === state.currentPlayer ? turn : null);
      state.seatKinds = {};
      for (const seat of seats) state.seatKinds[seat.id] = seat.kind;
      saveMirror(room);
      normalizeRelations(room);

      console.log(
        `Реестр мест комнаты ${ws.roomCode}: ` + seats.map(s => `${s.id}:${s.kind}`).join(", ") +
        ` | устранены: [${eliminated.join(", ")}] | ход: ${turn}`
      );

      broadcastToRoom(room, {
        type: "gameStart",
        mapId: room.mapId,
        seats: seats.slice(),
        eliminated,
        turn,
        resume: true,
        relations: room.relations
      });
      for (const player of players) {
        sendTo(player.ws, {
          type: "fullState",
          roomCode: ws.roomCode,
          playerId: player.id,
          state: room.mirror
        });
      }
      for (const spec of room.spectators || []) {
        sendTo(spec.ws, {
          type: "fullState",
          roomCode: ws.roomCode,
          playerId: null,
          state: room.mirror
        });
      }
      sendTurnChecksum(room);

      for (const player of players) player.hasState = true;
      armTurnDriver(room);
      console.log(`Возобновлённая игра стартовала в комнате ${ws.roomCode}`);
      return;
    }

    // ---------- Возврат владельца пассив-места ----------
    if (message.type === "acceptGuest") {
      const room = getRoom(ws);
      if (!room || room.phase !== "game" || ws.playerId !== 1) return;
      const guest = (room.guests || []).find(g => g.guestId === message.guestId);
      const seat = (room.seats || []).find(s => s.id === message.seatId && s.kind === "passive");
      if (!guest || !seat) return;

      seat.kind = "human";
      seat.personality = null;
      room.guests = room.guests.filter(g => g !== guest);
      room.players.push({ ws: guest.ws, id: seat.id, name: guest.name, ready: true, hasState: false });
      guest.ws.roomCode = ws.roomCode;
      guest.ws.playerId = seat.id;
      guest.ws.guestId = null;
      const seatToken = issueSeatToken(room, seat.id);

      sendTo(guest.ws, { type: "roomJoined", roomCode: ws.roomCode, playerId: seat.id, mapId: room.mapId, seatToken });
      broadcastToRoom(room, { type: "playerReturned", playerId: seat.id, seats: room.seats.slice() });

      if (room.mirror) { loadMirror(room); state.seatKinds[seat.id] = "human"; saveMirror(room); }
      if (room.relations && !room.relations[seat.id]) room.relations[seat.id] = {};

      restorePlayerState(room, room.players.find(p => p.ws === guest.ws));
      if (room.turn === seat.id) armTurnDriver(room);
      sendRelations(room);
      return;
    }

    if (message.type === "denyGuest") {
      const room = getRoom(ws);
      if (!room || ws.playerId !== 1) return;
      const guest = (room.guests || []).find(g => g.guestId === message.guestId);
      if (!guest) return;
      sendTo(guest.ws, { type: "guestRequestDenied" });
      room.guests = room.guests.filter(g => g !== guest);
      guest.ws.roomCode = null;
      guest.ws.guestId = null;
      return;
    }

    // ---------- Выход ----------
    if (message.type === "leaveRoom") {
      const code = ws.roomCode;
      const room = getRoom(ws);
      if (!room) return;
      const playerId = ws.playerId;
      ws.roomCode = null;
      ws.playerId = null;

      if (ws.spectatorId !== null && playerId === null) {
        room.spectators = (room.spectators || []).filter(s => s.ws !== ws);
        ws.spectatorId = null;
        sendRoomUpdate(room);
        return;
      }

      if (ws.guestId !== null && playerId === null) {
        releaseGuestSeat(room, ws.guestId);
        room.guests = (room.guests || []).filter(g => g.ws !== ws);
        ws.guestId = null;
        sendRoomUpdate(room);
        return;
      }

      if (room.phase === "lobby") {
        if (playerId !== null) delete room.seatTokens[playerId];
        room.players = room.players.filter(p => p.ws !== ws);
        if (playerId === 1) {
          for (const player of room.players) sendTo(player.ws, { type: "roomClosed", code: "hostLeft" });
          for (const guest of room.guests || []) sendTo(guest.ws, { type: "roomClosed", code: "hostLeft" });
          for (const spec of room.spectators || []) sendTo(spec.ws, { type: "roomClosed", code: "hostLeft" });
          closeRoom(room, code, false);
          console.log(`Комната ${code} закрыта: хост вышел`);
        } else {
          sendRoomUpdate(room);
          if (room.players.length === 0 && (room.guests || []).length === 0 && (room.spectators || []).length === 0) {
            closeRoom(room, code, false);
          }
        }
      } else {
        if (room.players.length === 1 && room.players.some(p => p.ws === ws)) {
          sendTo(ws, { type: "gameGone", roomCode: code });
        }
        substituteSeatWithBot(room, code, playerId);
        delete room.seatTokens[playerId];
      }
      return;
    }

    // ---------- Rejoin ----------
    if (message.type === "rejoinRoom") {
      const requestedCode = safeCode(message.roomCode);
      const code = requestedCode ? resolveRoomCode(requestedCode) : null;
      const room = code ? rooms.get(code) : null;
      if (
        !room || room.phase !== "game" ||
        (room.mirror && room.mirror.gameOver)
      ) {
        sendTo(ws, { type: "gameGone", roomCode: requestedCode });
        return;
      }

      if (message.build !== BUILD) {
        sendTo(ws, { type: "error", code: "clientOutdated" });
        return;
      }

      const returned = returnPlayer(
        room, ws, message.playerId, "Игрок", requestedCode, message.seatToken
      );
      if (returned === "unauthorized") {
        sendTo(ws, { type: "error", code: "rejoinUnauthorized", roomCode: requestedCode });
      } else if (!returned) {
        sendTo(ws, { type: "gameGone", roomCode: requestedCode });
      }
      return;
    }

    // ---------- Запрос ресинка из зеркала (несовпадение контрольной суммы) ----------
    if (message.type === "resyncRequest") {
      const room = getRoom(ws);
      if (!room || room.phase !== "game" || !room.mirror) return;

      loadMirror(room);
      const mirrorSum = computeChecksum(state);
      console.log(
        `[sync] место ${ws.playerId} запросило ресинк: local=${message.local || "?"}, mirror=${mirrorSum}`
      );
      sendTo(ws, {
        type: "fullState",
        roomCode: ws.roomCode,
        playerId: ws.playerId,
        state: room.mirror,
        turnRemaining: getTurnRemaining(room)
      });
      return;
    }

    // ---------- Боевое устранение (с серверной валидацией) ----------
    if (message.type === "reportElimination") {
      const room = getRoom(ws);
      if (!room || room.phase !== "game") return;
      const playerId = message.playerId;
      const seat = (room.seats || []).find(s => s.id === playerId);
      if (!seat) return;

      loadMirror(room);
      const hasUnits = state.units.some(u => u.owner === playerId);
      let hasTerritory = false;
      for (const owner of state.owners.values()) {
        if (owner === playerId) { hasTerritory = true; break; }
      }
      saveMirror(room);

      if (hasUnits || hasTerritory) return;
      eliminateSeat(room, ws.roomCode, playerId);
      return;
    }

    // ---------- Игровые действия ----------
    if (message.type === "gameAction") {
      const room = getRoom(ws);
      if (!room || room.phase !== "game" || !room.mirror || room.mirror.gameOver) return;
      if (ws.playerId !== room.turn || seatKind(room, ws.playerId) !== "human") return;

      const action = message.action;
      if (!action || typeof action !== "object" || !GAME_ACTION_KINDS.has(action.kind)) return;

      const slot = room.players.find(p => p.ws === ws);
      if (!slot) return;

      const result = applyActionWithRelations(room, action, ws.playerId);
      if (!result.success) {
        restorePlayerState(room, slot);
        return;
      }
      slot.hasState = true;
      if (action.kind === "endTurn") action.next = room.mirror.currentPlayer;

      const text = JSON.stringify({ type: "gameAction", action });
      for (const player of room.players) {
        if (player.ws === ws || !player.ws) continue;
        try {
          if (player.ws.readyState === 1) player.ws.send(text);
        } catch (error) {
          console.error("Не удалось переслать действие:", error.message);
        }
      }
      for (const spec of room.spectators || []) {
        try {
          if (spec.ws && spec.ws.readyState === 1) spec.ws.send(text);
        } catch (error) {
          console.error("Не удалось переслать действие наблюдателю:", error.message);
        }
      }

      if (action.kind === "endTurn") {
        room.turn = room.mirror.currentPlayer;
        sendRelations(room);
        sendTurnChecksum(room);
      }
      broadcastGameOver(room);
      if (action.kind === "endTurn") armTurnDriver(room);
      return;
    }

    // ---------- Контрольная сумма хода: клиент сверяет локальное состояние ----------
    // (сообщение приходит только от сервера; обработка на клиенте в main.js)
    } catch (error) {
      console.error("Ошибка обработки сообщения игрока:", (error && error.stack) || error);
    }
  });

  // ---------- Отключение ----------
  ws.on("close", () => {
    console.log("Игрок отключился");
    const code = ws.roomCode;
    const playerId = ws.playerId;
    const guestId = ws.guestId;
    const spectatorId = ws.spectatorId;
    ws.roomCode = null;
    ws.playerId = null;
    ws.guestId = null;
    ws.spectatorId = null;
    if (!code) return;
    const room = rooms.get(resolveRoomCode(code));
    if (!room) return;

    if (spectatorId !== null && playerId === null) {
      room.spectators = (room.spectators || []).filter(s => s.id !== spectatorId);
      sendRoomUpdate(room);
      return;
    }

    if (guestId !== null && playerId === null) {
      releaseGuestSeat(room, guestId);
      room.guests = (room.guests || []).filter(g => g.guestId !== guestId);
      sendRoomUpdate(room);
      return;
    }

    if (room.phase !== "game") {
      const leaving = room.players.find(player => player.ws === ws);
      if (!leaving) return;
      room.players = room.players.filter(player => player !== leaving);
      delete room.seatTokens[leaving.id];

      if (leaving.id === 1) {
        for (const player of room.players) sendTo(player.ws, { type: "roomClosed", code: "hostLeft" });
        for (const guest of room.guests || []) sendTo(guest.ws, { type: "roomClosed", code: "hostLeft" });
        for (const spec of room.spectators || []) sendTo(spec.ws, { type: "roomClosed", code: "hostLeft" });
        closeRoom(room, room.code, false);
        console.log(`Комната ${room.code} закрыта из-за отключения хоста`);
        return;
      }

      sendRoomUpdate(room);
      if (room.players.length === 0 && (room.guests || []).length === 0 && (room.spectators || []).length === 0) {
        closeRoom(room, room.code, false);
      }
      return;
    }

    const slot = room.players.find(p => p.id === playerId);
    if (!slot || slot.ws !== ws) return;
    slot.disconnected = true;
    slot.ws = null;
    slot.hasState = false;
    if (room.turn === playerId && room.turnDeadline) {
      room.turnRemaining = Math.max(0, room.turnDeadline - Date.now());
      room.turnDeadline = null;
      clearTimeout(room.autoTimer);
      room.autoTimer = null;
    }
    broadcastToRoom(room, {
      type: "opponentDisconnected",
      playerId,
      waitUntil: Date.now() + RECONNECT_GRACE_MS
    });
    clearTimeout(slot.disconnectTimer);
    slot.disconnectTimer = setTimeout(() => {
      const currentCode = resolveRoomCode(code);
      const current = rooms.get(currentCode);
      if (!current) return;
      expireDisconnect(current, currentCode, playerId);
    }, RECONNECT_GRACE_MS);
  });
});

// Последняя страховка: необработанное исключение логируем, но не роняем процесс
process.on("uncaughtException", (error) => {
  console.error("Необработанное исключение:", (error && error.stack) || error);
});