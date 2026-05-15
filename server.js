const http = require("http");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

const PORT = Number(process.env.PORT || 5721);
const PUBLIC_DIR = path.join(__dirname, "public");

const rooms = new Map();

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

function makePlayer(name, appearance) {
  return {
    id: randomUUID(),
    name: String(name || "플레이어").slice(0, 16),
    appearance: sanitizeAppearance(appearance),
    stats: { wins: 0, losses: 0, draws: 0 },
    bullets: 0,
    choice: null
  };
}

function makeAiPlayer() {
  const player = makePlayer("AI", { color: "purple", shape: "square" });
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
    chatMessages: room.chatMessages,
    emote: room.emote,
    you: you
      ? {
          id: you.id,
          name: you.name,
          appearance: you.appearance,
          stats: you.stats,
          bullets: you.bullets,
          connected: you.clients.size > 0,
          ready: Boolean(you.choice)
        }
      : null,
    players: room.players.map(player => ({
      id: player.id,
      name: player.name,
      appearance: player.appearance,
      stats: player.stats,
      bullets: player.bullets,
      connected: player.clients.size > 0,
      ready: Boolean(player.choice)
    }))
  };
}

function makeRoom({ code, status, message, players }) {
  return {
    code,
    createdAt: Date.now(),
    status,
    round: 1,
    message,
    result: null,
    chatMessages: [],
    emote: null,
    players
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

function findRoomAndPlayer(code, playerId) {
  const room = rooms.get(String(code || "").trim());
  if (!room) return {};
  const player = room.players.find(item => item.id === playerId);
  return { room, player };
}

function resetRoom(room) {
  room.status = room.players.length === 2 ? "playing" : "waiting";
  room.round = 1;
  room.message = room.status === "playing" ? "1라운드 행동을 선택하세요." : "상대가 들어오기를 기다리는 중입니다.";
  room.result = null;
  for (const player of room.players) {
    player.bullets = 0;
    player.choice = null;
  }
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
    rooms.delete(room.code);
    return;
  }

  room.status = room.players.length === 2 ? "playing" : "waiting";
  room.round = 1;
  room.result = null;
  room.message = room.status === "playing" ? "1라운드 행동을 선택하세요." : "상대가 나갔습니다. 새 상대를 기다리는 중입니다.";
  for (const remaining of room.players) {
    remaining.choice = null;
    remaining.bullets = 0;
  }
  broadcast(room);
}

function legalActions(player) {
  return Object.entries(ACTIONS)
    .filter(([, action]) => !action.cost || player.bullets >= action.cost)
    .map(([key]) => key);
}

function chooseAiAction(room) {
  const ai = room.players.find(player => player.isAi);
  if (!ai || ai.choice) return;

  const opponent = room.players.find(player => player !== ai);
  const choices = legalActions(ai);

  if (opponent && opponent.choice === "reload" && ai.bullets >= 1) {
    ai.choice = "gun";
    return;
  }

  ai.choice = choices[Math.floor(Math.random() * choices.length)];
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

function resolveRound(room) {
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
    p1.stats.draws += 1;
    p2.stats.draws += 1;
    room.status = "gameover";
    room.message = "동시에 공격이 성공해서 무승부입니다.";
    return;
  }

  if (p1Wins || p2Wins) {
    winner.stats.wins += 1;
    loser.stats.losses += 1;
    room.status = "gameover";
    room.message = `${p1Wins ? p1.name : p2.name} 승리!`;
    return;
  }

  room.round += 1;
  room.message = `${room.round}라운드 행동을 선택하세요.`;
}

async function handleApi(req, res) {
  try {
    if (req.method === "POST" && req.url === "/api/rooms") {
      const body = await readBody(req);
      const code = roomCodeFromInput(body.code);
      if (!code) return sendJson(res, 400, { error: "방 코드는 비어 있거나 중복되지 않는 4자리 숫자여야 합니다." });
      const player = makePlayer(body.name, body.appearance);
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
      const body = await readBody(req);
      const code = roomCodeFromInput(body.code);
      if (!code) return sendJson(res, 400, { error: "방 코드는 비어 있거나 중복되지 않는 4자리 숫자여야 합니다." });
      const player = makePlayer(body.name, body.appearance);
      const ai = makeAiPlayer();
      const room = makeRoom({
        code,
        status: "playing",
        message: "1라운드 행동을 선택하세요.",
        players: [player, ai]
      });
      player.clients = new Set();
      rooms.set(code, room);
      return sendJson(res, 201, { code, playerId: player.id });
    }

    if (req.method === "POST" && req.url === "/api/join") {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || "").trim());
      if (!room) return sendJson(res, 404, { error: "방을 찾을 수 없습니다." });
      if (room.players.length >= 2) return sendJson(res, 409, { error: "방이 가득 찼습니다." });

      const player = makePlayer(body.name, body.appearance);
      player.clients = new Set();
      room.players.push(player);
      room.status = "playing";
      room.message = "1라운드 행동을 선택하세요.";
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
        resolveRound(room);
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
      removePlayer(room, player);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/restart") {
      const body = await readBody(req);
      const { room, player } = findRoomAndPlayer(body.code, body.playerId);
      if (!room || !player) return sendJson(res, 404, { error: "참가 정보를 찾을 수 없습니다." });
      resetRoom(room);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && req.url === "/api/rooms") {
      return sendJson(res, 200, { rooms: publicRoomList() });
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    return sendJson(res, 400, { error: "요청을 처리할 수 없습니다." });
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

server.listen(PORT, "0.0.0.0", () => {
  console.log(`총알맨 서버 실행: http://localhost:${PORT}`);
});
