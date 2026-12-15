'use strict';

const $ = (selector) => document.querySelector(selector);
const socket = io();

let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
const configReady = fetch('/config')
  .then((response) => response.json())
  .then((config) => { if (Array.isArray(config.iceServers)) iceServers = config.iceServers; })
  .catch(() => {});

let selfId = null;
let myNick = '';
let currentRoom = null; // código da sala em que estamos (usado para reentrar após queda)
let screenStream = null;
let rejoinTimer = null;
const peers = new Map(); // id -> { pc, polite, makingOffer, ignoreOffer, senders }
const names = new Map(); // id -> apelido (inclui você)
const cards = new Map(); // id -> elemento do card

// ---------- Interface ----------
function status(text, ready = false) {
  $('#status').textContent = text;
  $('#statusDot').classList.toggle('ready', ready);
}

function updateCount() {
  const total = names.size;
  $('#memberCount').textContent = `${total} pessoa${total === 1 ? '' : 's'}`;
}

function createCard(id, nick, isSelf = false) {
  if (cards.has(id)) return cards.get(id);
  const card = $('#videoTemplate').content.firstElementChild.cloneNode(true);
  card.dataset.id = id;
  card.querySelector('.name').textContent = isSelf ? `${nick} (você)` : nick;
  const video = card.querySelector('video');
  // Seu próprio preview fica sempre mudo para não tocar o áudio do filme em dobro (eco).
  video.muted = isSelf;
  card.querySelector('.unmute-btn').addEventListener('click', () => {
    video.muted = false;
    video.play().catch(() => {});
    card.querySelector('.unmute-btn').classList.add('hidden');
  });
  card.querySelector('.fullscreen-btn').addEventListener('click', () => toggleFullscreen(card));
  video.addEventListener('dblclick', () => toggleFullscreen(card));
  if (isSelf) $('#videos').prepend(card); else $('#videos').append(card);
  cards.set(id, card);
  refreshCard(id);
  return card;
}

function removeCard(id) {
  cards.get(id)?.remove();
  cards.delete(id);
}

function toggleFullscreen(card) {
  const wrap = card.querySelector('.video-wrap');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else (wrap.requestFullscreen?.() || card.querySelector('video').webkitEnterFullscreen?.())?.catch?.(() => {});
}

function hasLiveVideo(stream) {
  return Boolean(stream && stream.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted));
}

// Mostra "Aguardando transmissão" ou o vídeo, conforme haja imagem chegando.
function refreshCard(id) {
  const card = cards.get(id);
  if (!card) return;
  const video = card.querySelector('video');
  const live = hasLiveVideo(video.srcObject);
  card.querySelector('.empty-video').hidden = live;
  card.querySelector('.live').classList.toggle('hidden', !live);
  card.querySelector('.fullscreen-btn').classList.toggle('hidden', !live);
  card.classList.toggle('is-live', live);
  if (!live) card.querySelector('.unmute-btn').classList.add('hidden');
}

function setStream(id, stream) {
  const card = createCard(id, names.get(id) || 'Participante', id === selfId);
  const video = card.querySelector('video');
  if (video.srcObject !== stream) video.srcObject = stream;
  if (stream) {
    video.play().catch(() => {
      // O navegador bloqueou autoplay com som: toca mudo e oferece botão para ativar o som.
      if (id === selfId) return;
      video.muted = true;
      video.play().catch(() => {});
      card.querySelector('.unmute-btn').classList.remove('hidden');
    });
  }
  refreshCard(id);
}

// ---------- WebRTC (padrão "perfect negotiation") ----------
function sendSignal(targetId, data) {
  socket.emit('signal', { targetId, data });
}

function attachLocalTracks(peer) {
  if (!screenStream || peer.senders.length) return;
  peer.senders = screenStream.getTracks().map((track) => peer.pc.addTrack(track, screenStream));
}

function detachLocalTracks(peer) {
  for (const sender of peer.senders) {
    try { peer.pc.removeTrack(sender); } catch { /* conexão já fechada */ }
  }
  peer.senders = [];
}

