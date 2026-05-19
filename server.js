const http = require("http");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 5721);
const PUBLIC_DIR = path.join(__dirname, "public");
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET || "dev-session-secret";

const rooms = new Map();
const sessions = new Map();
const matchmakingTickets = new Map();
let waitingMatch = null;
const db = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("sslmode=require") ? { rejectUnauthorized: false } : false
    })
  : null;

const ACTIONS = {
  reload: { type: "reload", label: "장전" },
  gun: { type: "attack", attack: "gun", label: "총", cost: 1 },
  gas: { type: "attack", attack: "gas", label: "가스", cost: 2 },
  shield: { type: "defense", defense: "gun", label: "총방어" },
  mask: { type: "defense", defense: "gas", label: "가스방어" }
};

const APPEARANCE_COLORS = new Set(["cyan", "red", "yellow", "purple"]);
const APPEARANCE_SHAPES = new Set(["round", "square", "slim"]);
const EMOTES = new Set(["👍", "😂", "😡", "😱", "🔥", "GG"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function parseCookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || "")
      .split(";")
      .map(cookie => cookie.trim())
      .filter(Boolean)
      .map(cookie => {
        const index = cookie.indexOf("=");
        return [cookie.slice(0, index), decodeURIComponent(cookie.slice(index + 1))];
      })
  );
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("set-cookie", `gunmanSession=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`);
}

function clearSessionCookie(res) {
  res.setHeader("set-cookie", "gunmanSession=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
  });
}

function makeRoomCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function roomCodeFromInput(input) {
  const code = String(input || "").trim();
  if (!code) return makeRoomCode();
  if (!/^\d{4}$/.test(code)) return null;
  if (rooms.has(code)) return null;
  return code;
}

function sanitizeAppearance(appearance = {}) {
  return {
    color: APPEARANCE_COLORS.has(appearance.color) ? appearance.color : "cyan",
    shape: APPEARANCE_SHAPES.has(appearance.shape) ? appearance.shape : "round"
  };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    nickname: user.nickname,
    score: user.score,
    wins: user.wins,
    losses: user.losses
  };
}

function validateNickname(nickname) {
  const clean = String(nickname || "").trim().slice(0, 10);
  if (!/^[^\s]{1,10}$/.test(clean)) return null;
  return clean;
}

function validatePin(pin) {
  const clean = String(pin || "").trim();
  return /^\d{4}$/.test(clean) ? clean : null;
}

function requireDb() {
  if (!db) {
    const error = new Error("DATABASE_URL이 설정되지 않았습니다.");
    error.status = 503;
    throw error;
  }
}

