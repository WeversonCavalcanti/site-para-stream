const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 100_000 });
const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOM_SIZE = Math.min(Math.max(Number(process.env.MAX_ROOM_SIZE) || 12, 2), 30);
const rooms = new Map(); // roomId -> Map(socketId, nickname)

app.use(express.static(path.join(__dirname, 'public')));
app.get('/config', (_req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  // TURN is essential in production for users behind restrictive networks.
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  res.json({ iceServers, maxRoomSize: MAX_ROOM_SIZE });
});

function clean(value, max) {
  return String(value || '').trim().replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, max);
}

function members(roomId) {
  const room = rooms.get(roomId);
  return room ? [...room.entries()].map(([id, nick]) => ({ id, nick })) : [];
}

function sameRoom(sourceId, targetId) {
  const source = io.sockets.sockets.get(sourceId);
  const target = io.sockets.sockets.get(targetId);
  return source && target && source.data.roomId && source.data.roomId === target.data.roomId;
}

io.on('connection', (socket) => {
  socket.on('join-room', ({ roomId, nick }, callback = () => {}) => {
    roomId = clean(roomId, 32).toLowerCase();
    nick = clean(nick, 24);
    if (!roomId || !nick) return callback({ ok: false, error: 'Informe um apelido e o código da sala.' });
    if (socket.data.roomId) return callback({ ok: false, error: 'Você já está em uma sala.' });

    const room = rooms.get(roomId) || new Map();
    if (room.size >= MAX_ROOM_SIZE) return callback({ ok: false, error: 'Esta sala está cheia.' });
    if ([...room.values()].some((value) => value.toLowerCase() === nick.toLowerCase())) {
      return callback({ ok: false, error: 'Este apelido já está sendo usado na sala.' });
    }

    const existing = members(roomId);
    room.set(socket.id, nick);
    rooms.set(roomId, room);
    socket.data.roomId = roomId;
    socket.data.nick = nick;
    socket.join(roomId);
    callback({ ok: true, selfId: socket.id, members: existing, roomId, maxRoomSize: MAX_ROOM_SIZE });
    socket.to(roomId).emit('participant-joined', { id: socket.id, nick });
  });

  socket.on('signal', ({ targetId, data }) => {
    if (typeof targetId !== 'string' || !data || !sameRoom(socket.id, targetId)) return;
    io.to(targetId).emit('signal', { fromId: socket.id, data });
  });

  socket.on('disconnect', () => {
    const { roomId, nick } = socket.data;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    room.delete(socket.id);
    if (room.size === 0) rooms.delete(roomId);
    else socket.to(roomId).emit('participant-left', { id: socket.id, nick });
  });
});

server.listen(PORT, () => console.log(`Cinema Room disponível em http://localhost:${PORT}`));
