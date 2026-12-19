import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { BUILD } from "../../public/js/build.js";
import { initGame, getPlayerGold } from "../../public/js/state.js";
import { applyEndTurn, applyRecruit, applySendGold } from "../../public/js/logic.js";

const root = fileURLToPath(new URL("../../", import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

class Client {
  constructor(url) {
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(url);
    this.open = new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    this.ws.on("message", data => {
      const message = JSON.parse(data.toString());
      const index = this.waiters.findIndex(waiter =>
        waiter.type === message.type && waiter.predicate(message)
      );
      if (index === -1) {
        this.messages.push(message);
        return;
      }
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    });
  }

  static async connect(port) {
    const client = new Client(`ws://127.0.0.1:${port}`);
    await client.open;
    return client;
  }

  send(type, data = {}) {
    this.ws.send(JSON.stringify({ type, build: BUILD, ...data }));
  }

  waitFor(type, predicate = () => true, timeout = 4000) {
    const index = this.messages.findIndex(message =>
      message.type === type && predicate(message)
    );
    if (index !== -1) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { type, predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const position = this.waiters.indexOf(waiter);
        if (position !== -1) this.waiters.splice(position, 1);
        reject(new Error(`Таймаут ${type}; получено: ${JSON.stringify(this.messages)}`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  async close() {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise(resolve => {
      this.ws.once("close", resolve);
      this.ws.close();
    });
  }
}

test("join/start/endTurn/save и авторизованный rejoin", async () => {
  const port = await freePort();
  const saves = await fs.mkdtemp(path.join(os.tmpdir(), "medieval-smoke-"));
  const server = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), SAVES_DIR: saves },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  server.stdout.on("data", data => { serverLog += data.toString(); });
  server.stderr.on("data", data => { serverLog += data.toString(); });
  const clients = [];

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Сервер не запустился: ${serverLog}`)), 5000);
      server.stdout.on("data", data => {
        if (data.toString().includes("Сервер запущен")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", code => {
        clearTimeout(timer);
        reject(new Error(`Сервер завершился: ${code}; ${serverLog}`));
      });
    });

    const host = await Client.connect(port);
    const guest = await Client.connect(port);
    clients.push(host, guest);

    host.send("createRoom", { name: "Хост" });
    const created = await host.waitFor("roomCreated");
    assert.match(created.seatToken, /^[a-f0-9]{64}$/);
    const code = created.roomCode;

    guest.send("joinRoom", { roomCode: code, name: "Гость" });
    const joined = await guest.waitFor("roomJoined");
    assert.equal(joined.playerId, 2);
    assert.match(joined.seatToken, /^[a-f0-9]{64}$/);
    assert.notEqual(joined.seatToken, created.seatToken);

    host.send("setReady", { ready: true });
    guest.send("setReady", { ready: true });
    await host.waitFor("roomUpdate", message =>
      message.players?.length === 2 && message.players.every(player => player.ready)
    );
    host.send("startGame");
    const hostStart = await host.waitFor("gameStart");
    const guestStart = await guest.waitFor("gameStart");
    assert.equal(hostStart.turn, 1);
    assert.equal(guestStart.turn, 1);
    assert.equal(JSON.stringify(hostStart).includes(created.seatToken), false);
    assert.equal(JSON.stringify(guestStart).includes(joined.seatToken), false);
    const initialHostChecksum = (await host.waitFor("turnChecksum")).checksum;
    const initialGuestChecksum = (await guest.waitFor("turnChecksum")).checksum;
    assert.equal(initialHostChecksum, initialGuestChecksum);

    host.send("gameAction", { action: { kind: "endTurn" } });
    const guestEndTurn = await guest.waitFor("gameAction", message => message.action?.kind === "endTurn");
    assert.equal(guestEndTurn.action.next, 2);
    const secondHostChecksum = (await host.waitFor("turnChecksum", message => message.checksum !== initialHostChecksum)).checksum;
    const secondGuestChecksum = (await guest.waitFor("turnChecksum", message => message.checksum !== initialGuestChecksum)).checksum;
    assert.equal(secondHostChecksum, secondGuestChecksum);

    guest.send("gameAction", { action: { kind: "endTurn" } });
    const hostEndTurn = await host.waitFor("gameAction", message => message.action?.kind === "endTurn");
    assert.equal(hostEndTurn.action.next, 1);
    await host.waitFor("turnChecksum", message => message.checksum !== secondHostChecksum);
    await guest.waitFor("turnChecksum", message => message.checksum !== secondGuestChecksum);

    host.send("saveGame");
    const saved = await host.waitFor("saveOk");
    assert.equal(saved.roomCode, code);
    assert.ok(saved.token);
    assert.ok(saved.playerToken);
    const available = await guest.waitFor("saveAvailable");
    assert.ok(available.playerToken);
    assert.notEqual(available.playerToken, saved.playerToken);
    const saveText = await fs.readFile(path.join(saves, `${code}.json`), "utf8");
    assert.equal(saveText.includes(created.seatToken), false);
    assert.equal(saveText.includes(joined.seatToken), false);

    await guest.close();
    await host.waitFor("opponentDisconnected", message => message.playerId === 2);

    const withoutToken = await Client.connect(port);
    clients.push(withoutToken);
    withoutToken.send("rejoinRoom", { roomCode: code, playerId: 2 });
    const rejected = await withoutToken.waitFor("error");
    assert.equal(rejected.code, "rejoinUnauthorized");

    const joinWithoutToken = await Client.connect(port);
    clients.push(joinWithoutToken);
    joinWithoutToken.send("joinRoom", { roomCode: code, preferredSeat: 2, name: "Чужой" });
    const joinRejected = await joinWithoutToken.waitFor("error");
    assert.equal(joinRejected.code, "rejoinUnauthorized");

    await host.close();

    const wrongSeat = await Client.connect(port);
    clients.push(wrongSeat);
    wrongSeat.send("rejoinRoom", {
      roomCode: code,
      playerId: 1,
      seatToken: joined.seatToken
    });
    const wrongSeatRejected = await wrongSeat.waitFor("error");
    assert.equal(wrongSeatRejected.code, "rejoinUnauthorized");

    const returned = await Client.connect(port);
    clients.push(returned);
    returned.send("rejoinRoom", {
      roomCode: code,
      playerId: 2,
      seatToken: joined.seatToken
    });
    const rejoinOk = await returned.waitFor("rejoinOk");
    assert.equal(rejoinOk.playerId, 2);
    assert.equal(rejoinOk.seatToken, joined.seatToken);
    const fullState = await returned.waitFor("fullState");
    assert.equal(fullState.playerId, 2);
    assert.equal(fullState.roomCode, code);
    assert.equal(JSON.stringify(fullState).includes(joined.seatToken), false);

    for (let index = 0; index < 125; index += 1) {
      returned.send("setReady", { ready: true });
    }
    const messageLimited = await returned.waitFor("error", message => message.code === "rateLimited");
    assert.equal(messageLimited.code, "rateLimited");

    const entryFlood = await Client.connect(port);
    clients.push(entryFlood);
    for (let index = 0; index < 40; index += 1) {
      entryFlood.send("rejoinRoom", { roomCode: code, playerId: 2 });
    }
    const entryLimited = await entryFlood.waitFor("error", message => message.code === "rateLimited");
    assert.equal(entryLimited.code, "rateLimited");
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
    if (server.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        server.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        server.kill();
      });
    }
    await fs.rm(saves, { recursive: true, force: true });
    if (serverLog.includes("Ошибка") || serverLog.includes("Необработанное")) {
      throw new Error(serverLog);
    }
  }
});

test("disconnect нехоста сохраняет лобби и освобождает место", async () => {
  const port = await freePort();
  const saves = await fs.mkdtemp(path.join(os.tmpdir(), "medieval-smoke-"));
  const server = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), SAVES_DIR: saves },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  server.stdout.on("data", data => { serverLog += data.toString(); });
  server.stderr.on("data", data => { serverLog += data.toString(); });
  const clients = [];

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Сервер не запустился: ${serverLog}`)), 5000);
      server.stdout.on("data", data => {
        if (data.toString().includes("Сервер запущен")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", code => {
        clearTimeout(timer);
        reject(new Error(`Сервер завершился: ${code}; ${serverLog}`));
      });
    });

    const host = await Client.connect(port);
    const guest = await Client.connect(port);
    clients.push(host, guest);

    host.send("createRoom", { name: "Хост" });
    const created = await host.waitFor("roomCreated");
    const code = created.roomCode;

    guest.send("joinRoom", { roomCode: code, name: "Гость" });
    const joined = await guest.waitFor("roomJoined");
    assert.equal(joined.playerId, 2);
    await host.waitFor("roomUpdate", message => message.players?.length === 2);
    host.messages = [];

    await guest.close();
    const afterDisconnect = await host.waitFor("roomUpdate", message =>
      message.players?.length === 1 && message.players[0].id === 1
    );
    assert.deepEqual(afterDisconnect.players.map(player => player.id), [1]);
    assert.equal(host.messages.some(message => message.type === "roomClosed"), false);

    const replacement = await Client.connect(port);
    clients.push(replacement);
    replacement.send("joinRoom", { roomCode: code, name: "Новый гость" });
    const replacementJoined = await replacement.waitFor("roomJoined");
    assert.equal(replacementJoined.playerId, 2);
    assert.match(replacementJoined.seatToken, /^[a-f0-9]{64}$/);
    assert.notEqual(replacementJoined.seatToken, joined.seatToken);
    await host.waitFor("roomUpdate", message => message.players?.length === 2);

    replacement.messages = [];
    await host.close();
    const closed = await replacement.waitFor("roomClosed");
    assert.equal(closed.code, "hostLeft");
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
    if (server.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        server.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        server.kill();
      });
    }
    await fs.rm(saves, { recursive: true, force: true });
    if (serverLog.includes("Ошибка") || serverLog.includes("Необработанное")) {
      throw new Error(serverLog);
    }
  }
});

