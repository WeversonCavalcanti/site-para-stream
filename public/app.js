'use strict';

const $ = (selector) => document.querySelector(selector);
// WebSocket direto (mais rápido); se a rede bloquear, cai para long-polling.
const socket = io({ transports: ['websocket', 'polling'], tryAllTransports: true });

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
let localKind = null; // 'screen' ou 'camera': o que você está transmitindo
let cameraFacing = 'environment'; // câmera traseira por padrão (para filmar uma TV, por exemplo)
let pinnedId = null; // transmissão escolhida pelo usuário para ficar em destaque
let toastTimer = null;
const canShareScreen = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
const canUseCamera = typeof navigator.mediaDevices?.getUserMedia === 'function';

function status(text, ready = false) {
  $('#status').textContent = text;
  $('#statusDot').classList.toggle('ready', ready);
  const toast = $('#toast');
  toast.classList.add('show');
  clearTimeout(toastTimer);
  // Mensagens de problema ficam na tela até a situação mudar.
  if (ready) toastTimer = setTimeout(() => toast.classList.remove('show'), 3500);
}

function initial(nick) {
  return Array.from((nick || '?').trim())[0] || '?';
}

function orderedIds() {
  return [selfId, ...[...names.keys()].filter((id) => id !== selfId)].filter((id) => id && names.has(id));
}

function isLive(id) {
  return Boolean(cards.get(id)?.classList.contains('is-live'));
}

function updateCount() {
  const total = names.size;
  $('#memberCount').textContent = `${total} pessoa${total === 1 ? '' : 's'}`;
  $('#sidebarCount').textContent = String(total);
  renderPeople();
}

function renderPeople() {
  const list = $('#peopleList');
  list.replaceChildren();
  for (const id of orderedIds()) {
    const item = document.createElement('li');
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = initial(names.get(id));
    const name = document.createElement('span');
    name.className = 'person-name';
    name.textContent = names.get(id);
    item.append(avatar, name);
    if (id === selfId) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = 'você';
      item.append(you);
    }
    if (isLive(id)) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'AO VIVO';
      item.append(tag);
    }
    list.append(item);
  }
}

// Coloca uma transmissão em destaque no palco e o resto nas miniaturas, como no Discord/Meet.
function layout() {
  const stage = $('#stage');
  const tiles = $('#tiles');
  const ids = [selfId, ...[...cards.keys()].filter((id) => id !== selfId)].filter((id) => cards.has(id));
  let focus = pinnedId && isLive(pinnedId) ? pinnedId : null;
  if (!focus) focus = ids.find((id) => id !== selfId && isLive(id)) || (isLive(selfId) ? selfId : null);
  for (const id of ids) {
    const card = cards.get(id);
    const target = id === focus ? stage : tiles;
    if (card.parentElement === target) continue;
    target.append(card);
    const video = card.querySelector('video');
    if (video.srcObject && video.paused) video.play().catch(() => {});
  }
  stage.classList.toggle('has-video', Boolean(focus));
}

function createCard(id, nick, isSelf = false) {
  if (cards.has(id)) return cards.get(id);
  const card = $('#videoTemplate').content.firstElementChild.cloneNode(true);
  card.dataset.id = id;
  card.querySelector('.name').textContent = isSelf ? `${nick} (você)` : nick;
  card.querySelector('.avatar').textContent = initial(nick);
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
  // Clicar numa miniatura ao vivo coloca ela em destaque.
  card.addEventListener('click', (event) => {
    if (event.target.closest('button') || card.parentElement?.id !== 'tiles' || !isLive(id)) return;
    pinnedId = id;
    layout();
  });
  $('#tiles').append(card);
  cards.set(id, card);
  refreshCard(id);
  return card;
}

function removeCard(id) {
  cards.get(id)?.remove();
  cards.delete(id);
  if (pinnedId === id) pinnedId = null;
  layout();
}

function toggleFullscreen(card) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else (card.requestFullscreen?.() || card.querySelector('video').webkitEnterFullscreen?.())?.catch?.(() => {});
}

function hasLiveVideo(stream) {
  return Boolean(stream && stream.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted));
}

// Mostra o avatar ou o vídeo, conforme haja imagem chegando.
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
  layout();
  renderPeople();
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

