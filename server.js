const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const { Server } = require('socket.io');

// Carrega o .env (se existir) sem precisar de dependência extra (Node 20.12+).
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOM_SIZE = clamp(Number(process.env.MAX_ROOM_SIZE) || 12, 2, 30);
const MAX_ROOMS = clamp(Number(process.env.MAX_ROOMS) || 1000, 1, 100_000);
const MAX_SOCKETS_PER_IP = clamp(Number(process.env.MAX_SOCKETS_PER_IP) || 20, 1, 1000);
const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 100_000, pingInterval: 20_000, pingTimeout: 20_000 });
const rooms = new Map(); // roomId -> Map(socketId, nickname)
const socketsPerIp = new Map(); // ip -> conexões abertas

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

// Render (e a maioria dos provedores) fica atrás de proxies: o IP do usuário é o primeiro do X-Forwarded-For.
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(compression());

// ---------- Cabeçalhos de segurança ----------
app.use((req, res, next) => {
  const host = req.get('host') || '';
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob: mediastream:",
      `connect-src 'self' wss://${host} ws://${host}`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; '),
    'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin'
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

// ---------- Limite simples de requisições por IP (proteção contra abuso) ----------
function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const count = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, count);
    if (count > max) return res.status(429).json({ error: 'Muitas requisições. Tente novamente em instantes.' });
    next();
  };
}

// ---------- Página inicial com versão nos arquivos (cache longo e sempre atualizado) ----------
function fileHash(name) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, name))).digest('hex').slice(0, 10);
}
const assetVersion = fileHash('app.js') + fileHash('style.css').slice(0, 4);
const indexTemplate = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8').replaceAll('__ASSET_V__', assetVersion);

function sendIndex(req, res) {
  const origin = `${req.protocol}://${req.get('host')}`;
  res.set('Cache-Control', 'no-cache').type('html').send(indexTemplate.replaceAll('__ORIGIN__', origin));
}
app.get(['/', '/index.html'], sendIndex);

// Só a pasta public/ é servida: server.js, package.json e .env nunca ficam acessíveis.
app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders(res, filePath) {
    // app.js e style.css são pedidos com ?v=<versão>, então podem ficar em cache por 1 ano.
    if (/\.(js|css)$/.test(filePath)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    else res.set('Cache-Control', 'public, max-age=86400');
  }
}));

app.get('/healthz', (_req, res) => res.set('Cache-Control', 'no-store').send('ok'));

// ---------- Servidores ICE (STUN/TURN) ----------
const STUN = { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] };
let turnCache = { servers: null, expires: 0 };

function staticTurn() {
  if (!process.env.TURN_URL || !process.env.TURN_USERNAME || !process.env.TURN_CREDENTIAL) return [];
  return [{
    urls: process.env.TURN_URL.split(',').map((url) => url.trim()).filter(Boolean),
    username: process.env.TURN_USERNAME,
    credential: process.env.TURN_CREDENTIAL
  }];
}

// Cloudflare Realtime TURN: gera credenciais temporárias no servidor (a chave nunca vai para o navegador).
async function cloudflareTurn() {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!keyId || !token) return [];
  if (turnCache.servers && Date.now() < turnCache.expires) return turnCache.servers;
  try {
    const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86_400 }),
      signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const list = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers].filter(Boolean);
    const servers = list.map((entry) => ({
      ...entry,
      // A porta 53 é bloqueada pelos navegadores; removê-la evita tentativas inúteis.
      urls: [].concat(entry.urls || []).filter((url) => !/:53(\?|$)/.test(url))
    })).filter((entry) => entry.urls.length);
    // Credenciais valem 24 h; renovamos a cada 6 h para quem entrar depois.
    turnCache = { servers, expires: Date.now() + 6 * 60 * 60 * 1000 };
    return servers;
  } catch (error) {
    console.warn('Não foi possível gerar credenciais TURN da Cloudflare:', error.message);
    return turnCache.servers || [];
  }
}

app.get('/config', rateLimiter({ windowMs: 60_000, max: 60 }), async (_req, res) => {
  const iceServers = [STUN, ...staticTurn(), ...(await cloudflareTurn())];
  res.set('Cache-Control', 'no-store').json({ iceServers, maxRoomSize: MAX_ROOM_SIZE });
});

// ---------- Salas (Socket.io) ----------
function clean(value, max) {
  return String(value || '').trim().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/\s+/g, ' ').slice(0, max).trim();
}

