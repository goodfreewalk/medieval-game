import {
  onNetworkMessage,
  sendMessage,
  saveGameSession,
  saveSeatSession,
  clearGameSession
} from "./network.js";
import { t } from "./i18n.js";
import { MAPS, getMapById } from "./maps.js";
import { BUILD } from "./build.js";
import { COLOR_CHOICES, getPlayerColor, getPlayerColorId } from "./units.js";

// ---------- Локальное состояние лобби ----------

let myPlayerId = null;
let myRoomCode = null;
let myGuestId = null;
let mySpectatorId = null;
let mySeatToken = null;
let myHostId = 1;
let isHost = false;
let resumeLobby = false;
let myReady = false;
let lastUpdate = null;
let onGameStartCb = null;
let lobbyStatusTimer = null;

const pendingSpectatorCards = new Map();

const RESUME_KEY = "resumeCards";
const MAX_SAVED_CARDS = 64;

const PREVIEW_COLORS = {
  ".": "#7bb546",
  F: "#4e8f3a",
  H: "#b0a06a",
  W: "#3d85c8",
  M: "#8d8d8d",
  C: "#e8e8f0",
  V: "#e8e8f0",
  1: "#4a90d9", 2: "#e5484d", 3: "#46a758", 4: "#e8a33d",
  a: "#4a90d9", b: "#e5484d", c: "#46a758", d: "#e8a33d"
};

function el(id) {
  return document.getElementById(id);
}

function isSpectator() {
  return mySpectatorId !== null && myPlayerId === null;
}

// ---------- Карточки резюма ----------

export function upsertResumeCard(code, playerId, type, data = {}) {
  if (!code || (type !== "active" && type !== "saved")) return;
  const cards = readResumeCards();
  const key = `${type}:${code}`;
  cards[key] = { ...cards[key], ...data, code, playerId, type, at: Date.now() };
  localStorage.setItem(RESUME_KEY, JSON.stringify(cards));
  renderResumeCards();
}

export function removeResumeCard(code, type = null) {
  const cards = readResumeCards();
  if (type) delete cards[`${type}:${code}`];
  else {
    delete cards[`active:${code}`];
    delete cards[`saved:${code}`];
  }
  localStorage.setItem(RESUME_KEY, JSON.stringify(cards));
  renderResumeCards();
}

function moveResumeCard(oldCode, newCode) {
  if (!oldCode || !newCode || oldCode === newCode) return;
  const cards = readResumeCards();
  const card = cards[`active:${oldCode}`];
  if (!card) return;
  delete cards[`active:${oldCode}`];
  cards[`active:${newCode}`] = { ...card, code: newCode, at: Date.now() };
  localStorage.setItem(RESUME_KEY, JSON.stringify(cards));
  renderResumeCards();
}

function readResumeCards() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(RESUME_KEY)) || {};
  } catch {
    return {};
  }

  const cards = {};
  let migrated = false;
  for (const [key, card] of Object.entries(stored)) {
    if (!card || !card.code) continue;
    const type = card.type === "active" || card.type === "saved"
      ? card.type
      : card.token ? "saved" : "active";
    const normalizedKey = `${type}:${card.code}`;
    cards[normalizedKey] = { ...card, type };
    if (key !== normalizedKey || card.type !== type) migrated = true;
  }

  const savedCards = Object.values(cards)
    .filter(card => card.type === "saved")
    .sort((a, b) => (b.savedAt || b.at || 0) - (a.savedAt || a.at || 0));
  for (const card of savedCards.slice(MAX_SAVED_CARDS)) {
    delete cards[`saved:${card.code}`];
    migrated = true;
  }

  if (migrated) {
    try { localStorage.setItem(RESUME_KEY, JSON.stringify(cards)); } catch {}
  }
  return cards;
}