// ---------- Qualidade da transmissão ----------
// Bitrates parecidos com os de plataformas de stream. Na arquitetura mesh, quem transmite
// envia uma cópia para cada espectador: 3 espectadores em 1080p60 ≈ 3 × 9 = 27 Mbps de upload.
const QUALITY_PRESETS = {
  '720p30': { label: '720p 30fps', width: 1280, height: 720, fps: 30, bitrate: 3_000_000 },
  '1080p30': { label: '1080p 30fps', width: 1920, height: 1080, fps: 30, bitrate: 6_000_000 },
  '1080p60': { label: '1080p 60fps', width: 1920, height: 1080, fps: 60, bitrate: 9_000_000 },
  '1440p60': { label: '1440p 60fps', width: 2560, height: 1440, fps: 60, bitrate: 14_000_000 }
};
const PREFERRED_CODECS = ['video/VP9', 'video/H264']; // melhor qualidade por Mbps que o VP8 padrão

function currentQuality() {
  return QUALITY_PRESETS[$('#qualitySelect').value] || QUALITY_PRESETS['1080p60'];
}

function videoConstraints(quality) {
  return { width: { ideal: quality.width }, height: { ideal: quality.height }, frameRate: { ideal: quality.fps, max: quality.fps } };
}

function preferCodecs(pc, sender) {
  const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
  const capabilities = window.RTCRtpReceiver?.getCapabilities?.('video');
  if (!transceiver?.setCodecPreferences || !capabilities) return;
  const rank = (codec) => {
    const index = PREFERRED_CODECS.indexOf(codec.mimeType);
    return index === -1 ? PREFERRED_CODECS.length : index;
  };
  // Só reordena: todos os codecs continuam disponíveis para quem não suporta VP9.
  const codecs = [...capabilities.codecs].sort((a, b) => rank(a) - rank(b));
  try { transceiver.setCodecPreferences(codecs); } catch (error) { console.warn('Preferência de codec ignorada', error); }
}

async function tuneSender(sender) {
  if (sender.track?.kind !== 'video') return;
  const quality = currentQuality();
  const params = sender.getParameters();
  if (!params.encodings?.length) params.encodings = [{}];
  Object.assign(params.encodings[0], { maxBitrate: quality.bitrate, maxFramerate: quality.fps, scaleResolutionDownBy: 1, priority: 'high', networkPriority: 'high' });
  // Quando a rede aperta, mantém a resolução (como o Discord) em vez de borrar a imagem.
  params.degradationPreference = 'maintain-resolution';
  try {
    await sender.setParameters(params);
  } catch {
    delete params.degradationPreference;
    try { await sender.setParameters(params); } catch (error) { console.warn('Não foi possível ajustar a qualidade', error); }
  }
}

function tunePeer(peer) {
  return Promise.all(peer.senders.map((sender) => tuneSender(sender)));
}

function attachLocalTracks(peer) {
  if (!screenStream || peer.senders.length) return;
  peer.senders = screenStream.getTracks().map((track) => peer.pc.addTrack(track, screenStream));
  for (const sender of peer.senders) if (sender.track?.kind === 'video') preferCodecs(peer.pc, sender);
  tunePeer(peer);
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
  // Alguns navegadores só aceitam os parâmetros de qualidade depois da negociação.
  pc.onsignalingstatechange = () => { if (pc.signalingState === 'stable') tunePeer(peer); };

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
      status(isRejoin ? 'Reconectado à sala.' : 'Você entrou na sala.', true);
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
  $('#joinBtn').textContent = 'Entrar';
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
    $('#joinError').textContent = 'Agora escreva seu nome e clique em “Entrar”.';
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

// ---------- Transmitir tela ou câmera ----------
function updateBroadcastButtons() {
  const on = Boolean(screenStream);
  $('#shareBtn').classList.toggle('hidden', on || !canShareScreen);
  $('#cameraBtn').classList.toggle('hidden', on || !canUseCamera);
  $('#stopBtn').classList.toggle('hidden', !on);
  $('#flipBtn').classList.toggle('hidden', !(on && localKind === 'camera'));
}

function watchEnded(track) {
  // O botão "Parar compartilhamento" do próprio navegador encerra a transmissão.
  track?.addEventListener('ended', () => {
    if (screenStream && screenStream.getVideoTracks()[0] === track) stopSharing();
  }, { once: true });
}

function startBroadcast(stream, kind) {
  if (screenStream) stopSharing({ silent: true });
  screenStream = stream;
  localKind = kind;
  // Tela: "detail" mantém a imagem nítida. Câmera: "motion" prioriza movimento fluido.
  for (const track of stream.getVideoTracks()) if ('contentHint' in track) track.contentHint = kind === 'screen' ? 'detail' : 'motion';
  watchEnded(stream.getVideoTracks()[0]);
  setStream(selfId, stream);
  cards.get(selfId)?.classList.toggle('is-mirrored', kind === 'camera' && cameraFacing === 'user');
  updateBroadcastButtons();
  for (const id of names.keys()) {
    if (id === selfId) continue;
    attachLocalTracks(getPeer(id)); // dispara renegociação automática
  }
}

$('#shareBtn').addEventListener('click', async () => {
  if (!canShareScreen) return;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: videoConstraints(currentQuality()),
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include'
    });
    startBroadcast(stream, 'screen');
    status(stream.getAudioTracks().length
      ? 'Você está transmitindo sua tela com som.'
      : 'Transmitindo sem som. Para enviar o som, compartilhe uma aba e marque “Compartilhar áudio”.', true);
  } catch (error) {
    if (error.name !== 'NotAllowedError') status('Não foi possível iniciar o compartilhamento de tela.');
  }
});

