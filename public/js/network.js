import { BUILD } from "./build.js";

/**
 * Исходящее сообщение клиент→сервер (поля опциональны по типу).
 * @typedef {Object} ClientMessage
 * @property {string} type
 * @property {string} [roomCode]
 * @property {number|null} [playerId]
 * @property {number|null} [preferredSeat]
 * @property {string} [seatToken]
 * @property {string} [saveToken]
 * @property {string} [token]        токен загрузки сохранения хозяином
 * @property {string} [name]
 * @property {boolean} [resumeSaved]
 * @property {boolean} [joinAsSpectator]
 * @property {string} [build]
 * @property {Object} [action]       { kind, ... } для gameAction
 */

// Адрес сервера: тот же хост + базовый путь страницы (/v1/ или /).
const protocol = location.protocol === "https:" ? "wss:" : "ws:";
const basePath = new URL(".", document.baseURI).pathname;
const SERVER_URL = `${protocol}//${location.host}${basePath}`;

let socket = null;
const messageHandlers = [];
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

// Сессия игры для возврата после обрыва соединения (по вкладка жива)
const GAME_SESSION_KEY = "gameSession";
const SEAT_SESSION_KEY = "seatSession";

export function saveGameSession(roomCode, playerId) {
  try {
    sessionStorage.setItem(
      GAME_SESSION_KEY,
      JSON.stringify({ roomCode, playerId })
    );
  } catch {
    // sessionStorage может быть недоступен — не критично
  }
}

export function clearGameSession() {
  try {
    sessionStorage.removeItem(GAME_SESSION_KEY);
    sessionStorage.removeItem(SEAT_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function saveSeatSession(roomCode, playerId, seatToken) {
  if (!roomCode || !Number.isInteger(playerId) || !seatToken) return;
  try {
    sessionStorage.setItem(
      SEAT_SESSION_KEY,
      JSON.stringify({ roomCode, playerId, seatToken })
    );
  } catch {
    // ignore
  }
}

function getGameSession() {
  try {
    return JSON.parse(sessionStorage.getItem(GAME_SESSION_KEY));
  } catch {
    return null;
  }
}

function getSeatToken(roomCode, playerId) {
  try {
    const session = JSON.parse(sessionStorage.getItem(SEAT_SESSION_KEY));
    return session?.roomCode === roomCode && session?.playerId === playerId
      ? session.seatToken
      : null;
  } catch {
    return null;
  }
}

export function onNetworkMessage(handler) {
  messageHandlers.push(handler);
}

function dispatch(message) {
  for (const handler of messageHandlers) {
    handler(message);
  }
}

function connectToServer() {
  socket = new WebSocket(SERVER_URL);

  socket.onopen = () => {
    console.log("Подключено к серверу");
    reconnectAttempts = 0;

    // Есть сохранённая сессия — пытаемся вернуться в игру
    const session = getGameSession();

    if (session) {
      sendMessage({
        type: "rejoinRoom",
        roomCode: session.roomCode,
        playerId: session.playerId,
        seatToken: getSeatToken(session.roomCode, session.playerId),
        build: BUILD
      });
    }
  };

  socket.onmessage = (event) => {
    let message;

    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    dispatch(message);
  };

  socket.onclose = () => {
    console.log("Соединение закрыто");

    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      reconnectAttempts += 1;
      const delay = Math.min(5000, 500 * reconnectAttempts);
      dispatch({ type: "reconnecting", attempt: reconnectAttempts });
      setTimeout(connectToServer, delay);
    } else {
      dispatch({ type: "connectionLost" });
    }
  };

  socket.onerror = (error) => {
    console.error("Ошибка соединения:", error);
  };
}

export function isNetworkConnected() {
  return !!socket && socket.readyState === WebSocket.OPEN;
}

export function sendMessage(message) {
  if (!isNetworkConnected()) return false;
  socket.send(JSON.stringify(message));
  return true;
}

export function createRoom(name) {
  sendMessage({ type: "createRoom", name, build: BUILD });
}

// preferredSeat — заявка на место (карточка сохранения, возврат владельца)
export function joinRoom(code, name, preferredSeat = null) {
  sendMessage({
    type: "joinRoom",
    roomCode: code,
    name,
    preferredSeat,
    seatToken: getSeatToken(code, preferredSeat),
    build: BUILD
  });
}

export function setReady(ready) {
  sendMessage({ type: "setReady", ready });
}

export function startGame() {
  sendMessage({ type: "startGame" });
}

// Вежливый выход из комнаты/лобби
export function leaveRoom() {
  sendMessage({ type: "leaveRoom" });
}

connectToServer();