function renderResumeCards() {
  const box = el("resumeCards");
  if (!box) return;
  box.innerHTML = "";

  const allCards = Object.values(readResumeCards());
  for (const type of ["active", "saved"]) {
    const cards = allCards
      .filter(card => card.type === type)
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    if (cards.length === 0) continue;

    const title = document.createElement("div");
    title.className = "resumeGroupTitle";
    title.textContent = t(type === "active" ? "activeGamesTitle" : "resumeCardsTitle");
    box.appendChild(title);

    for (const card of cards) {
      const row = document.createElement("div");
      row.className = "resumeCard";

      const btn = document.createElement("button");
      btn.className = "resumeCardButton";
      btn.dataset.type = type;
      btn.dataset.code = card.code;
      const label = document.createElement("span");
      const isSaveHost = type === "saved" &&
        !!card.token &&
        (card.hostId ? card.playerId === card.hostId : card.playerId === 1);
      const labelKey = type === "active"
        ? card.spectator ? "resumeSpectatorCard" : "resumeActiveCard"
        : isSaveHost
          ? "resumeHostCard"
          : card.playerToken
            ? "resumeSavedJoin"
            : "resumeWaitingHost";
      label.textContent = `${t(labelKey)}: ${card.code}`;
      btn.appendChild(label);

      const meta = document.createElement("span");
      meta.className = "resumeCardMeta";
      if (type === "saved") {
        const mapDef = getMapById(card.mapId || "classic");
        const date = new Date(card.savedAt || card.at).toLocaleString();
        meta.textContent = `${date} · ${t(mapDef.nameKey)} · ` +
          `${t("turn")}: ${card.turn ?? "?"}`;
      } else {
        const left = card.returnUntil
          ? Math.max(0, Math.ceil((card.returnUntil - Date.now()) / 1000))
          : 0;
        if (card.spectator) {
          meta.textContent = t("eliminatedSpectator");
        } else if (card.returnUntil && left > 0) {
          meta.textContent = t("returnCountdown").replace("{seconds}", left);
        } else if (card.returnUntil) {
          meta.textContent = t("returnPassiveCard");
        } else {
          meta.textContent = t("activeCardMeta");
        }
      }
      btn.appendChild(meta);

      btn.addEventListener("click", () => {
        const name = (el("nickname").value || "").trim() || t("defaultName");
        if (isSaveHost) {
          sendMessage({
            type: "resumeGame",
            roomCode: card.code,
            token: card.token,
            name,
            build: BUILD
          });
        } else {
          sendMessage({
            type: "joinRoom",
            roomCode: card.code,
            preferredSeat: card.playerId,
            resumeSaved: card.type === "saved",
            joinAsSpectator: !!card.spectator,
            seatToken: card.type === "active" ? card.seatToken || null : null,
            saveToken: card.type === "saved" ? card.playerToken || null : null,
            name,
            build: BUILD
          });
        }
      });

      const del = document.createElement("button");
      del.className = "resumeCardDelete";
      del.textContent = "✕";
      del.addEventListener("click", () => removeResumeCard(card.code, card.type));

      row.appendChild(btn);
      row.appendChild(del);
      box.appendChild(row);
    }
  }
}

// ---------- Превью карты ----------

function drawMapPreview(mapId) {
  const canvas = el("mapPreview");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const mapDef = getMapById(mapId);
  const size = mapDef.rows.length;
  const cell = canvas.width / size;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ch = mapDef.rows[y][x];
      ctx.fillStyle = PREVIEW_COLORS[ch] || PREVIEW_COLORS["."];
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }
}

// ---------- Информационные карточки наблюдателей ----------

function addSpectatorInfo(message) {
  const box = el("lobbyRequests");
  if (!box || pendingSpectatorCards.has(message.spectatorId)) return;

  const card = document.createElement("div");
  card.className = "guestRequestCard";

  const title = document.createElement("div");
  title.textContent = `${message.name} — ${t("spectatorJoined")}`;
  card.appendChild(title);

  box.appendChild(card);
  pendingSpectatorCards.set(message.spectatorId, card);
}

