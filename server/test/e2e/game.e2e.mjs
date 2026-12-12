// E2E-тесты игры в настоящем Chromium через playwright-core.
// Проверяют клиент целиком: лобби, старт, очередь ходов, сохранение,
// возврат после перезагрузки/закрытия вкладки, потерю игрока и сервера.
//
// Запуск из папки server:
//   npm run test:e2e
//
// Нужен установленный Chrome (или задай CHROME_PATH).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CHROME = process.env.CHROME_PATH ||
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const GRACE_MS = 1500;

let port;
let savesDir;
let serverProcess = null;
let serverLog = "";
let browser;
let baseUrl;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const value = server.address().port;
      server.close(error => error ? reject(error) : resolve(value));
    });
  });
}

async function runServer() {
  serverLog = "";
  serverProcess = spawn(process.execPath, ["server/server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      SAVES_DIR: savesDir,
      RECONNECT_GRACE_MS: String(GRACE_MS),
      VOLUNTARY_GRACE_MS: "3000",
      AUTO_TURN_DELAY_MS: "400",
      BOT_FIRST_STEP_MS: "150",
      BOT_STEP_DELAY_MS: "150",
      ENTRY_RATE_LIMIT: "500",
      MESSAGE_RATE_LIMIT: "2000"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  serverProcess.stdout.on("data", data => { serverLog += data.toString(); });
  serverProcess.stderr.on("data", data => { serverLog += data.toString(); });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Сервер не запустился: ${serverLog}`)),
      7000
    );
    serverProcess.stdout.on("data", data => {
      if (data.toString().includes("Сервер запущен")) {
        clearTimeout(timer);
        resolve();
      }
    });
    serverProcess.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`Сервер завершился: ${code}; ${serverLog}`));
    });
  });
}

async function stopServer() {
  if (!serverProcess) return;
  const current = serverProcess;
  serverProcess = null;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    current.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    current.kill();
  });
  await new Promise(resolve => setTimeout(resolve, 300));
}

async function restartServer() {
  await stopServer();
  await runServer();
}

async function openPage(context) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  const connected = page.waitForEvent("console", {
    predicate: message => message.text().includes("Подключено к серверу"),
    timeout: 8000
  }).catch(() => null);
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await connected;
  return { page, errors };
}

async function openPlayer(name) {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 900 }
  });
  const { page, errors } = await openPage(context);
  await page.fill("#nickname", name);
  return { context, page, errors };
}

async function waitLobby(page) {
  await page.waitForFunction(
    () => !document.getElementById("lobbyScreen").classList.contains("hidden"),
    null,
    { timeout: 8000 }
  );
}

async function waitGame(page) {
  await page.waitForFunction(
    () => !document.getElementById("gameScreen").classList.contains("hidden"),
    null,
    { timeout: 12000 }
  );
  await page.waitForFunction(
    () => document.getElementById("turnInfo").textContent.trim() !== "",
    null,
    { timeout: 8000 }
  );
}

async function waitMenu(page) {
  await page.waitForFunction(
    () => !document.getElementById("menuScreen").classList.contains("hidden"),
    null,
    { timeout: 8000 }
  );
}

async function createRoom(page) {
  await page.click("#createRoomBtn");
  await waitLobby(page);
  await page.waitForFunction(
    () => /[A-Z0-9]{4}/.test(document.getElementById("roomCodeDisplay").textContent),
    null,
    { timeout: 8000 }
  );
  return page.evaluate(() =>
    (document.getElementById("roomCodeDisplay").textContent.match(/[A-Z0-9]{4}/) || [])[0]
  );
}

async function joinRoom(page, code) {
  await page.fill("#roomCodeInput", code);
  await page.click("#joinRoomBtn");
  await waitLobby(page);
}

async function startGame(hostPage, guestPage) {
  await hostPage.click("#readyBtn");
  await guestPage.click("#readyBtn");
  await hostPage.waitForFunction(
    () => !document.getElementById("startBtn").disabled,
    null,
    { timeout: 8000 }
  );
  await hostPage.click("#startBtn");
  await Promise.all([waitGame(hostPage), waitGame(guestPage)]);
}

async function startTwoPlayerGame() {
  const host = await openPlayer("Хост");
  const guest = await openPlayer("Гость");
  const code = await createRoom(host.page);
  await joinRoom(guest.page, code);
  await startGame(host.page, guest.page);
  return { host, guest, code };
}

async function queueState(page) {
  return page.evaluate(() => {
    const segments = [...document.querySelectorAll("#turnQueue .turnQueueSeg")];
    return {
      colors: segments.map(segment => getComputedStyle(segment).backgroundColor),
      current: segments.findIndex(segment => segment.classList.contains("current"))
    };
  });
}

async function saveGame(page, code) {
  await page.click("#saveGameBtn");
  await page.waitForFunction(code => {
    const cards = JSON.parse(localStorage.getItem("resumeCards") || "{}");
    return Object.values(cards).some(card => card.type === "saved" && card.code === code);
  }, code, { timeout: 8000 });
  return page.evaluate(code => Object.values(
    JSON.parse(localStorage.getItem("resumeCards") || "{}")
  ).find(card => card.type === "saved" && card.code === code), code);
}

async function clickResumeCard(page, code, type = "saved") {
  const card = page.locator(
    `#resumeCards .resumeCardButton[data-type="${type}"][data-code="${code}"]`
  );
  await card.waitFor({ state: "visible", timeout: 8000 });
  await card.click();
}

async function leaveGame(page) {
  // Кнопка выхода в игре требует подтверждения вторым нажатием.
  await page.click("#leaveGameBtn");
  await page.waitForTimeout(100);
  await page.click("#leaveGameBtn");
  await waitMenu(page);
}

async function closePlayers(...players) {
  for (const player of players) {
    await player.context.close().catch(() => {});
  }
}

async function assertNoPageErrors(players) {
  for (const player of players) {
    assert.deepEqual(player.errors, [], `Ошибки страницы у ${player.page.url()}`);
  }
}

before(async () => {
  port = await freePort();
  savesDir = await fs.mkdtemp(path.join(os.tmpdir(), "medieval-e2e-"));
  baseUrl = `http://127.0.0.1:${port}`;
  await runServer();
  assert.ok(await fs.stat(CHROME), `Chrome не найден: ${CHROME}`);
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  await stopServer();
  await fs.rm(savesDir, { recursive: true, force: true }).catch(() => {});
});

test("лобби, старт, ход и фиксированная очередь цветов", { timeout: 90000 }, async () => {
  const { host, guest } = await startTwoPlayerGame();

  try {
    const before = await queueState(host.page);
    assert.equal(before.current, 0, "первым должен ходить игрок 1");
    assert.equal(before.colors.length, 2);

    await host.page.click("#endTurn");
    await guest.page.waitForFunction(
      () => document.getElementById("turnInfo").textContent.trim() === "Твой ход",
      null,
      { timeout: 8000 }
    );

    const after = await queueState(host.page);
    assert.deepEqual(after.colors, before.colors, "цвета мест не должны переставляться");
    assert.equal(after.current, 1, "подсветка должна перейти на игрока 2");
    await assertNoPageErrors([host, guest]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("перезагрузка вкладки игрока восстанавливает партию", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.page.reload({ waitUntil: "domcontentloaded" });
    await waitGame(guest.page);

    const session = await guest.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("gameSession") || "{}")
    );
    assert.equal(session.roomCode, code);
    assert.equal(session.playerId, 2);
    await assertNoPageErrors([host, guest]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("закрытая вкладка возвращается по карточке активной игры", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    const reopened = await openPage(guest.context);
    await reopened.page.fill("#nickname", "Гость");
    await clickResumeCard(reopened.page, code, "active");
    await waitGame(reopened.page);

    const session = await reopened.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("gameSession") || "{}")
    );
    assert.equal(session.playerId, 2);
    await assertNoPageErrors([host, { page: reopened.page, errors: reopened.errors }]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("добровольный выход: возврат по карточке в течение грейса", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await leaveGame(guest.page);
    const card = await guest.page.evaluate(code => {
      const cards = JSON.parse(localStorage.getItem("resumeCards") || "{}");
      return cards[`active:${code}`] || null;
    }, code);
    assert.ok(card && card.returnUntil, "карточка возврата должна сохраниться");

    await clickResumeCard(guest.page, code, "active");
    await waitGame(guest.page);

    const session = await guest.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("gameSession") || "{}")
    );
    assert.equal(session.playerId, 2);
    await assertNoPageErrors([host, guest]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("возврат после грейса: запрос хозяину и одобрение", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    await host.page.waitForFunction(
      () => /пассив/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 8000 }
    );

    const guestPage = await openPage(guest.context);
    await guestPage.page.fill("#nickname", "Гость");
    await clickResumeCard(guestPage.page, code, "active");
    await guestPage.page.waitForFunction(
      () => /хозяин/i.test(document.getElementById("menuStatus").textContent),
      null,
      { timeout: 8000 }
    );

    const approve = host.page.locator("#guestRequests button", { hasText: "Разрешить" }).first();
    await approve.waitFor({ state: "visible", timeout: 5000 });
    await approve.click();

    await waitGame(guestPage.page);
    await assertNoPageErrors([
      host,
      { page: guestPage.page, errors: guestPage.errors }
    ]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("два отказа в возврате блокируют игрока", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    await host.page.waitForFunction(
      () => /пассив/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 8000 }
    );

    const guestPage = await openPage(guest.context);
    await guestPage.page.fill("#nickname", "Гость");

    await clickResumeCard(guestPage.page, code, "active");
    await host.page.locator("#guestRequests button", { hasText: "Отклонить" })
      .first().waitFor({ state: "visible", timeout: 5000 });
    await host.page.locator("#guestRequests button", { hasText: "Отклонить" }).first().click();
    await guestPage.page.waitForFunction(
      () => /отклон/i.test(document.getElementById("menuStatus").textContent),
      null,
      { timeout: 8000 }
    );

    await clickResumeCard(guestPage.page, code, "active");
    await host.page.locator("#guestRequests button", { hasText: "Отклонить" })
      .first().waitFor({ state: "visible", timeout: 5000 });
    await host.page.locator("#guestRequests button", { hasText: "Отклонить" }).first().click();
    await guestPage.page.waitForFunction(
      () => /заблок/i.test(document.getElementById("menuStatus").textContent),
      null,
      { timeout: 8000 }
    );

    await assertNoPageErrors([
      host,
      { page: guestPage.page, errors: guestPage.errors }
    ]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("хозяин может убрать невернувшегося игрока", { timeout: 90000 }, async () => {
  const { host, guest } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    await host.page.waitForFunction(
      () => /пассив/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 8000 }
    );
    const remove = host.page.locator("#guestRequests button", { hasText: "Убрать" }).first();
    await remove.waitFor({ state: "visible", timeout: 5000 });
    await remove.click();

    await host.page.waitForFunction(() => {
      const over = !document.getElementById("gameOverOverlay").classList.contains("hidden");
      const oneSeat = document.querySelectorAll("#turnQueue .turnQueueSeg").length === 1;
      return over || oneSeat;
    }, null, { timeout: 8000 });
    await assertNoPageErrors([host]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("чужой не может занять место без seatToken", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    await host.page.waitForFunction(
      () => /пассив/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 8000 }
    );

    const intruderContext = await browser.newContext();
    const intruder = await openPage(intruderContext);
    await intruder.page.evaluate(code => {
      const cards = { [`active:${code}`]: {
        code, playerId: 2, type: "active", at: Date.now(), seatToken: null
      } };
      localStorage.setItem("resumeCards", JSON.stringify(cards));
    }, code);
    await intruder.page.reload({ waitUntil: "domcontentloaded" });
    await clickResumeCard(intruder.page, code, "active");

    await intruder.page.waitForFunction(code => {
      const cards = JSON.parse(localStorage.getItem("resumeCards") || "{}");
      return !Object.values(cards).some(card => card.type === "active" && card.code === code);
    }, code, { timeout: 8000 });

    const status = await intruder.page.textContent("#menuStatus");
    assert.match(status, /подтвердить/i);
    await intruderContext.close();
    await assertNoPageErrors([host]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("сохранённая игра возобновляется хостом", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await saveGame(host.page, code);
    await guest.context.close();
    await leaveGame(host.page);

    await clickResumeCard(host.page, code);
    await waitLobby(host.page);
    await host.page.click("#startBtn");
    await waitGame(host.page);

    await assertNoPageErrors([host]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("сохранённое место занимается по личному токену", { timeout: 120000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await saveGame(host.page, code);
    await host.page.close();
    await guest.page.close();

    const hostPage = await openPage(host.context);
    await hostPage.page.fill("#nickname", "Хост");
    await clickResumeCard(hostPage.page, code);
    await waitLobby(hostPage.page);

    const guestPage = await openPage(guest.context);
    await guestPage.page.fill("#nickname", "Гость");
    await clickResumeCard(guestPage.page, code);
    await waitLobby(guestPage.page);

    await hostPage.page.click("#startBtn");
    await Promise.all([waitGame(hostPage.page), waitGame(guestPage.page)]);

    const resumeSession = await guestPage.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("gameSession") || "{}")
    );
    assert.equal(resumeSession.playerId, 2);
    await assertNoPageErrors([
      { page: hostPage.page, errors: hostPage.errors },
      { page: guestPage.page, errors: guestPage.errors }
    ]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("старое сохранение без личных токенов загружается хостом", { timeout: 120000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await saveGame(host.page, code);
    await guest.page.close();
    await host.page.close();

    const file = path.join(savesDir, `${code}.json`);
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    delete data.tokens;
    delete data.hostId;
    await fs.writeFile(file, JSON.stringify(data));

    const hostPage = await openPage(host.context);
    await hostPage.page.fill("#nickname", "Хост");
    await clickResumeCard(hostPage.page, code);
    await waitLobby(hostPage.page);

    // Старое место без токена хозяин открывает вручную.
    const seat2 = hostPage.page.locator("#playerList li")
      .filter({ hasText: "Место 2" })
      .locator("select");
    await seat2.selectOption("passive");

    const guestPage = await openPage(guest.context);
    await guestPage.page.fill("#nickname", "Гость");
    await clickResumeCard(guestPage.page, code);
    await waitLobby(guestPage.page);

    await hostPage.page.click("#startBtn");
    await Promise.all([waitGame(hostPage.page), waitGame(guestPage.page)]);

    await assertNoPageErrors([
      { page: hostPage.page, errors: hostPage.errors },
      { page: guestPage.page, errors: guestPage.errors }
    ]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("сохранённая игра переживает перезапуск сервера", { timeout: 120000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await saveGame(host.page, code);
    await guest.context.close();
    await host.page.close();
    await fs.stat(path.join(savesDir, `${code}.json`));

    await restartServer();

    const reopened = await openPage(host.context);
    await reopened.page.fill("#nickname", "Хост");
    await clickResumeCard(reopened.page, code);
    await waitLobby(reopened.page);
    await reopened.page.click("#startBtn");
    await waitGame(reopened.page);

    await assertNoPageErrors([{ page: reopened.page, errors: reopened.errors }]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("потеря второго игрока: пассив, затем выбор хозяина", { timeout: 90000 }, async () => {
  const { host, guest } = await startTwoPlayerGame();

  try {
    await guest.page.close();
    await host.page.waitForFunction(
      () => /пассив/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 8000 }
    );
    assert.equal(
      await host.page.isVisible("#gameScreen"),
      true,
      "хост должен остаться в игре"
    );

    const botButton = host.page.locator("#guestRequests button", { hasText: "бота" }).first();
    await botButton.waitFor({ state: "visible", timeout: 5000 });
    await botButton.click();
    await host.page.waitForFunction(
      () => document.getElementById("netStatus").textContent.includes("бот"),
      null,
      { timeout: 8000 }
    );
    await assertNoPageErrors([host]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("потеря хоста: комната переезжает, гость продолжает игру", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await host.page.close();
    await guest.page.waitForFunction(
      () => /Новый хозяин/i.test(document.getElementById("netStatus").textContent),
      null,
      { timeout: 10000 }
    );
    await guest.page.waitForFunction(code => {
      const session = JSON.parse(sessionStorage.getItem("gameSession") || "{}");
      return session.roomCode && session.roomCode !== code;
    }, code, { timeout: 8000 });

    assert.equal(await guest.page.isVisible("#gameScreen"), true);
    const newCode = await guest.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("gameSession") || "{}").roomCode
    );
    await guest.page.waitForFunction(
      () => getComputedStyle(document.getElementById("saveGameBtn")).display !== "none",
      null,
      { timeout: 8000 }
    );
    await guest.page.click("#saveGameBtn");
    await guest.page.waitForFunction(code => {
      const cards = JSON.parse(localStorage.getItem("resumeCards") || "{}");
      return Object.values(cards).some(card => card.type === "saved" && card.code === code);
    }, newCode, { timeout: 8000 });

    // Новый хозяин может загрузить сохранение под новым кодом.
    await leaveGame(guest.page);
    await clickResumeCard(guest.page, newCode);
    await waitLobby(guest.page);
    await guest.page.click("#startBtn");
    await waitGame(guest.page);
    await assertNoPageErrors([guest]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("наблюдатель входит в идущую игру только с разрешения хозяина", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();
  const spectator = await openPlayer("Наблюдатель");

  try {
    await spectator.page.fill("#roomCodeInput", code);
    await spectator.page.click("#joinRoomBtn");

    const accept = host.page.locator("#guestRequests button", { hasText: "Принять" }).first();
    await accept.waitFor({ state: "visible", timeout: 8000 });
    await accept.click();
    await waitGame(spectator.page);

    await assertNoPageErrors([host, guest, spectator]);
  } finally {
    await closePlayers(host, guest, spectator);
  }
});

test("выход хоста из лобби закрывает комнату для гостя", { timeout: 60000 }, async () => {
  const host = await openPlayer("Хост");
  const guest = await openPlayer("Гость");

  try {
    const code = await createRoom(host.page);
    await joinRoom(guest.page, code);
    await host.page.click("#leaveRoomBtn");
    await waitMenu(guest.page);

    const status = await guest.page.textContent("#menuStatus");
    assert.match(status, /Хост покинул/i);
    await assertNoPageErrors([host, guest]);
  } finally {
    await closePlayers(host, guest);
  }
});

test("потерянная сервером партия убирает карточку возврата", { timeout: 90000 }, async () => {
  const { host, guest, code } = await startTwoPlayerGame();

  try {
    await guest.context.close();
    await host.page.close();
    await restartServer();

    const reopened = await openPage(host.context);
    await reopened.page.fill("#nickname", "Хост");
    await clickResumeCard(reopened.page, code, "active");

    await reopened.page.waitForFunction(code => {
      const cards = JSON.parse(localStorage.getItem("resumeCards") || "{}");
      return !Object.values(cards).some(card => card.type === "active" && card.code === code);
    }, code, { timeout: 8000 });

    await assertNoPageErrors([{ page: reopened.page, errors: reopened.errors }]);
  } finally {
    await closePlayers(host, guest);
  }
});