async function initDb() {
  if (!db) return;
  await db.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      nickname TEXT NOT NULL,
      nickname_norm TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 1000,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      draws INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function findUserById(id) {
  requireDb();
  const result = await db.query("SELECT id, nickname, score, wins, losses, draws FROM users WHERE id = $1", [id]);
  return result.rows[0] || null;
}

async function currentUser(req) {
  const token = parseCookies(req).gunmanSession;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  const user = await findUserById(session.userId);
  if (!user) sessions.delete(token);
  return user;
}

async function updateUserScore(userId, scoreDelta, statColumn) {
  if (!userId || !db) return null;
  const result = await db.query(
    `
    UPDATE users
    SET score = GREATEST(0, score + $2),
        ${statColumn} = ${statColumn} + 1
    WHERE id = $1
    RETURNING id, nickname, score, wins, losses, draws
    `,
    [userId, scoreDelta]
  );
  return result.rows[0] || null;
}

function makePlayer(user, appearance) {
  return {
    id: randomUUID(),
    userId: user ? user.id : null,
    name: user ? user.nickname : "AI",
    appearance: sanitizeAppearance(appearance),
    score: user ? user.score : 1000,
    stats: { wins: 0, losses: 0 },
    bullets: 0,
    choice: null
  };
}

function makeAiPlayer() {
  const player = makePlayer(null, { color: "purple", shape: "square" });
  player.isAi = true;
  player.clients = new Set();
  return player;
}

function publicState(room, playerId) {
  const you = room.players.find(player => player.id === playerId) || null;
  return {
    code: room.code,
    status: room.status,
    round: room.round,
    message: room.message,
    result: room.result,
    turnDeadline: room.turnDeadline,
    chatMessages: room.chatMessages,
    emote: room.emote,
    you: you
      ? {
          id: you.id,
          name: you.name,
          appearance: you.appearance,
          score: you.score,
          stats: you.stats,
          bullets: you.bullets,
          connected: you.clients.size > 0,
          ready: Boolean(you.choice),
          restartReady: room.restartRequests.has(you.id)
        }
      : null,
    players: room.players.map(player => ({
      id: player.id,
      name: player.name,
      appearance: player.appearance,
      score: player.score,
      stats: player.stats,
      bullets: player.bullets,
      connected: player.clients.size > 0,
      ready: Boolean(player.choice),
      restartReady: room.restartRequests.has(player.id)
    }))
  };
}

function makeRoom({ code, status, message, players }) {
  return {
    code,
    createdAt: Date.now(),
    waitingSince: status === "waiting" ? Date.now() : null,
    status,
    round: 1,
    message,
    result: null,
    chatMessages: [],
    emote: null,
    restartRequests: new Set(),
    turnDeadline: null,
    turnTimer: null,
    players
  };
}

function makeMatchedRoom(waiter, challenger) {
  const code = makeRoomCode();
  const p1 = makePlayer(waiter.user, waiter.appearance);
  const p2 = makePlayer(challenger.user, challenger.appearance);
  p1.clients = new Set();
  p2.clients = new Set();
      const room = makeRoom({
        code,
        status: "playing",
        message: "1라운드 행동을 선택하세요.",
        players: [p1, p2]
      });
      rooms.set(code, room);
      startTurnTimer(room);
  return {
    room,
    p1,
    p2
  };
}

function publicRoomList() {
  return [...rooms.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(room => {
      const humanPlayers = room.players.filter(player => !player.isAi);
      const aiRoom = room.players.some(player => player.isAi);
      return {
        code: room.code,
        status: room.status,
        round: room.round,
        playerCount: humanPlayers.length,
        maxPlayers: aiRoom ? 1 : 2,
        joinable: !aiRoom && room.status === "waiting" && room.players.length < 2,
        aiRoom,
        players: humanPlayers.map(player => player.name)
      };
    });
}

function broadcast(room) {
  for (const player of room.players) {
    const state = `data: ${JSON.stringify(publicState(room, player.id))}\n\n`;
    for (const client of player.clients) {
      client.write(state);
    }
  }
}

function clearTurnTimer(room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  room.turnTimer = null;
  room.turnDeadline = null;
}

function startTurnTimer(room) {
  clearTurnTimer(room);
  if (room.status !== "playing") return;
  room.turnDeadline = Date.now() + 15_000;
  room.turnTimer = setTimeout(() => {
    handleTurnTimeout(room.code).catch(error => {
      console.error("턴 시간초과 처리 실패:", error);
    });
  }, 15_000);
}

function deleteRoom(room) {
  clearTurnTimer(room);
  for (const player of room.players) {
    for (const client of player.clients || []) {
      client.end();
    }
  }
  rooms.delete(room.code);
}

function cleanupIdleRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    const humanPlayers = room.players.filter(player => !player.isAi);
    const aiRoom = room.players.some(player => player.isAi);
    if (!aiRoom && room.status === "waiting" && humanPlayers.length === 1 && room.waitingSince && now - room.waitingSince >= 180_000) {
      deleteRoom(room);
    }
  }
}

function findRoomAndPlayer(code, playerId) {
  const room = rooms.get(String(code || "").trim());
  if (!room) return {};
  const player = room.players.find(item => item.id === playerId);
  return { room, player };
}

function resetRoom(room) {
  clearTurnTimer(room);
  room.status = room.players.length === 2 ? "playing" : "waiting";
  room.waitingSince = room.status === "waiting" ? Date.now() : null;
  room.round = 1;
  room.message = room.status === "playing" ? "1라운드 행동을 선택하세요." : "상대가 들어오기를 기다리는 중입니다.";
  room.result = null;
  room.restartRequests.clear();
  for (const player of room.players) {
    player.bullets = 0;
    player.choice = null;
  }
  startTurnTimer(room);
  broadcast(room);
}

function addChatMessage(room, player, text) {
  const cleanText = String(text || "").trim().replace(/\s+/g, " ").slice(0, 80);
  if (!cleanText) return false;

  room.chatMessages.push({
    id: randomUUID(),
    playerId: player.id,
    name: player.name,
    text: cleanText,
    createdAt: Date.now()
  });
  room.chatMessages = room.chatMessages.slice(-40);
  return true;
}

function setEmote(room, player, emote) {
  if (!EMOTES.has(emote)) return false;
  room.emote = {
    id: randomUUID(),
    playerId: player.id,
    name: player.name,
    value: emote,
    createdAt: Date.now()
  };
  return true;
}