function pruneSpectatorCards() {
  const update = lastUpdate || {};
  for (const [id, card] of Array.from(pendingSpectatorCards)) {
    const still = (update.spectators || []).some(s => s.id === id);
    if (!still) {
      card.remove();
      pendingSpectatorCards.delete(id);
    }
  }
}

function clearSpectatorCards() {
  for (const card of pendingSpectatorCards.values()) card.remove();
  pendingSpectatorCards.clear();
}

// ---------- Рендер лобби ----------

function appendTeamControl(li, seatId, update) {
  const team = (update.teams || {})[seatId] || seatId;
  if (isHost) {
    const select = document.createElement("select");
    select.className = "teamSelect";
    for (let id = 1; id <= 4; id++) {
      const option = document.createElement("option");
      option.value = String(id);
      option.textContent = `${t("teamLabel")} ${id}`;
      select.appendChild(option);
    }
    select.value = String(team);
    select.addEventListener("change", () => {
      sendMessage({ type: "setLobbyTeam", seatId, team: Number(select.value) });
    });
    li.appendChild(select);
  } else {
    const span = document.createElement("span");
    span.className = "teamValue";
    span.textContent = `${t("teamLabel")} ${team}`;
    li.appendChild(span);
  }
}

function paintColorControl(control, seatId, colorId) {
  control.style.backgroundColor = getPlayerColor(seatId, { [seatId]: colorId });
  control.style.color = colorId === "yellow" || colorId === "orange"
    ? "#20242d"
    : "#ffffff";
}

function appendColorControl(li, seatId, update, editable) {
  const colorId = getPlayerColorId(seatId, update.colors || {});

  if (!editable) {
    const swatch = document.createElement("span");
    swatch.className = "playerColorSwatch";
    swatch.title = t(COLOR_CHOICES.find(color => color.id === colorId)?.nameKey);
    swatch.setAttribute("aria-label", `${t("colorLabel")}: ${swatch.title}`);
    paintColorControl(swatch, seatId, colorId);
    li.appendChild(swatch);
    return;
  }

  const select = document.createElement("select");
  select.className = "playerColorSelect";
  select.setAttribute("aria-label", t("colorLabel"));

  for (const color of COLOR_CHOICES) {
    const option = document.createElement("option");
    option.value = color.id;
    option.textContent = t(color.nameKey);
    select.appendChild(option);
  }

  select.value = colorId;
  paintColorControl(select, seatId, colorId);
  select.addEventListener("change", () => {
    paintColorControl(select, seatId, select.value);
    sendMessage({ type: "setLobbyColor", seatId, color: select.value });
  });
  li.appendChild(select);
}