function cameraConstraints(facing) {
  const quality = currentQuality();
  return { facingMode: { ideal: facing }, width: { ideal: quality.width }, height: { ideal: quality.height }, frameRate: { ideal: quality.fps } };
}

$('#cameraBtn').addEventListener('click', async () => {
  if (!canUseCamera) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(cameraFacing), audio: true });
    startBroadcast(stream, 'camera');
    status('Você está transmitindo sua câmera.', true);
  } catch (error) {
    status(error.name === 'NotAllowedError'
      ? 'O acesso à câmera foi negado. Libere a câmera nas configurações do navegador.'
      : 'Não foi possível abrir a câmera.');
  }
});

// Alterna entre câmera traseira e frontal sem interromper a transmissão.
$('#flipBtn').addEventListener('click', async () => {
  if (!screenStream || localKind !== 'camera') return;
  const next = cameraFacing === 'user' ? 'environment' : 'user';
  const oldTrack = screenStream.getVideoTracks()[0];
  oldTrack?.stop(); // muitos celulares não abrem duas câmeras ao mesmo tempo
  let newTrack;
  try {
    newTrack = (await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(next) })).getVideoTracks()[0];
    cameraFacing = next;
  } catch {
    try {
      newTrack = (await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(cameraFacing) })).getVideoTracks()[0];
      status('Este aparelho não tem outra câmera disponível.');
    } catch {
      stopSharing();
      status('A câmera parou de responder.');
      return;
    }
  }
  if (oldTrack) screenStream.removeTrack(oldTrack);
  screenStream.addTrack(newTrack);
  if ('contentHint' in newTrack) newTrack.contentHint = 'motion';
  watchEnded(newTrack);
  for (const peer of peers.values()) {
    for (const sender of peer.senders) {
      if (sender.track === oldTrack || sender.track?.kind === 'video') await sender.replaceTrack(newTrack).catch(() => {});
    }
  }
  const card = cards.get(selfId);
  if (card) {
    const video = card.querySelector('video');
    video.srcObject = null;
    video.srcObject = screenStream;
    video.play().catch(() => {});
    card.classList.toggle('is-mirrored', cameraFacing === 'user');
    refreshCard(selfId);
  }
});

function stopSharing({ silent = false } = {}) {
  if (!screenStream) return;
  const stream = screenStream;
  screenStream = null;
  localKind = null;
  for (const peer of peers.values()) detachLocalTracks(peer); // avisa os outros via renegociação
  stream.getTracks().forEach((track) => track.stop());
  cards.get(selfId)?.classList.remove('is-mirrored');
  setStream(selfId, null);
  updateBroadcastButtons();
  if (!silent) status('Transmissão encerrada.', true);
}

$('#stopBtn').addEventListener('click', () => stopSharing());