function removePlayer(room, player) {
  room.players = room.players.filter(item => item !== player);

  if (room.players.length === 0 || room.players.every(item => item.isAi)) {
    deleteRoom(room);
    return;
  }

  room.status = room.players.length === 2 ? "playing" : "waiting";
  room.waitingSince = room.status === "waiting" ? Date.now() : null;
  room.round = 1;
  room.result = null;
  room.restartRequests.clear();
  room.message = room.status === "playing" ? "1라운드 행동을 선택하세요." : "상대가 나갔습니다. 새 상대를 기다리는 중입니다.";
  for (const remaining of room.players) {
    remaining.choice = null;
    remaining.bullets = 0;
  }
  startTurnTimer(room);
  broadcast(room);
}

async function applyWin(room, winner, loser) {
  winner.stats.wins += 1;
  loser.stats.losses += 1;
  const rankedGame = !room.players.some(player => player.isAi);
  if (rankedGame) {
    const [nextWinner, nextLoser] = await Promise.all([
      updateUserScore(winner.userId, 10, "wins"),
      updateUserScore(loser.userId, -10, "losses")
    ]);
    if (nextWinner) winner.score = nextWinner.score;
    if (nextLoser) loser.score = nextLoser.score;
  }
}

async function handleTurnTimeout(code) {
  const room = rooms.get(code);
  if (!room || room.status !== "playing") return;

  const pending = room.players.filter(player => !player.choice);
  if (!pending.length) return;

  clearTurnTimer(room);

  const ai = room.players.find(player => player.isAi);
  if (pending.length === room.players.length && ai) {
    const loser = room.players.find(player => !player.isAi);
    await applyWin(room, ai, loser);
    room.result = {
      round: room.round,
      p1: { id: room.players[0].id, name: room.players[0].name, action: room.players[0] === loser ? "시간초과" : "승리" },
      p2: { id: room.players[1].id, name: room.players[1].name, action: room.players[1] === loser ? "시간초과" : "승리" },
      winnerId: ai.id,
      loserId: loser.id,
      defeatBy: "timeout"
    };
    room.status = "gameover";
    room.restartRequests.clear();
    room.message = `${loser.name} 시간초과! AI 승리!`;
    broadcast(room);
    return;
  }

  if (pending.length === room.players.length) {
    room.result = {
      round: room.round,
      p1: { id: room.players[0].id, name: room.players[0].name, action: "시간초과" },
      p2: { id: room.players[1].id, name: room.players[1].name, action: "시간초과" },
      winnerId: null,
      loserId: null,
      defeatBy: "timeout"
    };
    room.status = "gameover";
    room.restartRequests.clear();
    room.message = "양쪽 모두 시간초과로 게임이 종료됐습니다.";
    broadcast(room);
    return;
  }

  const loser = pending[0];
  const winner = room.players.find(player => player !== loser);
  await applyWin(room, winner, loser);
  room.result = {
    round: room.round,
    p1: { id: room.players[0].id, name: room.players[0].name, action: room.players[0] === loser ? "시간초과" : "승리" },
    p2: { id: room.players[1].id, name: room.players[1].name, action: room.players[1] === loser ? "시간초과" : "승리" },
    winnerId: winner.id,
    loserId: loser.id,
    defeatBy: "timeout"
  };
  room.status = "gameover";
  room.restartRequests.clear();
  room.message = `${loser.name} 시간초과! ${winner.name} 승리!`;
  broadcast(room);
}

function legalActions(player) {
  return Object.entries(ACTIONS)
    .filter(([, action]) => !action.cost || player.bullets >= action.cost)
    .map(([key]) => key);
}

function weightedRandom(weightedChoices) {
  const total = weightedChoices.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * total;
  for (const item of weightedChoices) {
    roll -= item.weight;
    if (roll <= 0) return item.choice;
  }
  return weightedChoices[weightedChoices.length - 1].choice;
}

function addAiWeight(weights, choice, amount) {
  if (!weights.has(choice)) return;
  weights.set(choice, weights.get(choice) + amount);
}