function renderLobby() {
  const update = lastUpdate || {};

  el("roomCodeDisplay").textContent = `${t("roomLabel")}: ${myRoomCode || ""}`;

  const mapDef = getMapById(update.mapId || "classic");
  const maxSeats = Math.min(4, mapDef.players[mapDef.players.length - 1]);

  const list = el("playerList");
  list.innerHTML = "";

  if (resumeLobby) {
    renderSeatDraft(update);
  } else {
    // Места карты: человек / селект хоста / бот / пусто
    for (let seatId = 1; seatId <= maxSeats; seatId++) {
      const human = (update.players || []).find(p => p.id === seatId);
      const bot = (update.bots || []).find(b => b.id === seatId);
      const li = document.createElement("li");

      const label = document.createElement("span");
      label.textContent = `${t("seatLabel")} ${seatId}: `;
      li.appendChild(label);

      if (human && (!isHost || seatId === 1)) {
        const span = document.createElement("span");
        const mark = human.id === myPlayerId ? ` ${t("you")}` : "";
        span.textContent = `${human.name}${mark} — ` +
          (human.ready ? t("readyMark") : t("notReadyMark"));
        li.appendChild(span);
      } else if (isHost) {
        const select = document.createElement("select");

        const opts = [];
        if (human) {
          opts.push({
            value: `human:${human.id}`,
            text: `${human.name} — ${human.ready ? t("readyMark") : t("notReadyMark")}`
          });
        }
        opts.push({ value: "none", text: t("seatNone") });
        opts.push({ value: "bot:balanced", text: t("botBalanced") });
        opts.push({ value: "bot:aggressive", text: t("botAggressive") });
        for (const spec of update.spectators || []) {
          opts.push({
            value: `spectator:${spec.id}`,
            text: `${t("spectator")}: ${spec.name}`
          });
        }

        for (const o of opts) {
          const op = document.createElement("option");
          op.value = o.value;
          op.textContent = o.text;
          select.appendChild(op);
        }

        select.value = human
          ? `human:${human.id}`
          : bot ? `bot:${bot.personality || "balanced"}` : "none";

        select.addEventListener("change", () => {
          const [kind, arg] = select.value.split(":");
          if (kind === "human") return;
          sendMessage({
            type: "setLobbySeat",
            seatId,
            kind,
            personality: kind === "bot" ? arg : null,
            spectatorId: kind === "spectator" ? Number(arg) : null
          });
        });

        li.appendChild(select);
      } else if (bot) {
        const span = document.createElement("span");
        span.textContent = bot.personality === "aggressive"
          ? t("botAggressive")
          : t("botBalanced");
        li.appendChild(span);
      } else {
        const span = document.createElement("span");
        span.textContent = t("seatNone");
        li.appendChild(span);
      }

      appendTeamControl(li, seatId, update);
      if (human || bot) {
        const editable = human ? human.id === myPlayerId : isHost;
        appendColorControl(li, seatId, update, editable);
      }
      list.appendChild(li);
    }

    // Наблюдатели отдельным списком
    for (const spec of update.spectators || []) {
      const li = document.createElement("li");
      const mark = spec.id === mySpectatorId ? ` ${t("you")}` : "";
      li.textContent = `${t("spectator")}: ${spec.name}${mark}`;
      list.appendChild(li);
    }
  }

  pruneSpectatorCards();

  // Карта
  const mapSelect = el("mapSelect");
  if (mapSelect && mapSelect.dataset.filled !== "1") {
    mapSelect.innerHTML = "";
    for (const map of MAPS) {
      const option = document.createElement("option");
      option.value = map.id;
      option.textContent = `${t(map.nameKey)} (${map.rows.length}×${map.rows.length})`;
      mapSelect.appendChild(option);
    }
    mapSelect.dataset.filled = "1";
    mapSelect.addEventListener("change", () => {
      sendMessage({ type: "setMap", mapId: mapSelect.value });
    });
  }
  if (mapSelect) mapSelect.value = update.mapId || "classic";
  mapSelect.disabled = !isHost || resumeLobby;

  el("mapInfo").textContent =
    `${t(mapDef.nameKey)} · ${t("playersLabel")}: ${mapDef.players.join(", ")}`;
  drawMapPreview(mapDef.id);

  // Готовность / старт / наблюдатель
  const readyBtn = el("readyBtn");
  const startBtn = el("startBtn");

  if (isSpectator()) {
    readyBtn.style.display = "none";
    startBtn.style.display = "none";
    el("lobbyStatus").textContent = t("spectatorHint");
    return;
  }

  el("lobbyStatus").textContent = "";

  if (resumeLobby) {
    readyBtn.style.display = "none";
    startBtn.style.display = isHost ? "" : "none";
    startBtn.disabled = !isHost;
    return;
  }

  readyBtn.style.display = "";
  startBtn.style.display = isHost ? "" : "none";
  readyBtn.textContent = myReady ? t("ready") : t("notReady");
  readyBtn.classList.toggle("readyOn", myReady);

  const seatsCount = (update.players || []).length + (update.bots || []).length;
  startBtn.disabled = !isHost || !mapDef.players.includes(seatsCount);
}

