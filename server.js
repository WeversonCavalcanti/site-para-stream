const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

// Carrega o .env (se existir) sem precisar de dependência extra (Node 20.12+).
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 100_000 });
const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOM_SIZE = Math.min(Math.max(Number(process.env.MAX_ROOM_SIZE) || 12, 2), 30);
const rooms = new Map(); // roomId -> Map(socketId, nickname)

app.disable('x-powered-by');
// Só a pasta public/ é servida: server.js, package.json e .env nunca ficam acessíveis.
app.use(express.static(path.join(__dirname, 'public')));
app.get('/config', (_req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  // TURN é essencial em produção para quem está atrás de redes restritivas (CGNAT, corporativas).
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map((url) => url.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  res.set('Cache-Control', 'no-store').json({ iceServers, maxRoomSize: MAX_ROOM_SIZE });
});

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

io.on('connection', (socket) => {
  socket.on('join-room', (payload, callback) => {
    if (typeof callback !== 'function') callback = () => {};
    const roomId = clean(payload?.roomId, 32).toLowerCase();
    const nick = clean(payload?.nick, 24);
    if (!roomId || !nick) return callback({ ok: false, error: 'Informe seu nome e o código da sala (letras, números, espaço, - ou _).' });
    if (socket.data.roomId) return callback({ ok: false, error: 'Você já está em uma sala.' });

    const room = rooms.get(roomId) || new Map();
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
    const targetId = payload?.targetId;
    const data = payload?.data;
    if (typeof targetId !== 'string' || !data || typeof data !== 'object') return;
    if (!data.description && !data.candidate) return;
    if (!sameRoom(socket.id, targetId)) return;
    io.to(targetId).emit('signal', { fromId: socket.id, data });
  });

  socket.on('leave-room', () => leaveRoom(socket));
  socket.on('disconnect', () => leaveRoom(socket));
});

server.listen(PORT, () => console.log(`Cinema Room disponível em http://localhost:${PORT}`));
