const lobby = document.querySelector("#lobby");
const game = document.querySelector("#game");
const authTitle = document.querySelector("#authTitle");
const authForm = document.querySelector("#authForm");
const nicknameInput = document.querySelector("#nicknameInput");
const passwordInput = document.querySelector("#passwordInput");
const loginBtn = document.querySelector("#loginBtn");
const signupBtn = document.querySelector("#signupBtn");
const logoutBtn = document.querySelector("#logoutBtn");
const userSummary = document.querySelector("#userSummary");
const createCodeInput = document.querySelector("#createCodeInput");
const codeInput = document.querySelector("#codeInput");
const colorInput = document.querySelector("#colorInput");
const shapeInput = document.querySelector("#shapeInput");
const previewFighter = document.querySelector("#previewFighter");
const lobbyError = document.querySelector("#lobbyError");
const gameError = document.querySelector("#gameError");
const createBtn = document.querySelector("#createBtn");
const aiBtn = document.querySelector("#aiBtn");
const randomMatchBtn = document.querySelector("#randomMatchBtn");
const joinBtn = document.querySelector("#joinBtn");
const refreshRoomsBtn = document.querySelector("#refreshRoomsBtn");
const refreshRankingsBtn = document.querySelector("#refreshRankingsBtn");
const roomList = document.querySelector("#roomList");
const rankingList = document.querySelector("#rankingList");
const copyBtn = document.querySelector("#copyBtn");
const leaveBtn = document.querySelector("#leaveBtn");
const restartBtn = document.querySelector("#restartBtn");
const chatMessages = document.querySelector("#chatMessages");
const chatInput = document.querySelector("#chatInput");
const chatSendBtn = document.querySelector("#chatSendBtn");
const emoteButtons = document.querySelector("#emoteButtons");
const actionButtons = [...document.querySelectorAll("[data-action]")];
const myCard = document.querySelector("#myCard");
const opponentCard = document.querySelector("#opponentCard");
const arena = document.querySelector("#arena");
const myBubble = document.querySelector("#myBubble");
const opponentBubble = document.querySelector("#opponentBubble");
const myEmote = document.querySelector("#myEmote");
const opponentEmote = document.querySelector("#opponentEmote");

let session = JSON.parse(localStorage.getItem("gunmanSession") || "null");
let events = null;
let currentState = null;
let lastResultRound = 0;
let roomListTimer = null;
let lastEmoteId = null;
let lastChatId = null;
let currentUser = null;
let randomMatchTicket = null;
let randomMatchTimer = null;
let roundTimer = null;

const actionMarks = {
  장전: "장전",
  총: "총",
  가스: "가스",
  총방어: "총방",
  가스방어: "가스방"
};

const effectClasses = ["effect-reload", "effect-gun", "effect-gas", "effect-shield", "effect-mask"];
const stateClasses = ["winner", "dead", "dead-gun", "dead-gas"];
const shapeClasses = ["shape-round", "shape-square", "shape-slim"];

const colorValues = {
  cyan: "#32c8c8",
  red: "#d94b4b",
  yellow: "#e6b422",
  purple: "#9b6cff"
};

const actionEffects = {
  장전: "effect-reload",
  총: "effect-gun",
  가스: "effect-gas",
  총방어: "effect-shield",
  가스방어: "effect-mask"
};

function selectedAppearance() {
  return {
    color: colorInput.value,
    shape: shapeInput.value
  };
}

function applyFighterAppearance(fighter, appearance = {}) {
  const color = colorValues[appearance.color] || colorValues.cyan;
  fighter.style.setProperty("--fighter-color", color);
  fighter.classList.remove(...shapeClasses);
  fighter.classList.add(`shape-${appearance.shape || "round"}`);
}

function applyAppearance(card, appearance = {}) {
  applyFighterAppearance(card.querySelector(".fighter"), appearance);
}

function updatePreview() {
  applyFighterAppearance(previewFighter, selectedAppearance());
}

function recordText(stats = {}) {
  return `${stats.wins || 0}승 ${stats.losses || 0}패`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

async function api(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "요청 실패");
  return data;
}

async function getJson(path) {
  const response = await fetch(path);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "요청 실패");
  return data;
}

function saveSession(nextSession) {
  session = nextSession;
  localStorage.setItem("gunmanSession", JSON.stringify(session));
}