function renderSeatDraft(update) {
  const list = el("playerList");
  const draft = update.seatDraft || {};
  const guests = update.guests || [];

  for (const key of Object.keys(draft).sort((a, b) => Number(a) - Number(b))) {
    const seatId = Number(key);
    const d = draft[key];
    const li = document.createElement("li");

    const label = document.createElement("span");
    label.textContent = `${t("seatLabel")} ${seatId}: `;
    li.appendChild(label);

    if (!isHost) {
      const kindText = d.reserved
        ? t("seatReserved")
        : d.kind === "bot"
          ? t("seatBot")
          : d.kind === "passive"
            ? t("seatPassive")
            : d.kind === "eliminate"
              ? t("seatEliminate")
              : t("seatHuman");
      const span = document.createElement("span");
      span.textContent = kindText;
      li.appendChild(span);
      if (d.kind !== "eliminate") {
        appendColorControl(li, seatId, update, seatId === myPlayerId);
      }
      list.appendChild(li);
      continue;
    }

    const select = document.createElement("select");

    const options = [
      { value: "passive", text: t("seatPassive") },
      { value: "bot:balanced", text: t("botBalanced") },
      { value: "bot:aggressive", text: t("botAggressive") },
      { value: "eliminate", text: t("seatEliminate") }
    ];
    for (const guest of guests) {
      options.push({ value: `human:${guest.guestId}`, text: guest.name });
    }

    for (const opt of options) {
      const option = document.createElement("option");
      option.value = opt.value;
      option.textContent = opt.text;
      select.appendChild(option);
    }

    if (d.reserved) {
      const option = document.createElement("option");
      option.value = "reserved";
      option.textContent = t("seatReserved");
      option.disabled = true;
      select.appendChild(option);
    }

    const current = d.reserved
      ? "reserved"
      : d.kind === "bot"
        ? `bot:${d.personality || "balanced"}`
        : d.kind === "human"
          ? `human:${d.guestId}`
          : d.kind;
    select.value = current;

    select.addEventListener("change", () => {
      const [kind, arg] = select.value.split(":");
      sendMessage({
        type: "setSeat",
        seatId,
        kind,
        guestId: kind === "human" ? Number(arg) : null,
        personality: kind === "bot" ? arg : null
      });
    });

    li.appendChild(select);
    if (d.kind !== "eliminate") {
      appendColorControl(li, seatId, update, d.kind === "bot");
    }
    list.appendChild(li);
  }
}

// ---------- Сеть ----------