// Trocar a qualidade no meio da transmissão, sem precisar compartilhar de novo.
try { if (QUALITY_PRESETS[localStorage.getItem('cinema-room-quality')]) $('#qualitySelect').value = localStorage.getItem('cinema-room-quality'); } catch { /* armazenamento indisponível */ }
$('#qualitySelect').addEventListener('change', async () => {
  try { localStorage.setItem('cinema-room-quality', $('#qualitySelect').value); } catch { /* armazenamento indisponível */ }
  const track = screenStream?.getVideoTracks()[0];
  if (!track) return;
  try { await track.applyConstraints(videoConstraints(currentQuality())); } catch (error) { console.warn('Resolução não suportada pela fonte', error); }
  await Promise.all([...peers.values()].map(tunePeer));
  status(`Qualidade alterada para ${currentQuality().label}.`, true);
});

// ---------- Indicador de qualidade (resolução · fps · Mbps) ----------
const lastBytes = new Map(); // chave -> { bytes, time }
function formatStats(width, height, fps, bitsPerSecond) {
  const parts = [];
  if (width && height) parts.push(`${width}×${height}`);
  if (fps) parts.push(`${Math.round(fps)} fps`);
  if (bitsPerSecond) parts.push(`${(bitsPerSecond / 1e6).toFixed(1).replace('.', ',')} Mbps`);
  return parts.join(' · ');
}
function rate(key, bytes, time) {
  const previous = lastBytes.get(key);
  lastBytes.set(key, { bytes, time });
  return previous && time > previous.time ? ((bytes - previous.bytes) * 8 * 1000) / (time - previous.time) : 0;
}
async function updateStats() {
  for (const [id, peer] of peers) {
    const card = cards.get(id);
    if (!card) continue;
    let text = '';
    try {
      const report = await peer.pc.getStats();
      report.forEach((entry) => {
        if (entry.type === 'inbound-rtp' && entry.kind === 'video' && entry.bytesReceived) {
          text = formatStats(entry.frameWidth, entry.frameHeight, entry.framesPerSecond, rate(`in-${id}`, entry.bytesReceived, entry.timestamp));
        }
      });
    } catch { /* conexão fechada */ }
    const label = card.querySelector('.stats');
    label.textContent = text;
    label.classList.toggle('hidden', !text || !card.classList.contains('is-live'));
  }
  // No seu card: o que está sendo enviado para o primeiro espectador.
  const selfCard = cards.get(selfId);
  if (selfCard) {
    let text = '';
    const peer = [...peers.values()].find((p) => p.senders.length);
    if (peer && screenStream) {
      try {
        const report = await peer.pc.getStats();
        report.forEach((entry) => {
          if (entry.type === 'outbound-rtp' && entry.kind === 'video' && entry.bytesSent) {
            text = `enviando ${formatStats(entry.frameWidth, entry.frameHeight, entry.framesPerSecond, rate('out', entry.bytesSent, entry.timestamp))}`;
          }
        });
      } catch { /* conexão fechada */ }
    }
    const label = selfCard.querySelector('.stats');
    label.textContent = text;
    label.classList.toggle('hidden', !text);
  }
}
setInterval(updateStats, 2000);

$('#leaveBtn').addEventListener('click', () => {
  stopSharing({ silent: true });
  pinnedId = null;
  $('#sidebar').classList.remove('open');
  $('#toast').classList.remove('show');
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

// Lista de pessoas: painel fixo no computador, gaveta no celular.
const compactScreen = window.matchMedia('(max-width: 900px)');
$('#peopleBtn').addEventListener('click', () => {
  let open;
  if (compactScreen.matches) open = $('#sidebar').classList.toggle('open');
  else open = !$('.room-body').classList.toggle('no-sidebar');
  $('#peopleBtn').setAttribute('aria-expanded', String(open));
});
$('.room-main').addEventListener('click', () => {
  if (!$('#sidebar').classList.contains('open')) return;
  $('#sidebar').classList.remove('open');
  $('#peopleBtn').setAttribute('aria-expanded', 'false');
});

// ---------- Preenchimento inicial ----------
updateBroadcastButtons();
if (!canShareScreen) {
  $('#stageEmptyText').textContent = canUseCamera
    ? 'Navegadores de celular não permitem compartilhar a tela. Você pode assistir quando alguém transmitir pelo computador ou tocar em “Câmera” para transmitir a câmera.'
    : 'Este navegador não permite transmitir. Você pode assistir quando alguém transmitir.';
}
try { $('#nick').value = localStorage.getItem('cinema-room-nick') || ''; } catch { /* armazenamento indisponível */ }
const invitedRoom = new URLSearchParams(location.search).get('sala');
if (invitedRoom) $('#roomId').value = invitedRoom;