function setUser(user) {
  currentUser = user;
  const loggedIn = Boolean(user);
  authTitle.textContent = loggedIn ? "로그인됨" : "로그인";
  authForm.classList.toggle("hidden", loggedIn);
  logoutBtn.classList.toggle("hidden", !loggedIn);
  userSummary.classList.toggle("hidden", !loggedIn);
  userSummary.textContent = loggedIn ? `${user.nickname} · ${user.score}점 · ${user.wins}승 ${user.losses}패` : "";
  createBtn.disabled = !loggedIn;
  aiBtn.disabled = !loggedIn;
  randomMatchBtn.disabled = !loggedIn;
  joinBtn.disabled = !loggedIn;
}

function clearSession() {
  session = null;
  currentState = null;
  lastResultRound = 0;
  localStorage.removeItem("gunmanSession");
  if (events) {
    events.close();
    events = null;
  }
  if (roundTimer) {
    clearInterval(roundTimer);
    roundTimer = null;
  }
}

function showLobby() {
  clearSession();
  lobby.classList.remove("hidden");
  game.classList.add("hidden");
  lobbyError.textContent = "";
  gameError.textContent = "";
  startRoomListRefresh();
  cancelRandomMatch();
}

function connect() {
  if (!session) return;
  if (events) events.close();
  stopRoomListRefresh();

  events = new EventSource(`/events?code=${encodeURIComponent(session.code)}&playerId=${encodeURIComponent(session.playerId)}`);
  events.onmessage = event => render(JSON.parse(event.data));
  events.onerror = () => {
    gameError.textContent = "서버 연결이 끊겼습니다. 새로고침하거나 다시 입장하세요.";
  };
}

function roomStatusText(room) {
  if (room.aiRoom) return "AI 대전 중";
  if (room.joinable) return "입장 가능";
  if (room.status === "gameover") return "게임 종료";
  if (room.status === "playing") return "대전 중";
  return "대기 중";
}

function renderRoomList(rooms) {
  if (!rooms.length) {
    roomList.innerHTML = '<p class="empty-room-list">열린 방이 없습니다.</p>';
    return;
  }

  roomList.innerHTML = rooms.map(room => `
    <article class="room-item">
      <div>
        <strong>${escapeHtml(room.code)}</strong>
        <p>${room.players.length ? room.players.map(escapeHtml).join(", ") : "대기 중"} · ${room.playerCount}/${room.maxPlayers}명 · ${roomStatusText(room)}</p>
      </div>
      <button class="room-join-btn" data-room-code="${escapeHtml(room.code)}" ${room.joinable ? "" : "disabled"}>입장</button>
    </article>
  `).join("");
}

function renderRankings(rankings) {
  if (!rankings.length) {
    rankingList.innerHTML = '<p class="empty-room-list">아직 랭킹이 없습니다.</p>';
    return;
  }

  rankingList.innerHTML = rankings.map((user, index) => `
    <article class="ranking-item">
      <strong>${index + 1}</strong>
      <span>${escapeHtml(user.nickname)}</span>
      <b>${user.score}점</b>
      <small>${user.wins || 0}승 ${user.losses || 0}패</small>
    </article>
  `).join("");
}

async function loadRoomList() {
  if (session) return;
  try {
    const data = await getJson("/api/rooms");
    renderRoomList(data.rooms);
  } catch (error) {
    roomList.innerHTML = '<p class="empty-room-list">방 리스트를 불러올 수 없습니다.</p>';
  }
}

async function loadRankings() {
  try {
    const data = await getJson("/api/rankings");
    renderRankings(data.rankings);
  } catch (error) {
    rankingList.innerHTML = '<p class="empty-room-list">랭킹을 불러올 수 없습니다.</p>';
  }
}

function startRoomListRefresh() {
  if (roomListTimer) return;
  loadRoomList();
  roomListTimer = setInterval(loadRoomList, 3000);
}

function stopRoomListRefresh() {
  if (!roomListTimer) return;
  clearInterval(roomListTimer);
  roomListTimer = null;
}