function handleMessage(message) {
  if (message.type === "roomCreated") {
    myRoomCode = message.roomCode;
    myPlayerId = message.playerId;
    myGuestId = null;
    mySpectatorId = null;
    mySeatToken = message.seatToken || null;
    saveSeatSession(myRoomCode, myPlayerId, mySeatToken);
    myHostId = message.hostId || message.playerId || 1;
    isHost = true;
    resumeLobby = false;
    myReady = false;
    showLobby();
    return;
  }

  if (message.type === "roomJoined") {
    myRoomCode = message.roomCode;
    myPlayerId = message.playerId;
    myGuestId = message.guestId || null;
    mySpectatorId = message.spectatorId || null;
    mySeatToken = message.seatToken || null;
    saveSeatSession(myRoomCode, myPlayerId, mySeatToken);
    myHostId = message.hostId || 1;
    isHost = message.playerId !== null && message.playerId === myHostId;
    resumeLobby = !!message.resumeLobby;
    myReady = !!message.resumeLobby;
    showLobby();
    return;
  }

  if (message.type === "rejoinOk") {
    myRoomCode = message.roomCode;
    myPlayerId = message.playerId;
    myGuestId = null;
    mySpectatorId = null;
    mySeatToken = message.seatToken || null;
    saveSeatSession(myRoomCode, myPlayerId, mySeatToken);
    myHostId = message.hostId || 1;
    isHost = message.playerId === myHostId;
    resumeLobby = false;
    myReady = true;
    return;
  }

  if (message.type === "roomMigrated") {
    moveResumeCard(message.previousCode, message.roomCode);
    myRoomCode = message.roomCode;
    if (myPlayerId) {
      saveSeatSession(myRoomCode, myPlayerId, mySeatToken);
      saveGameSession(myRoomCode, myPlayerId);
    }
    return;
  }

  if (message.type === "roomUpdate") {
    lastUpdate = message;
    if (message.hostId) {
      myHostId = message.hostId;
      isHost = myPlayerId !== null && myPlayerId === myHostId;
    }
    renderLobby();
    return;
  }

  if (message.type === "hostChanged") {
    myHostId = message.hostId || 1;
    isHost = myPlayerId !== null && myPlayerId === myHostId;
    if (lastUpdate) lastUpdate.hostId = myHostId;
    renderLobby();
    return;
  }

  if (message.type === "spectatorJoined") {
    if (isHost) addSpectatorInfo(message);
    return;
  }

  if (message.type === "waitingApproval") {
    el("lobbyStatus").textContent = t("waitingApproval");
    return;
  }

  if (message.type === "returnPending") {
    if (!el("menuScreen").classList.contains("hidden")) {
      el("menuStatus").textContent = t("returnPendingHost").replace(
        "{seconds}",
        Math.ceil((message.deadline - Date.now()) / 1000)
      );
    }
    return;
  }

  if (message.type === "returnDenied") {
    if (!el("menuScreen").classList.contains("hidden")) {
      el("menuStatus").textContent = message.blocked
        ? t("returnBlockedNotice")
        : t("returnDeniedNotice").replace("{count}", message.attemptsLeft);
    }
    return;
  }

  if (message.type === "returnApproved") {
    return;
  }

  if (message.type === "guestRequestDenied") {
    backToMenu(t("guestDenied"));
    return;
  }

  if (message.type === "resumeStartedWithoutYou") {
    backToMenu(t("startedWithoutYou"));
    return;
  }

  if (message.type === "roomClosed") {
    backToMenu(message.code === "hostLeft" ? t("hostLeft") : t("roomClosed"));
    return;
  }

  if (message.type === "error") {
    if (message.code === "rejoinUnauthorized") {
      if (message.roomCode) removeResumeCard(message.roomCode, "active");
      clearGameSession();
      mySeatToken = null;
    }
    if (
      (message.code === "roomNotFound" || message.code === "resumeNotOpened" ||
        message.code === "spectatorsFull") && message.roomCode
    ) {
      removeResumeCard(message.roomCode, "active");
    }
    if (message.code === "roomFull" && message.roomCode) {
      removeResumeCard(message.roomCode, "active");
    }
    if (message.code === "returnBlocked" && message.roomCode) {
      removeResumeCard(message.roomCode, "active");
    }
    const text = t(message.code) || message.code;
    const menuVisible = !el("menuScreen").classList.contains("hidden");
    if (menuVisible) el("menuStatus").textContent = text;
    else el("lobbyStatus").textContent = text;
    return;
  }

  if (message.type === "gameStart") {
    clearSpectatorCards();
    if (onGameStartCb) onGameStartCb(message);
    return;
  }
}

export function applyLobbyLanguage() {
  el("menuTitle").textContent = t("menuTitle");
  el("nickname").placeholder = t("nickname");
  el("createRoomBtn").textContent = t("createRoom");
  el("joinRoomBtn").textContent = t("join");
  el("roomCodeInput").placeholder = t("roomCodePlaceholder");
  el("lobbyTitle").textContent = t("lobbyTitle");
  el("playersLabel").textContent = t("playersLabel");
  el("mapLabel").textContent = t("mapLabel");
  el("startBtn").textContent = t("startGame");
  el("leaveRoomBtn").textContent = t("leaveRoom");

  const mapSelect = el("mapSelect");
  for (const option of mapSelect.options) {
    const map = MAPS.find(item => item.id === option.value);
    if (map) option.textContent = `${t(map.nameKey)} (${map.rows.length}×${map.rows.length})`;
  }

  renderResumeCards();
  if (!el("lobbyScreen").classList.contains("hidden")) renderLobby();
}