function getPeer(id) {
  if (peers.has(id)) return peers.get(id);
  const pc = new RTCPeerConnection({ iceServers });
  // Quando os dois lados mandam oferta ao mesmo tempo, o lado "educado" cede.
  const peer = { pc, polite: selfId < id, makingOffer: false, ignoreOffer: false, senders: [] };
  peers.set(id, peer);

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(id, { description: pc.localDescription.toJSON() });
    } catch (error) {
      console.warn('Falha ao criar oferta', error);
    } finally {
      peer.makingOffer = false;
    }
  };
  pc.onicecandidate = ({ candidate }) => { if (candidate) sendSignal(id, { candidate: candidate.toJSON() }); };
  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] || new MediaStream([track]);
    const update = () => refreshCard(id);
    track.addEventListener('mute', update);
    track.addEventListener('unmute', update);
    track.addEventListener('ended', update);
    stream.addEventListener('removetrack', update);
    stream.addEventListener('addtrack', update);
    setStream(id, stream);
  };
  pc.oniceconnectionstatechange = () => {
    // Em vez de derrubar a conexão, tenta reestabelecer o caminho de rede.
    if (pc.iceConnectionState === 'failed') pc.restartIce();
  };

  attachLocalTracks(peer);
  return peer;
}

function closePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peers.delete(id);
}

socket.on('signal', async ({ fromId, data }) => {
  if (!selfId || !names.has(fromId)) return;
  const peer = getPeer(fromId);
  const { pc } = peer;
  try {
    if (data.description) {
      const description = data.description;
      const offerCollision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription();
        sendSignal(fromId, { description: pc.localDescription.toJSON() });
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (error) {
        if (!peer.ignoreOffer) throw error;
      }
    }
  } catch (error) {
    console.warn('Sinalização WebRTC falhou', error);
  }
});

// ---------- Sala ----------
function resetRoomState() {
  for (const id of [...peers.keys()]) closePeer(id);
  for (const id of [...cards.keys()]) removeCard(id);
  names.clear();
}

function joinRoom(nick, roomId, { isRejoin = false } = {}) {
  return new Promise((resolve) => {
    socket.emit('join-room', { nick, roomId }, (result) => {
      if (!result?.ok) return resolve(result || { ok: false, error: 'Sem resposta do servidor.' });
      resetRoomState();
      selfId = result.selfId;
      myNick = result.nick;
      currentRoom = result.roomId;
      names.set(selfId, myNick);
      createCard(selfId, myNick, true);
      if (screenStream) setStream(selfId, screenStream);
      for (const member of result.members) {
        names.set(member.id, member.nick);
        createCard(member.id, member.nick);
        // Se você já está transmitindo (ex.: reconexão), envia a tela para quem já está na sala.
        if (screenStream) getPeer(member.id);
      }
      $('#roomTitle').textContent = `#${result.roomId}`;
      updateCount();
      const params = new URLSearchParams(location.search);
      if (params.get('sala') !== result.roomId) history.replaceState(null, '', `?sala=${encodeURIComponent(result.roomId)}`);
      status(screenStream
        ? 'Você está transmitindo sua tela.'
        : isRejoin ? 'Reconectado à sala.' : 'Na sala. Escolha “Compartilhar tela” para transmitir.', true);
      resolve(result);
    });
  });
}

$('#joinForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const nick = $('#nick').value.trim();
  const roomId = $('#roomId').value.trim();
  $('#joinError').textContent = '';
  $('#joinBtn').disabled = true;
  $('#joinBtn').textContent = 'Entrando…';
  await configReady; // garante que o TURN (se configurado) seja usado desde a primeira conexão
  if (!socket.connected) {
    $('#joinError').textContent = 'Sem conexão com o servidor. Tentando novamente…';
  }
  const result = await joinRoom(nick, roomId);
  $('#joinBtn').disabled = false;
  $('#joinBtn').textContent = 'Entrar na sala';
  if (!result.ok) {
    $('#joinError').textContent = result.error;
    return;
  }
  try { localStorage.setItem('cinema-room-nick', myNick); } catch { /* armazenamento indisponível */ }
  $('#joinView').classList.add('hidden');
  $('#roomView').classList.remove('hidden');
});

$('#createBtn').addEventListener('click', () => {
  // Gera um código fácil de ditar (sem letras parecidas como l/1, o/0).
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const random = crypto.getRandomValues(new Uint8Array(5));
  $('#roomId').value = `sala-${[...random].map((n) => alphabet[n % alphabet.length]).join('')}`;
  if (!$('#nick').value.trim()) {
    $('#nick').focus();
    $('#joinError').textContent = 'Agora escreva seu apelido e clique em “Entrar na sala”.';
    return;
  }
  $('#joinForm').requestSubmit();
});