function render(state) {
  currentState = state;
  lobby.classList.add("hidden");
  game.classList.remove("hidden");
  gameError.textContent = "";

  const you = state.you;
  const opponent = state.players.find(player => player.id !== you.id);

  document.querySelector("#roomCode").textContent = state.code;
  document.querySelector("#roundLabel").textContent = `${state.round}라운드`;
  document.querySelector("#message").textContent = state.message;
  document.querySelector("#myName").textContent = you.name;
  document.querySelector("#myScore").textContent = `${you.score}점`;
  document.querySelector("#myRecord").textContent = recordText(you.stats);
  document.querySelector("#myBullets").textContent = you.bullets;
  document.querySelector("#myReady").textContent = you.ready ? "선택 완료" : "선택 전";
  document.querySelector("#myAmmoDots").innerHTML = ammoDots(you.bullets);

  document.querySelector("#opponentName").textContent = opponent ? opponent.name : "대기 중";
  document.querySelector("#opponentScore").textContent = opponent ? `${opponent.score}점` : "-";
  document.querySelector("#opponentRecord").textContent = opponent ? recordText(opponent.stats) : "0승 0패";
  document.querySelector("#opponentBullets").textContent = opponent ? opponent.bullets : 0;
  document.querySelector("#opponentReady").textContent = opponent
    ? opponent.ready ? "선택 완료" : "선택 전"
    : "대기 중";
  document.querySelector("#opponentAmmoDots").innerHTML = ammoDots(opponent ? opponent.bullets : 0);

  document.querySelector("#resultText").textContent = state.result
    ? `${state.result.round}라운드: ${state.result.p1.name} ${state.result.p1.action} / ${state.result.p2.name} ${state.result.p2.action}`
    : "";

  applyAppearance(myCard, you.appearance);
  applyAppearance(opponentCard, opponent ? opponent.appearance : { color: "cyan", shape: "round" });
  updateDuel(state, opponent);
  renderChat(state);
  updateChatBubble(state);
  updateEmote(state);
  updateRoundTimer(state);
  restartBtn.classList.toggle("hidden", state.status !== "gameover");
  updateRestartButton(state, opponent);
  updateActionButtons(state);
}

function updateRoundTimer(state) {
  if (roundTimer) clearInterval(roundTimer);

  const roundLabel = document.querySelector("#roundLabel");
  if (state.status !== "playing" || !state.turnDeadline) {
    roundLabel.textContent = `${state.round}라운드`;
    return;
  }

  const renderTime = () => {
    const seconds = Math.max(0, Math.ceil((state.turnDeadline - Date.now()) / 1000));
    roundLabel.textContent = `${state.round}라운드 · ${seconds}초`;
  };
  renderTime();
  roundTimer = setInterval(renderTime, 250);
}

function updateRestartButton(state, opponent) {
  if (state.status !== "gameover") {
    restartBtn.disabled = false;
    restartBtn.textContent = "다시 시작";
    return;
  }

  if (state.you.restartReady) {
    restartBtn.disabled = true;
    restartBtn.textContent = opponent && !opponent.restartReady ? "상대 대기 중" : "준비 완료";
    return;
  }

  restartBtn.disabled = false;
  restartBtn.textContent = opponent && opponent.restartReady ? "나도 다시 시작" : "다시 시작";
}

