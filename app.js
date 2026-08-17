const $ = (selector) => document.querySelector(selector);
const socket = io();
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let selfId, myNick, screenStream;
const peers = new Map(); // peer id -> { pc, nick }
const cards = new Map();
const names = new Map();

fetch('/config').then((r) => r.json()).then((c) => { iceServers = c.iceServers || iceServers; }).catch(() => {});

function status(text, ready = false) { $('#status').textContent = text; $('#statusDot').classList.toggle('ready', ready); }
function updateCount() { const total = names.size; $('#memberCount').textContent = `${total} pessoa${total === 1 ? '' : 's'}`; }
function createCard(id, nick, isSelf = false) {
  if (cards.has(id)) return cards.get(id);
  const card = $('#videoTemplate').content.firstElementChild.cloneNode(true);
  card.dataset.id = id;
  card.querySelector('footer').textContent = isSelf ? `${nick} (você)` : nick;
  $('#videos').append(card); cards.set(id, card); return card;
}
function removeCard(id) { cards.get(id)?.remove(); cards.delete(id); }
function setStream(id, nick, stream, isSelf = false) {
  const card = createCard(id, nick, isSelf); const video = card.querySelector('video');
  video.srcObject = stream; card.querySelector('.empty-video').hidden = stream.getTracks().length > 0;
}
function addLocalTracks(pc) { if (screenStream) screenStream.getTracks().forEach((track) => pc.addTrack(track, screenStream)); }
function peerFor(id, nick = names.get(id) || 'Participante') {
  if (peers.has(id)) return peers.get(id);
  const pc = new RTCPeerConnection({ iceServers });
  names.set(id, nick); const peer = { pc, nick }; peers.set(id, peer); createCard(id, nick); updateCount();
  pc.onicecandidate = ({ candidate }) => { if (candidate) socket.emit('signal', { targetId: id, data: { candidate } }); };
  pc.ontrack = ({ streams }) => { if (streams[0]) setStream(id, peer.nick, streams[0]); };
  pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) closePeer(id); };
  return peer;
}
async function sendOffer(id, nick) {
  const { pc } = peerFor(id, nick); addLocalTracks(pc);
  const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
  socket.emit('signal', { targetId: id, data: { description: pc.localDescription } });
}
function closePeer(id) { const peer = peers.get(id); if (!peer) return; peer.pc.close(); peers.delete(id); removeCard(id); updateCount(); }

$('#joinForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const nick = $('#nick').value.trim(), roomId = $('#roomId').value.trim(); $('#joinError').textContent = '';
  socket.emit('join-room', { nick, roomId }, (result) => {
    if (!result.ok) { $('#joinError').textContent = result.error; return; }
    selfId = result.selfId; myNick = nick; names.set(selfId, myNick);
    result.members.forEach((member) => { names.set(member.id, member.nick); createCard(member.id, member.nick); });
    $('#roomTitle').textContent = `#${result.roomId}`;
    $('#joinView').classList.add('hidden'); $('#roomView').classList.remove('hidden'); createCard(selfId, myNick, true); updateCount();
    status('Na sala. Escolha “Compartilhar tela” para transmitir.', true);
    // Existing members initiate: this newcomer will receive their offers.
  });
});

socket.on('participant-joined', ({ id, nick }) => { names.set(id, nick); updateCount(); sendOffer(id, nick).catch(() => status('Falha ao conectar a um participante.')); });
socket.on('participant-left', ({ id, nick }) => { closePeer(id); names.delete(id); status(`${nick} saiu da sala.`, true); });
socket.on('signal', async ({ fromId, data }) => {
  try {
    let peer = peers.get(fromId);
    if (data.description) {
      peer = peerFor(fromId);
      const { pc } = peer;
      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') {
        addLocalTracks(pc);
        const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
        socket.emit('signal', { targetId: fromId, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) { await peerFor(fromId).pc.addIceCandidate(data.candidate); }
  } catch (error) { console.warn('Sinalização WebRTC falhou', error); }
});

$('#shareBtn').addEventListener('click', async () => {
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } }, audio: true });
    setStream(selfId, myNick, screenStream, true); $('#shareBtn').classList.add('hidden'); $('#stopBtn').classList.remove('hidden');
    screenStream.getVideoTracks()[0].addEventListener('ended', stopSharing, { once: true });
    // Recreate each connection so it cleanly includes the newly selected tracks.
    for (const [id, peer] of [...peers]) { const nick = peer.nick; closePeer(id); await sendOffer(id, nick); }
    status('Você está transmitindo sua tela.', true);
  } catch (error) { if (error.name !== 'NotAllowedError') status('Não foi possível iniciar o compartilhamento.'); }
});
function stopSharing() {
  if (!screenStream) return; screenStream.getTracks().forEach((track) => track.stop()); screenStream = null;
  $('#shareBtn').classList.remove('hidden'); $('#stopBtn').classList.add('hidden'); removeCard(selfId); createCard(selfId, myNick, true);
  status('Transmissão encerrada.', true);
}
$('#stopBtn').addEventListener('click', stopSharing);
$('#leaveBtn').addEventListener('click', () => window.location.reload());
socket.on('connect_error', () => status('Não foi possível conectar ao servidor.'));