function showLobby() {
  el("menuScreen").classList.add("hidden");
  el("lobbyScreen").classList.remove("hidden");
  el("gameScreen").classList.add("hidden");
  el("lobbyStatus").textContent = "";
  renderLobby();
}

function backToMenu(text) {
  myPlayerId = null;
  myRoomCode = null;
  myGuestId = null;
  mySpectatorId = null;
  mySeatToken = null;
  clearGameSession();
  isHost = false;
  resumeLobby = false;
  lastUpdate = null;
  clearSpectatorCards();

  el("lobbyScreen").classList.add("hidden");
  el("gameScreen").classList.add("hidden");
  el("menuScreen").classList.remove("hidden");
  if (text) el("menuStatus").textContent = text;
  renderResumeCards();
}

// ---------- Инициализация ----------

export function initLobby(callbacks) {
  onGameStartCb = callbacks.onGameStart;

  el("roomCodeInput").placeholder = t("roomCodePlaceholder");
  onNetworkMessage(handleMessage);

  el("createRoomBtn").addEventListener("click", () => {
    const name = (el("nickname").value || "").trim() || t("defaultName");
    sendMessage({ type: "createRoom", name, build: BUILD });
  });

  el("joinRoomBtn").addEventListener("click", () => {
    const code = (el("roomCodeInput").value || "").trim().toUpperCase();
    const name = (el("nickname").value || "").trim() || t("defaultName");
    if (!code) {
      el("menuStatus").textContent = t("enterCode");
      return;
    }
    sendMessage({ type: "joinRoom", roomCode: code, name, build: BUILD });
  });

  el("readyBtn").addEventListener("click", () => {
    myReady = !myReady;
    sendMessage({ type: "setReady", ready: myReady });
    renderLobby();
  });

  el("startBtn").addEventListener("click", () => {
    if (!resumeLobby) {
      const notReady = (lastUpdate?.players || []).filter(player => !player.ready);
      if (notReady.length > 0) {
        const key = notReady.length === 1 ? "playerNotReadyNotice" : "playersNotReadyNotice";
        const text = t(key).replace("{players}", notReady.map(player => player.name).join(", "));
        el("lobbyStatus").textContent = text;
        clearTimeout(lobbyStatusTimer);
        lobbyStatusTimer = setTimeout(() => {
          if (el("lobbyStatus").textContent === text) el("lobbyStatus").textContent = "";
          lobbyStatusTimer = null;
        }, 4000);
        return;
      }
    }
    sendMessage({ type: resumeLobby ? "startResumeGame" : "startGame" });
  });

  el("leaveRoomBtn").addEventListener("click", () => {
    sendMessage({ type: "leaveRoom" });
    backToMenu("");
  });

  renderResumeCards();
  // Обновляем обратный отсчёт карточек возврата.
  setInterval(() => {
    const cards = readResumeCards();
    if (Object.values(cards).some(card => card.type === "active" && card.returnUntil)) {
      renderResumeCards();
    }
  }, 1000);
  setInterval(() => {
    if (!el("menuScreen").classList.contains("hidden")) renderResumeCards();
  }, 1000);
}

export function restorePlayerIdentity(roomCode, playerId, hostId = null) {
  myRoomCode = roomCode;
  myPlayerId = playerId;
  if (hostId) myHostId = hostId;
  myGuestId = null;
  mySpectatorId = null;
  isHost = playerId === myHostId;
  resumeLobby = false;
  myReady = true;
  saveGameSession(roomCode, playerId);
  upsertResumeCard(roomCode, playerId, "active", {
    seatToken: mySeatToken,
    expiresAt: null
  });
}

export function getMyHostId() {
  return myHostId;
}

export function getMyPlayerId() {
  return myPlayerId;
}

export function getMySeatToken() {
  return mySeatToken;
}

export function getRoomCode() {
  return myRoomCode;
}