function renderChat(state) {
  if (!state.chatMessages.length) {
    chatMessages.innerHTML = '<p class="empty-chat">아직 채팅이 없습니다.</p>';
    return;
  }

  chatMessages.innerHTML = state.chatMessages.map(message => `
    <p class="chat-message ${message.playerId === state.you.id ? "mine" : ""}">
      <strong>${escapeHtml(message.name)}</strong>
      <span>${escapeHtml(message.text)}</span>
    </p>
  `).join("");
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function updateChatBubble(state) {
  const latestMessage = state.chatMessages[state.chatMessages.length - 1];
  if (!latestMessage || latestMessage.id === lastChatId) return;
  lastChatId = latestMessage.id;

  const targetBubble = latestMessage.playerId === state.you.id ? myBubble : opponentBubble;
  targetBubble.textContent = latestMessage.text;
  targetBubble.classList.remove("show");
  void targetBubble.offsetWidth;
  targetBubble.classList.add("show");
}

function updateEmote(state) {
  if (!state.emote || state.emote.id === lastEmoteId) return;
  lastEmoteId = state.emote.id;

  const targetEmote = state.emote.playerId === state.you.id ? myEmote : opponentEmote;
  targetEmote.textContent = state.emote.value;
  targetEmote.classList.remove("show");
  void targetEmote.offsetWidth;
  targetEmote.classList.add("show");
}

function ammoDots(count) {
  return Array.from({ length: Math.min(count, 6) }, () => '<span class="ammo-dot"></span>').join("");
}

function updateDuel(state, opponent) {
  myCard.classList.toggle("ready", state.you.ready);
  opponentCard.classList.toggle("ready", Boolean(opponent && opponent.ready));
  myCard.classList.remove(...stateClasses);
  opponentCard.classList.remove(...stateClasses);
  document.querySelector("#myDeathLabel").textContent = "";
  document.querySelector("#opponentDeathLabel").textContent = "";

  const myLastAction = document.querySelector("#myLastAction");
  const opponentLastAction = document.querySelector("#opponentLastAction");
  myCard.classList.remove(...effectClasses);
  opponentCard.classList.remove(...effectClasses);

  if (!state.result) {
    myLastAction.textContent = "?";
    opponentLastAction.textContent = "?";
    return;
  }

  const resultPlayers = [state.result.p1, state.result.p2];
  const mine = resultPlayers.find(player => player.id === state.you.id);
  const theirs = resultPlayers.find(player => player.id !== state.you.id);
  myLastAction.textContent = actionMarks[mine.action] || mine.action;
  opponentLastAction.textContent = actionMarks[theirs.action] || theirs.action;

  if (state.result.round !== lastResultRound) {
    lastResultRound = state.result.round;
    arena.classList.remove("flash");
    myCard.classList.remove(...effectClasses);
    opponentCard.classList.remove(...effectClasses);
    void arena.offsetWidth;
    arena.classList.add("flash");
    myCard.classList.add(actionEffects[mine.action]);
    opponentCard.classList.add(actionEffects[theirs.action]);
  }

  if (state.status === "gameover") {
    const myWon = state.result.winnerId === state.you.id;
    const opponentWon = opponent && state.result.winnerId === opponent.id;
    const myDead = state.result.loserId === state.you.id;
    const opponentDead = opponent && state.result.loserId === opponent.id;
    const deathClass = state.result.defeatBy === "gas" ? "dead-gas" : "dead-gun";
    const deathText = {
      gas: "가스에 당함",
      gun: "총에 맞음",
      timeout: "시간 초과",
      leave: "나감"
    }[state.result.defeatBy] || "패배";

    myCard.classList.toggle("winner", myWon);
    opponentCard.classList.toggle("winner", opponentWon);
    myCard.classList.toggle("dead", myDead);
    opponentCard.classList.toggle("dead", opponentDead);
    if (myDead) {
      myCard.classList.add(deathClass);
      document.querySelector("#myDeathLabel").textContent = deathText;
    }
    if (opponentDead) {
      opponentCard.classList.add(deathClass);
      document.querySelector("#opponentDeathLabel").textContent = deathText;
    }
  }
}

function updateActionButtons(state) {
  const disabled = state.status !== "playing" || state.you.ready;
  for (const button of actionButtons) {
    const action = button.dataset.action;
    let blocked = disabled;
    if (action === "gun" && state.you.bullets < 1) blocked = true;
    if (action === "gas" && state.you.bullets < 2) blocked = true;
    button.disabled = blocked;
  }
}

async function createRoom() {
  lobbyError.textContent = "";
  try {
    const data = await api("/api/rooms", {
      code: createCodeInput.value.trim(),
      appearance: selectedAppearance()
    });
    saveSession(data);
    connect();
    loadRoomList();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function createAiRoom() {
  lobbyError.textContent = "";
  try {
    const data = await api("/api/ai-room", {
      code: createCodeInput.value.trim(),
      appearance: selectedAppearance()
    });
    saveSession(data);
    connect();
    loadRoomList();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function joinRoom() {
  lobbyError.textContent = "";
  try {
    const data = await api("/api/join", {
      code: codeInput.value.trim(),
      appearance: selectedAppearance()
    });
    saveSession(data);
    connect();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function randomMatch() {
  if (randomMatchTicket) {
    await cancelRandomMatch();
    return;
  }

  lobbyError.textContent = "";
  try {
    const data = await api("/api/random-match", { appearance: selectedAppearance() });
    if (data.status === "matched") {
      saveSession({ code: data.code, playerId: data.playerId });
      connect();
      return;
    }

    randomMatchTicket = data.ticket;
    randomMatchBtn.textContent = "매칭 취소";
    lobbyError.textContent = "상대를 찾는 중입니다.";
    randomMatchTimer = setInterval(checkRandomMatch, 1200);
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function checkRandomMatch() {
  if (!randomMatchTicket) return;
  try {
    const data = await api("/api/random-match-status", { ticket: randomMatchTicket });
    if (data.status !== "matched") return;
    randomMatchTicket = null;
    clearInterval(randomMatchTimer);
    randomMatchTimer = null;
    randomMatchBtn.textContent = "랜덤 매칭";
    saveSession({ code: data.code, playerId: data.playerId });
    connect();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function cancelRandomMatch() {
  if (!randomMatchTicket) return;
  const ticket = randomMatchTicket;
  randomMatchTicket = null;
  if (randomMatchTimer) clearInterval(randomMatchTimer);
  randomMatchTimer = null;
  randomMatchBtn.textContent = "랜덤 매칭";
  await api("/api/cancel-random-match", { ticket }).catch(() => {});
}

async function login() {
  lobbyError.textContent = "";
  try {
    const data = await api("/api/login", {
      nickname: nicknameInput.value.trim(),
      password: passwordInput.value.trim()
    });
    passwordInput.value = "";
    setUser(data.user);
    loadRankings();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function signup() {
  lobbyError.textContent = "";
  try {
    const data = await api("/api/signup", {
      nickname: nicknameInput.value.trim(),
      password: passwordInput.value.trim()
    });
    passwordInput.value = "";
    setUser(data.user);
    loadRankings();
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

async function logout() {
  await cancelRandomMatch();
  await api("/api/logout", {}).catch(() => {});
  setUser(null);
}

function joinListedRoom(code) {
  codeInput.value = code;
  joinRoom();
}

async function chooseAction(action) {
  if (!session || !currentState) return;
  gameError.textContent = "";
  try {
    actionButtons.forEach(button => {
      button.disabled = true;
    });
    await api("/api/action", { ...session, action });
  } catch (error) {
    gameError.textContent = error.message;
    updateActionButtons(currentState);
  }
}

async function restart() {
  if (!session) return;
  gameError.textContent = "";
  try {
    await api("/api/restart", session);
  } catch (error) {
    gameError.textContent = error.message;
  }
}

async function sendChat() {
  if (!session) return;
  const text = chatInput.value.trim();
  if (!text) return;

  chatInput.value = "";
  gameError.textContent = "";
  try {
    await api("/api/chat", { ...session, text });
  } catch (error) {
    gameError.textContent = error.message;
  }
}

async function sendEmote(emote) {
  if (!session) return;
  gameError.textContent = "";
  try {
    await api("/api/emote", { ...session, emote });
  } catch (error) {
    gameError.textContent = error.message;
  }
}

async function leaveRoom() {
  if (!session) {
    showLobby();
    return;
  }

  const leavingSession = session;
  showLobby();
  try {
    await api("/api/leave", leavingSession);
  } catch (error) {
    lobbyError.textContent = error.message;
  }
}

createBtn.addEventListener("click", createRoom);
aiBtn.addEventListener("click", createAiRoom);
randomMatchBtn.addEventListener("click", randomMatch);
joinBtn.addEventListener("click", joinRoom);
refreshRoomsBtn.addEventListener("click", loadRoomList);
refreshRankingsBtn.addEventListener("click", loadRankings);
loginBtn.addEventListener("click", login);
signupBtn.addEventListener("click", signup);
logoutBtn.addEventListener("click", logout);
restartBtn.addEventListener("click", restart);
leaveBtn.addEventListener("click", leaveRoom);
chatSendBtn.addEventListener("click", sendChat);
copyBtn.addEventListener("click", async () => {
  if (!currentState) return;
  await navigator.clipboard.writeText(currentState.code);
  copyBtn.textContent = "완료";
  setTimeout(() => {
    copyBtn.textContent = "복사";
  }, 900);
});

for (const button of actionButtons) {
  button.addEventListener("click", () => chooseAction(button.dataset.action));
}

emoteButtons.addEventListener("click", event => {
  const button = event.target.closest("[data-emote]");
  if (!button) return;
  sendEmote(button.dataset.emote);
});

chatInput.addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  sendChat();
});

roomList.addEventListener("click", event => {
  const button = event.target.closest("[data-room-code]");
  if (!button || button.disabled) return;
  joinListedRoom(button.dataset.roomCode);
});

codeInput.addEventListener("input", () => {
  codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 4);
});

createCodeInput.addEventListener("input", () => {
  createCodeInput.value = createCodeInput.value.replace(/\D/g, "").slice(0, 4);
});

passwordInput.addEventListener("input", () => {
  passwordInput.value = passwordInput.value.replace(/\D/g, "").slice(0, 4);
});

passwordInput.addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  login();
});

colorInput.addEventListener("change", updatePreview);
shapeInput.addEventListener("change", updatePreview);

updatePreview();
setUser(null);
getJson("/api/me").then(data => setUser(data.user)).catch(() => setUser(null));
loadRankings();
if (session) {
  connect();
} else {
  startRoomListRefresh();
}