socket.on('participant-joined', ({ id, nick }) => {
  if (!selfId || id === selfId) return;
  names.set(id, nick);
  createCard(id, nick);
  updateCount();
  // Quem já transmite envia a tela para o recém-chegado.
  if (screenStream) getPeer(id);
  status(`${nick} entrou na sala.`, true);
});

socket.on('participant-left', ({ id, nick }) => {
  closePeer(id);
  removeCard(id);
  names.delete(id);
  updateCount();
  status(`${nick} saiu da sala.`, true);
});

// ---------- Compartilhamento de tela ----------
$('#shareBtn').addEventListener('click', async () => {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    status('Este navegador não permite compartilhar a tela (comum em celulares). Você ainda pode assistir.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include'
    });
    if (screenStream) stopSharing();
    screenStream = stream;
    // "motion" faz o navegador priorizar fluidez (filme) em vez de nitidez de texto parado.
    for (const track of stream.getVideoTracks()) if ('contentHint' in track) track.contentHint = 'motion';
    stream.getVideoTracks()[0]?.addEventListener('ended', stopSharing, { once: true });
    setStream(selfId, stream);
    $('#shareBtn').classList.add('hidden');
    $('#stopBtn').classList.remove('hidden');
    for (const id of names.keys()) {
      if (id === selfId) continue;
      attachLocalTracks(getPeer(id)); // dispara renegociação automática
    }
    status(stream.getAudioTracks().length
      ? 'Você está transmitindo sua tela com som.'
      : 'Você está transmitindo sua tela (sem som: marque “Compartilhar áudio” no seletor para enviar o som).', true);
  } catch (error) {
    if (error.name !== 'NotAllowedError') status('Não foi possível iniciar o compartilhamento.');
  }
});

function stopSharing() {
  if (!screenStream) return;
  const stream = screenStream;
  screenStream = null;
  for (const peer of peers.values()) detachLocalTracks(peer); // avisa os outros via renegociação
  stream.getTracks().forEach((track) => track.stop());
  setStream(selfId, null);
  $('#shareBtn').classList.remove('hidden');
  $('#stopBtn').classList.add('hidden');
  status('Transmissão encerrada.', true);
}

$('#stopBtn').addEventListener('click', stopSharing);

$('#leaveBtn').addEventListener('click', () => {
  stopSharing();
  socket.emit('leave-room');
  resetRoomState();
  selfId = null;
  currentRoom = null;
  clearTimeout(rejoinTimer);
  $('#roomView').classList.add('hidden');
  $('#joinView').classList.remove('hidden');
});

$('#copyBtn').addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}?sala=${encodeURIComponent(currentRoom || '')}`;
  try {
    await navigator.clipboard.writeText(link);
    status('Link de convite copiado.', true);
  } catch {
    window.prompt('Copie o link de convite:', link);
  }
});

// ---------- Queda e reconexão com o servidor ----------
socket.on('disconnect', () => {
  if (currentRoom) status('Conexão com o servidor perdida. Reconectando…');
});

async function rejoin() {
  if (!currentRoom || !socket.connected) return;
  const result = await joinRoom(myNick, currentRoom, { isRejoin: true });
  if (!result.ok) {
    // O servidor pode ainda não ter liberado o apelido antigo: tenta de novo em instantes.
    status(`Reconectando… (${result.error})`);
    rejoinTimer = setTimeout(rejoin, 3000);
  }
}

socket.on('connect', () => {
  clearTimeout(rejoinTimer);
  if (currentRoom) rejoin();
});

socket.on('connect_error', () => {
  if (currentRoom) status('Não foi possível conectar ao servidor. Tentando novamente…');
  else $('#joinError').textContent = 'Não foi possível conectar ao servidor.';
});

// ---------- Preenchimento inicial ----------
try { $('#nick').value = localStorage.getItem('cinema-room-nick') || ''; } catch { /* armazenamento indisponível */ }
const invitedRoom = new URLSearchParams(location.search).get('sala');
if (invitedRoom) $('#roomId').value = invitedRoom;