function members(roomId) {
  const room = rooms.get(roomId);
  return room ? [...room.entries()].map(([id, nick]) => ({ id, nick })) : [];
}

function sameRoom(sourceId, targetId) {
  const source = io.sockets.sockets.get(sourceId);
  const target = io.sockets.sockets.get(targetId);
  return Boolean(source && target && source.data.roomId && source.data.roomId === target.data.roomId);
}

function leaveRoom(socket) {
  const { roomId, nick } = socket.data;
  if (!roomId) return;
  socket.data.roomId = null;
  socket.data.nick = null;
  socket.leave(roomId);
  const room = rooms.get(roomId);
  if (!room) return;
  room.delete(socket.id);
  if (room.size === 0) rooms.delete(roomId);
  else io.to(roomId).emit('participant-left', { id: socket.id, nick });
}

// Balde de fichas por conexão: limita eventos por segundo sem atrapalhar o uso normal.
function bucket(capacity, refillPerSecond) {
  let tokens = capacity;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(capacity, tokens + ((now - last) / 1000) * refillPerSecond);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

function clientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  return (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || socket.handshake.address;
}

io.use((socket, next) => {
  const ip = clientIp(socket);
  const open = socketsPerIp.get(ip) || 0;
  if (open >= MAX_SOCKETS_PER_IP) return next(new Error('Muitas conexões a partir da mesma rede.'));
  socketsPerIp.set(ip, open + 1);
  socket.data.ip = ip;
  next();
});

io.on('connection', (socket) => {
  const allowJoin = bucket(8, 0.2); // até 8 tentativas seguidas, depois 1 a cada 5 s
  const allowSignal = bucket(400, 60); // rajadas de ICE são normais; inundação não
  let dropped = 0;

  socket.on('join-room', (payload, callback) => {
    if (typeof callback !== 'function') callback = () => {};
    if (!allowJoin()) return callback({ ok: false, error: 'Muitas tentativas. Aguarde alguns segundos.' });
    const roomId = clean(payload?.roomId, 32).toLowerCase();
    const nick = clean(payload?.nick, 24);
    if (!roomId || !nick) return callback({ ok: false, error: 'Informe seu nome e o código da sala (letras, números, espaço, - ou _).' });
    if (socket.data.roomId) return callback({ ok: false, error: 'Você já está em uma sala.' });

    const room = rooms.get(roomId) || new Map();
    if (!rooms.has(roomId) && rooms.size >= MAX_ROOMS) return callback({ ok: false, error: 'O servidor está lotado agora. Tente novamente mais tarde.' });
    if (room.size >= MAX_ROOM_SIZE) return callback({ ok: false, error: 'Esta sala está cheia.' });
    if ([...room.values()].some((value) => value.toLowerCase() === nick.toLowerCase())) {
      return callback({ ok: false, error: 'Já tem alguém com esse nome na sala. Escolha outro.', code: 'nick-taken' });
    }

    const existing = members(roomId);
    room.set(socket.id, nick);
    rooms.set(roomId, room);
    socket.data.roomId = roomId;
    socket.data.nick = nick;
    socket.join(roomId);
    callback({ ok: true, selfId: socket.id, nick, members: existing, roomId, maxRoomSize: MAX_ROOM_SIZE });
    socket.to(roomId).emit('participant-joined', { id: socket.id, nick });
  });

  socket.on('signal', (payload) => {
    if (!allowSignal()) {
      if (++dropped > 2000) socket.disconnect(true); // cliente abusivo
      return;
    }
    const targetId = payload?.targetId;
    const data = payload?.data;
    if (typeof targetId !== 'string' || !data || typeof data !== 'object') return;
    if (!data.description && !data.candidate) return;
    if (!sameRoom(socket.id, targetId)) return;
    io.to(targetId).emit('signal', { fromId: socket.id, data });
  });

  socket.on('leave-room', () => leaveRoom(socket));
  socket.on('disconnect', () => {
    leaveRoom(socket);
    const open = (socketsPerIp.get(socket.data.ip) || 1) - 1;
    if (open <= 0) socketsPerIp.delete(socket.data.ip);
    else socketsPerIp.set(socket.data.ip, open);
  });
});

server.listen(PORT, () => console.log(`Cinema Room disponível em http://localhost:${PORT}`));

// Em cada deploy o provedor envia SIGTERM: fecha com calma e os navegadores reconectam sozinhos.
function shutdown(signal) {
  console.log(`${signal} recebido, encerrando…`);
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