function chooseAiAction(room) {
  const ai = room.players.find(player => player.isAi);
  if (!ai || ai.choice) return;

  const opponent = room.players.find(player => player !== ai);
  const choices = legalActions(ai);

  const weights = new Map(choices.map(choice => [choice, 1]));
  const opponentBullets = opponent ? opponent.bullets : 0;

  if (ai.bullets === 0) {
    addAiWeight(weights, "reload", 7);
  } else if (ai.bullets === 1) {
    addAiWeight(weights, "gun", 5);
    addAiWeight(weights, "reload", 3);
  } else {
    addAiWeight(weights, "gas", 6);
    addAiWeight(weights, "gun", 3);
  }

  if (opponentBullets >= 1) {
    addAiWeight(weights, "shield", 4);
    addAiWeight(weights, "gas", ai.bullets >= 2 ? 2 : 0);
  }

  if (opponentBullets >= 2) {
    addAiWeight(weights, "mask", 5);
    addAiWeight(weights, "gas", ai.bullets >= 2 ? 2 : 0);
  }

  if (opponentBullets === 0 && ai.bullets >= 1) {
    addAiWeight(weights, "gun", 4);
    addAiWeight(weights, "gas", ai.bullets >= 2 ? 4 : 0);
  }

  ai.choice = weightedRandom([...weights.entries()].map(([choice, weight]) => ({ choice, weight })));
}

function choiceBeats(choice, opponentChoice) {
  if (!choice || choice.type !== "attack") return false;
  if (!opponentChoice) return false;

  if (opponentChoice.type === "defense") {
    return opponentChoice.defense !== choice.attack;
  }

  if (opponentChoice.type === "reload") {
    return true;
  }

  if (opponentChoice.type === "attack") {
    if (choice.attack === opponentChoice.attack) return false;
    return choice.attack === "gas" && opponentChoice.attack === "gun";
  }

  return false;
}

async function resolveRound(room) {
  const [p1, p2] = room.players;
  const c1 = ACTIONS[p1.choice];
  const c2 = ACTIONS[p2.choice];

  p1.bullets -= c1.cost || 0;
  p2.bullets -= c2.cost || 0;

  if (c1.type === "reload") p1.bullets += 1;
  if (c2.type === "reload") p2.bullets += 1;

  const p1Wins = choiceBeats(c1, c2);
  const p2Wins = choiceBeats(c2, c1);
  const winner = p1Wins && !p2Wins ? p1 : p2Wins && !p1Wins ? p2 : null;
  const loser = winner === p1 ? p2 : winner === p2 ? p1 : null;
  const winningChoice = winner === p1 ? c1 : winner === p2 ? c2 : null;

  room.result = {
    round: room.round,
    p1: { id: p1.id, name: p1.name, action: c1.label },
    p2: { id: p2.id, name: p2.name, action: c2.label },
    winnerId: winner ? winner.id : null,
    loserId: loser ? loser.id : null,
    defeatBy: winningChoice && winningChoice.type === "attack" ? winningChoice.attack : null
  };

  p1.choice = null;
  p2.choice = null;

  if (p1Wins && p2Wins) {
    room.round += 1;
    room.message = `공격이 동시에 상쇄됐습니다. ${room.round}라운드 행동을 선택하세요.`;
    startTurnTimer(room);
    return;
  }

  if (p1Wins || p2Wins) {
    clearTurnTimer(room);
    await applyWin(room, winner, loser);
    room.status = "gameover";
    room.restartRequests.clear();
    room.message = `${p1Wins ? p1.name : p2.name} 승리!`;
    return;
  }

  room.round += 1;
  room.message = `${room.round}라운드 행동을 선택하세요.`;
  startTurnTimer(room);
}