test("доход начисляется в начале собственного хода", () => {
  initGame(null, null, { mapId: "classic", seats: [1, 2] });
  assert.equal(getPlayerGold(1), 48);
  assert.equal(getPlayerGold(2), 40);

  applyEndTurn();
  assert.equal(getPlayerGold(1), 48);
  assert.equal(getPlayerGold(2), 48);

  applyEndTurn();
  assert.equal(getPlayerGold(1), 56);
  assert.equal(getPlayerGold(2), 48);
});

test("действия вне карты возвращают отказ, а не бросают TypeError", () => {
  initGame(null, null, { mapId: "classic", seats: [1, 2] });
  assert.deepEqual(applyRecruit("militia", 0, 999), { success: false });
  assert.deepEqual(applyRecruit("militia", -1, 0), { success: false });
  assert.deepEqual(applySendGold(2, 0, 999, 10), { success: false });
  assert.deepEqual(applySendGold(2, 0, -5, 10), { success: false });
  assert.deepEqual(applySendGold(2, 0.5, 0, 10), { success: false });
});

test("две комнаты одновременно: ходы не смешивают зеркала", async () => {
  const port = await freePort();
  const saves = await fs.mkdtemp(path.join(os.tmpdir(), "medieval-two-rooms-"));
  const server = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), SAVES_DIR: saves },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  server.stdout.on("data", data => { serverLog += data.toString(); });
  server.stderr.on("data", data => { serverLog += data.toString(); });
  const clients = [];

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Сервер не запустился: ${serverLog}`)), 5000);
      server.stdout.on("data", data => {
        if (data.toString().includes("Сервер запущен")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", code => {
        clearTimeout(timer);
        reject(new Error(`Сервер завершился: ${code}; ${serverLog}`));
      });
    });

    const [hostA, guestA, hostB, guestB] = await Promise.all(
      [0, 1, 2, 3].map(() => Client.connect(port))
    );
    clients.push(hostA, guestA, hostB, guestB);

    const startRoom = async (host, guest, name) => {
      host.send("createRoom", { name });
      const created = await host.waitFor("roomCreated");
      guest.send("joinRoom", { roomCode: created.roomCode, name: "Гость" });
      await guest.waitFor("roomJoined");
      host.send("setReady", { ready: true });
      guest.send("setReady", { ready: true });
      await host.waitFor("roomUpdate", message =>
        message.players?.length === 2 && message.players.every(player => player.ready)
      );
      host.send("startGame");
      await Promise.all([host.waitFor("gameStart"), guest.waitFor("gameStart")]);
      await Promise.all([host.waitFor("turnChecksum"), guest.waitFor("turnChecksum")]);
      return created.roomCode;
    };

    await startRoom(hostA, guestA, "Комната A");
    await startRoom(hostB, guestB, "Комната B");
    for (const client of clients) client.messages = [];

    // Комната A: полный круг ходов (снова ход игрока 1).
    hostA.send("gameAction", { action: { kind: "endTurn" } });
    const a1 = await guestA.waitFor("gameAction", message =>
      message.action?.kind === "endTurn" && message.action.next === 2
    );
    assert.equal(a1.action.next, 2);
    guestA.send("gameAction", { action: { kind: "endTurn" } });
    const a2 = await hostA.waitFor("gameAction", message =>
      message.action?.kind === "endTurn" && message.action.next === 1
    );
    assert.equal(a2.action.next, 1);

    // Комната B: только один ход, её мир не должен сдвинуться от действий A.
    hostB.send("gameAction", { action: { kind: "endTurn" } });
    const b1 = await guestB.waitFor("gameAction", message => message.action?.kind === "endTurn");
    assert.equal(b1.action.next, 2);

    // Проверяем суммы: внутри каждой комнаты хост и гость согласны,
    // а состояния комнат A (ход 1, 2 круга) и B (ход 2, 1 круг) различаются.
    await new Promise(resolve => setTimeout(resolve, 200));
    const lastChecksum = client => {
      const list = client.messages.filter(message => message.type === "turnChecksum");
      assert.ok(list.length > 0, "должен прийти turnChecksum");
      return list[list.length - 1].checksum;
    };
    const hostAChecksum = lastChecksum(hostA);
    const guestAChecksum = lastChecksum(guestA);
    const hostBChecksum = lastChecksum(hostB);
    const guestBChecksum = lastChecksum(guestB);
    assert.equal(hostAChecksum, guestAChecksum);
    assert.equal(hostBChecksum, guestBChecksum);
    assert.notEqual(hostAChecksum, hostBChecksum);

    // В комнате B не должно быть чужих действий из комнаты A.
    const foreign = guestB.messages.filter(message =>
      message.type === "gameAction" && message.action?.kind === "endTurn" && message.action.next === 1
    );
    assert.equal(foreign.length, 0);
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
    if (server.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        server.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        server.kill();
      });
    }
    await fs.rm(saves, { recursive: true, force: true });
    if (serverLog.includes("Ошибка") || serverLog.includes("Необработанное")) {
      throw new Error(serverLog);
    }
  }
});
