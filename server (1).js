'use strict';

/* ============================================================
   BLOCKCRAFT MULTIPLAYER SERVER
   ------------------------------------------------------------
   Security model: the server is the ONLY source of truth.
   - Clients send small "intent" messages (move, break, place, hit, chat, skin).
   - The server validates every field (type, range, shape) before acting.
   - The server computes the actual effect (does this block exist? is this
     placement in reach? is this player allowed to move that far since the
     last tick?) and then broadcasts the RESULT to everyone.
   - A malicious or modified client can only ever propose; it cannot assert
     state. Worst case for a bad client: it gets disconnected.
   ============================================================ */

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------------- Config ----------------
const PORT = process.env.PORT || 8080;
// Optional: lock down which origins may open a WebSocket to this server.
// Leave empty to allow any origin (fine for a personal/hobby server behind
// your own reverse proxy). Example: ['https://yourdomain.com']
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const WORLD_SIZE = 56;
const HALF = WORLD_SIZE / 2;
const WORLD_HEIGHT = 34;
const MAX_PLAYERS = 40;
const REACH = 6.5;                 // must match client REACH + small slack
const MAX_MOVE_PER_TICK = 20;       // generous cap on distance/sec to stop teleport-speedhacks
const TICK_MS = 50;                 // 20Hz authoritative tick
const MAX_MSG_BYTES = 2048;         // hard cap on any single client message
const MAX_ACTIONS_PER_SEC = 20;     // block break/place/hit rate limit per player
const MAX_CHAT_PER_10S = 8;
const IDLE_TIMEOUT_MS = 20000;      // ping/pong heartbeat timeout
const NAME_MAX_LEN = 16;
const MAX_WORLD_EDITS = 200000;     // safety cap so the map can't grow unbounded in memory

const BLOCK_IDS = new Set([1,2,3,4,5,6,7,8]);
const SKIN_COLORS = ['#3b82c4','#c43b3b','#3bc46b','#c4b23b','#9b3bc4','#c4703b','#3bc4bb','#e0e0e0'];

// ---------------- World state (authoritative) ----------------
// Starts as a fresh procedurally generated world, same algorithm as the
// original single-player client, so first load looks identical.
let world = null;        // Map "x,y,z" -> blockId  (only edits are stored; base terrain is derived)
let worldEdits = 0;
let worldSeed = 1;

function freshWorldState(){
  world = new Map();
  worldEdits = 0;
  worldSeed = (Date.now() % 1000000) + 1;
}
freshWorldState();

// ---------------- Deterministic terrain (mirrors client-side generation) ----------------
function hash2(x,y){
  let n = Math.sin(x*127.1 + y*311.7) * 43758.5453123;
  return n - Math.floor(n);
}
function smoothNoise(x,y){
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const v00 = hash2(ix, iy), v10 = hash2(ix+1, iy);
  const v01 = hash2(ix, iy+1), v11 = hash2(ix+1, iy+1);
  const sx = fx*fx*(3-2*fx), sy = fy*fy*(3-2*fy);
  const a = v00 + (v10-v00)*sx;
  const b = v01 + (v11-v01)*sx;
  return a + (b-a)*sy;
}
function fractalNoise(x,y,octaves){
  let total=0, amp=1, freq=1, maxAmp=0;
  for (let i=0;i<octaves;i++){
    total += smoothNoise(x*freq, y*freq) * amp;
    maxAmp += amp;
    amp *= 0.5; freq *= 2;
  }
  return total / maxAmp;
}
function terrainHeight(x, z){
  const n = fractalNoise((x+1000)*0.045, (z+1000)*0.045, 4);
  return Math.floor(6 + n*10);
}
// Returns the *base* (unedited) block id at a position, or 0.
function baseBlockAt(x,y,z){
  if (x < -HALF || x >= HALF || z < -HALF || z >= HALF || y < 0 || y >= WORLD_HEIGHT) return 0;
  const h = terrainHeight(x,z);
  if (y <= h){
    if (y === h) return (h<=6) ? 4 : 1;
    if (y >= h-3) return (h<=6) ? 4 : 2;
    return 3;
  }
  if (h < 5 && y <= 5) return 8; // water fill
  return 0;
}
function getBlock(x,y,z){
  const k = x+','+y+','+z;
  if (world.has(k)) return world.get(k);
  return baseBlockAt(x,y,z);
}
function setBlock(x,y,z,id){
  const k = x+','+y+','+z;
  const base = baseBlockAt(x,y,z);
  if (id === base) world.delete(k); // no need to store an edit that matches generation
  else world.set(k, id);
  worldEdits = world.size;
}