async function handleApi(req, res) {
  try {
    if (req.method === "POST" && req.url === "/api/signup") {
      requireDb();
      const body = await readBody(req);
      const nickname = validateNickname(body.nickname);
      const pin = validatePin(body.password);
      if (!nickname) return sendJson(res, 400, { error: "닉네임은 공백 없이 1~10자로 입력하세요." });
      if (!pin) return sendJson(res, 400, { error: "비밀번호는 숫자 4자리여야 합니다." });

      const passwordHash = await bcrypt.hash(pin, 10);
      try {
        const result = await db.query(
          `
          INSERT INTO users (nickname, nickname_norm, password_hash)
          VALUES ($1, LOWER($1), $2)
          RETURNING id, nickname, score, wins, losses, draws
          `,
          [nickname, passwordHash]
        );
        const token = randomUUID();
        sessions.set(token, { userId: result.rows[0].id });
        setSessionCookie(res, token);
        return sendJson(res, 201, { user: publicUser(result.rows[0]) });
      } catch (error) {
        if (error.code === "23505") return sendJson(res, 409, { error: "이미 사용 중인 닉네임입니다." });
        throw error;
      }
    }

    if (req.method === "POST" && req.url === "/api/login") {
      requireDb();
      const body = await readBody(req);
      const nickname = validateNickname(body.nickname);
      const pin = validatePin(body.password);
      if (!nickname || !pin) return sendJson(res, 400, { error: "닉네임과 숫자 4자리 비밀번호를 입력하세요." });

      const result = await db.query("SELECT * FROM users WHERE nickname_norm = LOWER($1)", [nickname]);
      const user = result.rows[0];
      if (!user || !(await bcrypt.compare(pin, user.password_hash))) {
        return sendJson(res, 401, { error: "닉네임 또는 비밀번호가 맞지 않습니다." });
      }

      const token = randomUUID();
      sessions.set(token, { userId: user.id });
      setSessionCookie(res, token);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === "POST" && req.url === "/api/logout") {
      const token = parseCookies(req).gunmanSession;
      if (token) sessions.delete(token);
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && req.url === "/api/me") {
      const user = await currentUser(req);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === "GET" && req.url === "/api/rankings") {
      requireDb();
      const result = await db.query(
        "SELECT nickname, score, wins, losses FROM users ORDER BY score DESC, wins DESC, nickname ASC LIMIT 10"
      );
      return sendJson(res, 200, { rankings: result.rows });
    }

    if (req.method === "POST" && req.url === "/api/random-match") {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: "로그인이 필요합니다." });
      const body = await readBody(req);

      if (waitingMatch && waitingMatch.user.id !== user.id) {
        const matched = makeMatchedRoom(waitingMatch, { user, appearance: body.appearance });
        matchmakingTickets.set(waitingMatch.ticket, { status: "matched", code: matched.room.code, playerId: matched.p1.id });
        waitingMatch = null;
        return sendJson(res, 200, { status: "matched", code: matched.room.code, playerId: matched.p2.id });
      }

      const ticket = randomUUID();
      waitingMatch = { ticket, user, appearance: body.appearance, createdAt: Date.now() };
      matchmakingTickets.set(ticket, { status: "waiting" });
      return sendJson(res, 200, { status: "waiting", ticket });
    }

    if (req.method === "POST" && req.url === "/api/random-match-status") {
      const body = await readBody(req);
      const ticket = String(body.ticket || "");
      const status = matchmakingTickets.get(ticket);
      if (!status) return sendJson(res, 404, { error: "대기열 정보를 찾을 수 없습니다." });
      return sendJson(res, 200, status);
    }

    if (req.method === "POST" && req.url === "/api/cancel-random-match") {
      const body = await readBody(req);
      const ticket = String(body.ticket || "");
      if (waitingMatch && waitingMatch.ticket === ticket) waitingMatch = null;
      matchmakingTickets.delete(ticket);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/rooms") {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: "로그인이 필요합니다." });
      const body = await readBody(req);
      const code = roomCodeFromInput(body.code);
      if (!code) return sendJson(res, 400, { error: "방 코드는 비어 있거나 중복되지 않는 4자리 숫자여야 합니다." });
      const player = makePlayer(user, body.appearance);
      const room = makeRoom({
        code,
        status: "waiting",
        message: "상대가 들어오기를 기다리는 중입니다.",
        players: [player]
      });
      player.clients = new Set();
      rooms.set(code, room);
      return sendJson(res, 201, { code, playerId: player.id });
    }

    if (req.method === "POST" && req.url === "/api/ai-room") {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: "로그인이 필요합니다." });
      const body = await readBody(req);
      const code = roomCodeFromInput(body.code);
      if (!code) return sendJson(res, 400, { error: "방 코드는 비어 있거나 중복되지 않는 4자리 숫자여야 합니다." });
      const player = makePlayer(user, body.appearance);
      const ai = makeAiPlayer();
      const room = makeRoom({
        code,
        status: "playing",
        message: "1라운드 행동을 선택하세요.",
        players: [player, ai]
      });
      player.clients = new Set();
      rooms.set(code, room);
      startTurnTimer(room);
      return sendJson(res, 201, { code, playerId: player.id });
    }

    if (req.method === "POST" && req.url === "/api/join") {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: "로그인이 필요합니다." });
      const body = await readBody(req);
      const room = rooms.get(String(body.code || "").trim());
      if (!room) return sendJson(res, 404, { error: "방을 찾을 수 없습니다." });
      if (room.players.length >= 2) return sendJson(res, 409, { error: "방이 가득 찼습니다." });

      const player = makePlayer(user, body.appearance);
      player.clients = new Set();
      room.players.push(player);
      room.status = "playing";
      room.waitingSince = null;
      room.message = "1라운드 행동을 선택하세요.";
      startTurnTimer(room);
      broadcast(room);
      return sendJson(res, 200, { code: room.code, playerId: player.id });
    }

    if (req.method === "POST" && req.url === "/api/action") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 404, { error: "참가 정보를 찾을 수 없습니다." });
      if (room.status !== "playing") return sendJson(res, 409, { error: "지금은 행동을 선택할 수 없습니다." });
      if (!ACTIONS[body.action]) return sendJson(res, 400, { error: "알 수 없는 행동입니다." });

      const action = ACTIONS[body.action];
      if (action.cost && player.bullets < action.cost) {
        return sendJson(res, 400, { error: "총알이 부족합니다." });
      }

      player.choice = body.action;
      chooseAiAction(room);
      if (room.players.every(item => item.choice)) {
        await resolveRound(room);
      }
      broadcast(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/chat") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 404, { error: "참가 정보를 찾을 수 없습니다." });
      if (!addChatMessage(room, player, body.text)) return sendJson(res, 400, { error: "메시지를 입력하세요." });
      broadcast(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/emote") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 404, { error: "참가 정보를 찾을 수 없습니다." });
      if (!setEmote(room, player, body.emote)) return sendJson(res, 400, { error: "알 수 없는 감정표현입니다." });
      broadcast(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/leave") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 200, { ok: true });

      if (room.status === "playing") {
        const opponent = room.players.find(item => item !== player);
        if (opponent) {
          clearTurnTimer(room);
          await applyWin(room, opponent, player);
          room.result = {
            round: room.round,
            p1: { id: room.players[0].id, name: room.players[0].name, action: room.players[0] === player ? "나감" : "승리" },
            p2: { id: room.players[1].id, name: room.players[1].name, action: room.players[1] === player ? "나감" : "승리" },
            winnerId: opponent.id,
            loserId: player.id,
            defeatBy: "leave"
          };
          room.status = "gameover";
          room.restartRequests.clear();
          room.message = `${player.name} 나감! ${opponent.name} 승리!`;
          broadcast(room);
          if (opponent.isAi) {
            deleteRoom(room);
          } else {
            room.players = room.players.filter(item => item !== player);
          }
          return sendJson(res, 200, { ok: true });
        }
      }

      removePlayer(room, player);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/restart") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 404, { error: "참가 정보를 찾을 수 없습니다." });
      if (room.status !== "gameover") return sendJson(res, 409, { error: "아직 다시 시작할 수 없습니다." });

      room.restartRequests.add(player.id);
      const humanPlayers = room.players.filter(item => !item.isAi);
      const everyoneReady = humanPlayers.every(item => room.restartRequests.has(item.id));
      if (everyoneReady) {
        resetRoom(room);
      } else {
        room.message = `${player.name} 다시 시작 준비 완료. 상대를 기다리는 중입니다.`;
        broadcast(room);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && req.url === "/api/rooms") {
      return sendJson(res, 200, { rooms: publicRoomList() });
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    return sendJson(res, error.status || 400, { error: error.message || "요청을 처리할 수 없습니다." });
  }
}

function handleEvents(req, res, url) {
  const code = url.searchParams.get("code");
  const playerId = url.searchParams.get("playerId");
  const { room, player } = findRoomAndPlayer(code, playerId);

  if (!room || !player) {
    res.writeHead(404);
    res.end();
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });

  player.clients.add(res);
  res.write(`data: ${JSON.stringify(publicState(room, player.id))}\n\n`);
  broadcast(room);

  req.on("close", () => {
    player.clients.delete(res);
    broadcast(room);
  });
}

function serveStatic(req, res) {
  const requestedPath = decodeURIComponent(req.url.split("?")[0]);
  const filePath = path.normalize(path.join(PUBLIC_DIR, requestedPath === "/" ? "index.html" : requestedPath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    res.writeHead(200, { "content-type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith("/api/")) return handleApi(req, res);
  if (url.pathname === "/events") return handleEvents(req, res, url);
  return serveStatic(req, res);
});

initDb()
  .then(() => {
    setInterval(cleanupIdleRooms, 30_000);
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`총알맨 서버 실행: http://localhost:${PORT}`);
    });
  })
  .catch(error => {
    console.error("DB 초기화 실패:", error);
    process.exit(1);
  });