// ---------------- Validation helpers ----------------
function isFiniteNum(v){ return typeof v === 'number' && Number.isFinite(v); }
function isInt(v){ return typeof v === 'number' && Number.isInteger(v); }
function clampNum(v, lo, hi){ return Math.max(lo, Math.min(hi, v)); }
function inWorldXYZ(x,y,z){
  return isInt(x) && isInt(y) && isInt(z) &&
    x >= -HALF-2 && x < HALF+2 && z >= -HALF-2 && z < HALF+2 && y >= -2 && y < WORLD_HEIGHT+2;
}
function sanitizeName(raw){
  if (typeof raw !== 'string') return 'Player';
  // Strip control chars and any HTML-significant characters; clients must
  // treat names as text (textContent), never innerHTML, but we scrub anyway
  // defense-in-depth against a modified/compromised client.
  let s = raw.replace(/[\u0000-\u001F\u007F<>&"'`]/g, '').trim();
  s = s.slice(0, NAME_MAX_LEN);
  if (!s) s = 'Player';
  return s;
}
function sanitizeSkin(raw){
  if (!isInt(raw)) return 0;
  return clampNum(raw, 0, SKIN_COLORS.length - 1);
}
function sanitizeChat(raw){
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return s.slice(0, 200);
}

// ---------------- HTTP (health check only; game is served by you however you like) ----------------
const httpServer = http.createServer((req, res) => {
  if (req.url === '/health'){
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end(JSON.stringify({ ok:true, players: clients.size, worldEdits }));
    return;
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({
  server: httpServer,
  path: '/ws', // matches the Caddyfile's `handle /ws { reverse_proxy ... }` block
  maxPayload: MAX_MSG_BYTES,
  verifyClient: (info, cb) => {
    if (ALLOWED_ORIGINS.length === 0) return cb(true);
    const origin = info.origin || info.req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) return cb(true);
    cb(false, 403, 'Origin not allowed');
  }
});

// ---------------- Connection state ----------------
const clients = new Map(); // ws -> player state

function makeId(){ return crypto.randomBytes(8).toString('hex'); }

function broadcast(obj, exceptWs){
  const msg = JSON.stringify(obj);
  for (const ws of clients.keys()){
    if (ws === exceptWs) continue;
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}
function sendTo(ws, obj){
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function publicPlayerState(p){
  return {
    id: p.id, name: p.name, skin: p.skin,
    x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch,
    hp: p.hp, mode: p.mode
  };
}

// ---------------- World mode (creative/survival) ----------------
let worldMode = 'creative'; // default when world is (re)created empty
function resetWorldIfEmpty(){
  if (clients.size === 0){
    freshWorldState();
    worldMode = 'creative';
    console.log('[world] reset (empty) — new seed', worldSeed);
  }
}

// ---------------- Connection handling ----------------
wss.on('connection', (ws, req) => {
  if (clients.size >= MAX_PLAYERS){
    sendTo(ws, { t:'error', message: 'Server full' });
    ws.close(1013, 'full');
    return;
  }

  const id = makeId();
  const player = {
    id, ws,
    name: 'Player',
    skin: 0,
    x: 0.5, y: terrainHeight(0,0)+3, z: 0.5,
    yaw: 0, pitch: 0,
    hp: 20,
    mode: worldMode,
    lastX: 0.5, lastY: 0, lastZ: 0.5, lastMoveTime: Date.now(),
    alive: true,
    isAlive: true, // heartbeat flag, distinct from game "alive"
    actionTimestamps: [],
    chatTimestamps: [],
    hasIntroduced: false, // true once we've received their 'hello' (real name/skin)
  };
  clients.set(ws, player);

  ws.on('pong', () => { player.isAlive = true; });

  sendTo(ws, {
    t: 'welcome',
    id,
    worldMode,
    worldSeed,
    worldSize: WORLD_SIZE,
    worldHeight: WORLD_HEIGHT,
    skinColors: SKIN_COLORS,
    edits: Array.from(world.entries()).map(([k,v]) => {
      const [x,y,z] = k.split(',').map(Number);
      return [x,y,z,v];
    }),
    players: Array.from(clients.values()).filter(p=>p!==player).map(publicPlayerState),
  });

  // NOTE: we intentionally do NOT broadcast playerJoin here yet. The name/skin
  // are still placeholders until the client's 'hello' arrives; broadcasting now
  // would let other clients briefly see "Player" instead of the real name,
  // and badly-ordered playerUpdate patches could get missed if a nametag DOM
  // element hadn't been created yet. We send playerJoin once 'hello' arrives
  // (see handleMessage), using the final name from the very first broadcast.
  broadcastPlayerCount();

  ws.on('message', (raw) => {
    let msg;
    try {
      if (raw.length > MAX_MSG_BYTES) throw new Error('too big');
      msg = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      return; // drop malformed input silently; do not crash, do not echo attacker input back
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    handleMessage(player, msg);
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (player.hasIntroduced) broadcast({ t:'playerLeave', id: player.id });
    broadcastPlayerCount();
    resetWorldIfEmpty();
  });
  ws.on('error', () => {});
});

function broadcastPlayerCount(){
  broadcast({ t:'playerCount', count: clients.size });
}

// ---------------- Rate limiting ----------------
function allowAction(player, bucket, maxPerWindow, windowMs){
  const now = Date.now();
  const arr = bucket;
  while (arr.length && now - arr[0] > windowMs) arr.shift();
  if (arr.length >= maxPerWindow) return false;
  arr.push(now);
  return true;
}

// ---------------- Message handlers ----------------
function handleMessage(player, msg){
  switch (msg.t){
    case 'hello': {
      player.name = sanitizeName(msg.name);
      player.skin = sanitizeSkin(msg.skin);
      if (!player.hasIntroduced){
        player.hasIntroduced = true;
        // First real introduction: tell everyone else this player now exists,
        // already carrying the correct name/skin (no placeholder ever shown).
        broadcast({ t:'playerJoin', player: publicPlayerState(player) }, player.ws);
      } else {
        // A later re-hello (e.g. changing skin mid-game) is just an update.
        broadcast({ t:'playerUpdate', id: player.id, name: player.name, skin: player.skin });
      }
      break;
    }
    case 'move': {
      if (!isFiniteNum(msg.x) || !isFiniteNum(msg.y) || !isFiniteNum(msg.z) ||
          !isFiniteNum(msg.yaw) || !isFiniteNum(msg.pitch)) return;
      const nx = clampNum(msg.x, -HALF-2, HALF+2);
      const ny = clampNum(msg.y, -20, WORLD_HEIGHT+5);
      const nz = clampNum(msg.z, -HALF-2, HALF+2);
      const now = Date.now();
      const dt = Math.max(0.001, (now - player.lastMoveTime) / 1000);
      const dist = Math.hypot(nx-player.lastX, ny-player.lastY, nz-player.lastZ);
      // speed cap: reject (clamp to last good pos) moves that imply an impossible speed,
      // e.g. a client trying to teleport across the map. We don't ban on one offense,
      // consistent abuse just keeps getting clamped so it cannot affect other players.
      if (dist / dt > MAX_MOVE_PER_TICK * 3){
        sendTo(player.ws, { t:'posCorrect', x: player.x, y: player.y, z: player.z });
      } else {
        player.x = nx; player.y = ny; player.z = nz;
      }
      player.yaw = clampNum(msg.yaw, -Math.PI*2, Math.PI*2);
      player.pitch = clampNum(msg.pitch, -Math.PI/2, Math.PI/2);
      player.lastX = player.x; player.lastY = player.y; player.lastZ = player.z;
      player.lastMoveTime = now;
      broadcast({ t:'playerMove', id: player.id, x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch }, player.ws);
      break;
    }
    case 'break':
    case 'place': {
      if (!allowAction(player, player.actionTimestamps, MAX_ACTIONS_PER_SEC, 1000)) return;
      if (!inWorldXYZ(msg.x, msg.y, msg.z)) return;
      const dist = Math.hypot(msg.x+0.5-player.x, msg.y+0.5-player.y, msg.z+0.5-player.z);
      if (dist > REACH) return; // server enforces reach; a client claiming a farther break/place is ignored

      if (msg.t === 'break'){
        const existing = getBlock(msg.x, msg.y, msg.z);
        if (existing === 0) return;
        if (worldEdits >= MAX_WORLD_EDITS) return;
        setBlock(msg.x, msg.y, msg.z, 0);
        broadcast({ t:'blockBreak', x: msg.x, y: msg.y, z: msg.z, by: player.id });
      } else {
        if (!BLOCK_IDS.has(msg.id)) return;
        if (getBlock(msg.x, msg.y, msg.z) !== 0) return;
        // don't allow placing a block inside any player's body (rough check, own + others)
        for (const p of clients.values()){
          if (Math.floor(p.x) === msg.x && p.y - 1.7 <= msg.y+1 && p.y + 0.3 >= msg.y && Math.floor(p.z) === msg.z) return;
        }
        if (worldEdits >= MAX_WORLD_EDITS) return;
        setBlock(msg.x, msg.y, msg.z, msg.id);
        broadcast({ t:'blockPlace', x: msg.x, y: msg.y, z: msg.z, id: msg.id, by: player.id });
      }
      break;
    }
    case 'hit': {
      // PvP: the attacker claims they hit targetId. Server verifies distance/reach
      // and that the target exists and is alive before applying any damage —
      // a client cannot directly set anyone's HP.
      if (!allowAction(player, player.actionTimestamps, MAX_ACTIONS_PER_SEC, 1000)) return;
      if (typeof msg.targetId !== 'string') return;
      if (player.mode !== 'survival') return; // PvP damage only matters in survival; still broadcast knockback visuals below
      let target = null;
      for (const p of clients.values()) if (p.id === msg.targetId) { target = p; break; }
      if (!target || !target.alive || target === player) return;
      const dist = Math.hypot(target.x-player.x, target.y-player.y, target.z-player.z);
      if (dist > REACH + 1.5) return;
      const dmg = clampNum(isFiniteNum(msg.damage) ? msg.damage : 2, 1, 4); // server clamps damage regardless of client claim
      target.hp = clampNum(target.hp - dmg, 0, 20);
      broadcast({ t:'playerHit', targetId: target.id, byId: player.id, hp: target.hp });
      if (target.hp <= 0){
        target.alive = false;
        broadcast({ t:'playerDown', id: target.id, byId: player.id });
        setTimeout(() => {
          if (!clients.has(target.ws)) return;
          target.hp = 20; target.alive = true;
          target.x = 0.5; target.y = terrainHeight(0,0)+3; target.z = 0.5;
          broadcast({ t:'playerRespawn', id: target.id, x: target.x, y: target.y, z: target.z, hp: target.hp });
        }, 2500);
      }
      break;
    }
    case 'chat': {
      if (!allowAction(player, player.chatTimestamps, MAX_CHAT_PER_10S, 10000)) return;
      const text = sanitizeChat(msg.text);
      if (!text) return;
      broadcast({ t:'chat', id: player.id, name: player.name, text });
      break;
    }
    case 'setMode': {
      // Anyone can propose; server just mirrors it to all — mode is cosmetic/ruleset,
      // not a privilege escalation (doesn't grant anyone special access).
      if (msg.mode !== 'creative' && msg.mode !== 'survival') return;
      worldMode = msg.mode;
      for (const p of clients.values()) p.mode = worldMode;
      broadcast({ t:'modeChange', mode: worldMode });
      break;
    }
    default:
      return; // unknown message types are ignored, never trigger behavior
  }
}

// ---------------- Heartbeat: reap dead connections ----------------
const heartbeat = setInterval(() => {
  for (const ws of clients.keys()){
    const p = clients.get(ws);
    if (!p.isAlive){ ws.terminate(); continue; }
    p.isAlive = false;
    ws.ping();
  }
}, IDLE_TIMEOUT_MS);

httpServer.listen(PORT, () => {
  console.log(`Blockcraft server listening on :${PORT}`);
  if (ALLOWED_ORIGINS.length) console.log('Allowed origins:', ALLOWED_ORIGINS.join(', '));
  else console.log('Allowed origins: ANY (set ALLOWED_ORIGINS env var to restrict)');
});

process.on('SIGTERM', () => { clearInterval(heartbeat); httpServer.close(() => process.exit(0)); });
process.on('SIGINT', () => { clearInterval(heartbeat); httpServer.close(() => process.exit(0)); });
