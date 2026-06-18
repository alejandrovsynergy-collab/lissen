import { initializeApp, getApp, getApps } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js';
import { getAuth, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js';
import { collection, doc, getFirestore, onSnapshot, query, where } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js';
import { getFunctions, httpsCallable } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-functions.js';
import { Room, RoomEvent } from 'https://cdn.jsdelivr.net/npm/livekit-client/dist/livekit-client.esm.mjs';

const firebaseConfig = {
  apiKey: 'AIzaSyCwvbAgP0ew48CpN35ar2S9YksVtbEpxwg',
  authDomain: 'lissen-mvp.firebaseapp.com',
  projectId: 'lissen-mvp',
  storageBucket: 'lissen-mvp.firebasestorage.app',
  messagingSenderId: '512203471020',
  appId: '1:512203471020:web:fd5798afe473cd2a7b0709',
  measurementId: 'G-18K1WMLZZP',
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const functions = getFunctions(app, 'us-central1');
const createLiveKitToken = httpsCallable(functions, 'createLiveKitToken');
const endLiveKitCall = httpsCallable(functions, 'endLiveKitCall');

const state = {
  user: null,
  sessionsUnsub: null,
  sessionUnsub: null,
  activeSession: null,
  activeSessionId: null,
  room: null,
  localVideoEnabled: false,
  localAudioEnabled: true,
  incomingCallKey: '',
};
const ui = buildUi();

onAuthStateChanged(auth, (user) => {
  state.user = user;
  cleanupSessionListeners();
  if (!user) return setActiveSession(null, null);
  const sessionsQuery = query(collection(db, 'sessions'), where('participants', 'array-contains', user.uid));
  state.sessionsUnsub = onSnapshot(sessionsQuery, (snapshot) => {
    const active = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
      .filter((item) => item.status === 'active')
      .sort((a, b) => timestampMillis(b.startedAt || b.createdAt) - timestampMillis(a.startedAt || a.createdAt))[0];
    setActiveSession(active?.id || null, active || null);
  }, (error) => {
    console.error('LiveKit session listener failed', error);
  });
});

function buildUi() {
  const headerButtons = document.createElement('div');
  headerButtons.className = 'lk-header-call-buttons';
  headerButtons.innerHTML = `
    <button class="lk-call-icon-btn" type="button" data-lk-audio aria-label="Iniciar llamada" title="Llamada"><span class="lk-call-icon" data-call-icon="phone"></span></button>
    <button class="lk-call-icon-btn" type="button" data-lk-video aria-label="Iniciar videollamada" title="Videollamada"><span class="lk-call-icon" data-call-icon="video"></span></button>`;

  const panel = document.createElement('section');
  panel.className = 'lk-call-panel';
  panel.innerHTML = `
    <header class="lk-call-panel__header"><div><p class="lk-call-title">Lissen</p><p class="lk-call-status" data-lk-status>Lista para conectar</p></div><button class="lk-call-btn danger" type="button" data-lk-hangup-top>Colgar</button></header>
    <main class="lk-call-stage"><div class="lk-remote-media" data-lk-remote><div class="lk-empty-state"><strong>Esperando conexion</strong><span>Cuando la otra persona se una, aparecera aqui.</span></div></div><div class="lk-local-preview" data-lk-local></div></main>
    <footer class="lk-call-panel__controls"><div class="lk-control-row"><button class="lk-call-btn secondary" type="button" data-lk-mic>Microfono</button><button class="lk-call-btn secondary" type="button" data-lk-camera>Camara</button><button class="lk-call-btn danger" type="button" data-lk-hangup>Colgar</button></div></footer>`;

  const incoming = document.createElement('section');
  incoming.className = 'lk-incoming-call';
  incoming.innerHTML = `
    <div class="lk-incoming-card">
      <span class="lk-incoming-kicker">Lissen</span>
      <strong data-lk-incoming-title>Llamada entrante</strong>
      <p data-lk-incoming-meta>Alguien quiere conectar contigo.</p>
      <div class="lk-incoming-actions">
        <button class="lk-incoming-btn accept" type="button" data-lk-answer>Contestar</button>
        <button class="lk-incoming-btn decline" type="button" data-lk-decline>Rechazar</button>
      </div>
    </div>`;

  const headerActions = document.querySelector('.header-actions');
  const clearBtn = document.querySelector('#clearChatBtn');
  if (headerActions && clearBtn) headerActions.insertBefore(headerButtons, clearBtn);
  else if (headerActions) headerActions.appendChild(headerButtons);
  else document.body.appendChild(headerButtons);
  document.body.append(panel, incoming);

  const api = {
    headerButtons,
    panel,
    incoming,
    status: panel.querySelector('[data-lk-status]'),
    remote: panel.querySelector('[data-lk-remote]'),
    local: panel.querySelector('[data-lk-local]'),
    audioBtn: headerButtons.querySelector('[data-lk-audio]'),
    videoBtn: headerButtons.querySelector('[data-lk-video]'),
    micBtn: panel.querySelector('[data-lk-mic]'),
    cameraBtn: panel.querySelector('[data-lk-camera]'),
    hangupBtns: panel.querySelectorAll('[data-lk-hangup], [data-lk-hangup-top]'),
    incomingTitle: incoming.querySelector('[data-lk-incoming-title]'),
    incomingMeta: incoming.querySelector('[data-lk-incoming-meta]'),
    answerBtn: incoming.querySelector('[data-lk-answer]'),
    declineBtn: incoming.querySelector('[data-lk-decline]'),
  };
  api.audioBtn.addEventListener('click', () => startCall('audio'));
  api.videoBtn.addEventListener('click', () => startCall('video'));
  api.micBtn.addEventListener('click', toggleMicrophone);
  api.cameraBtn.addEventListener('click', toggleCamera);
  api.hangupBtns.forEach((button) => button.addEventListener('click', () => hangUp(true)));
  api.answerBtn.addEventListener('click', () => answerIncomingCall());
  api.declineBtn.addEventListener('click', () => declineIncomingCall());
  window.addEventListener('beforeunload', () => state.room?.disconnect());
  return api;
}

function cleanupSessionListeners() {
  state.sessionsUnsub?.();
  state.sessionUnsub?.();
  state.sessionsUnsub = null;
  state.sessionUnsub = null;
}

function setActiveSession(sessionId, session) {
  if (!sessionId) {
    state.sessionUnsub?.();
    state.sessionUnsub = null;
    state.activeSession = null;
    state.activeSessionId = null;
    ui.headerButtons.classList.remove('is-visible');
    hideIncomingCall();
    hangUp(false);
    return;
  }
  if (sessionId === state.activeSessionId) {
    state.activeSession = session;
    renderCallButtons();
    handleIncomingCall(session);
    return;
  }
  state.sessionUnsub?.();
  state.activeSessionId = sessionId;
  state.activeSession = session;
  state.sessionUnsub = onSnapshot(doc(db, 'sessions', sessionId), (snapshot) => {
    const next = snapshot.exists() ? { id: snapshot.id, ...snapshot.data() } : null;
    if (!next || next.status !== 'active') return setActiveSession(null, null);
    state.activeSession = next;
    renderCallButtons();
    handleIncomingCall(next);
    if (next.livekitCall?.status === 'ended') {
      hideIncomingCall();
      if (state.room) {
        setCallStatus('La llamada termino.');
        hangUp(false);
      }
    }
  });
  renderCallButtons();
  handleIncomingCall(session);
}

function renderCallButtons() {
  ui.headerButtons.classList.toggle('is-visible', Boolean(state.activeSessionId));
}

function handleIncomingCall(session) {
  const call = session?.livekitCall;
  if (!call || call.status !== 'active' || !state.user || call.startedBy === state.user.uid || state.room) return;
  const key = `${session.id}:${call.startedBy || ''}:${call.mode || 'audio'}:${timestampMillis(call.startedAt || call.updatedAt)}`;
  if (state.incomingCallKey === key && ui.incoming.classList.contains('is-visible')) return;
  state.incomingCallKey = key;
  const caller = getOtherParticipantName(session) || 'La otra persona';
  const isVideo = call.mode === 'video';
  ui.incomingTitle.textContent = isVideo ? 'Videollamada entrante' : 'Llamada entrante';
  ui.incomingMeta.textContent = `${caller} quiere hablar contigo.`;
  ui.answerBtn.textContent = isVideo ? 'Contestar video' : 'Contestar';
  ui.incoming.classList.add('is-visible');
}

function hideIncomingCall() {
  ui.incoming.classList.remove('is-visible');
  state.incomingCallKey = '';
}

async function answerIncomingCall() {
  const mode = state.activeSession?.livekitCall?.mode || 'audio';
  hideIncomingCall();
  await startCall(mode, true);
}

async function declineIncomingCall() {
  hideIncomingCall();
  if (state.activeSessionId) await endLiveKitCall({ sessionId: state.activeSessionId });
}

async function startCall(mode, isAnswer = false) {
  if (!state.activeSessionId || state.room) return;
  setCallButtonsBusy(true);
  hideIncomingCall();
  ui.panel.classList.add('is-visible');
  setCallStatus(mode === 'video' ? 'Preparando videollamada...' : 'Preparando llamada...');
  try {
    const response = await createLiveKitToken({ sessionId: state.activeSessionId, mode, joinExisting: isAnswer });
    const { serverUrl, participantToken } = response.data;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    state.room = room;
    state.localVideoEnabled = mode === 'video';
    state.localAudioEnabled = true;
    bindRoom(room);
    await room.connect(serverUrl, participantToken);
    await room.localParticipant.setMicrophoneEnabled(true);
    if (mode === 'video') await room.localParticipant.setCameraEnabled(true);
    attachExistingRemoteTracks();
    renderLocalTracks();
    updateControlLabels();
    setCallStatus('Conectado.');
  } catch (error) {
    console.error('LiveKit call failed', error);
    setCallStatus(error?.message || 'No pude iniciar la llamada.');
    await hangUp(false);
  } finally {
    setCallButtonsBusy(false);
  }
}

function bindRoom(room) {
  room.on(RoomEvent.TrackSubscribed, (track) => attachRemoteTrack(track));
  room.on(RoomEvent.TrackUnsubscribed, (track) => detachTrack(track));
  room.on(RoomEvent.TrackPublished, (publication) => subscribeToPublication(publication));
  room.on(RoomEvent.ParticipantConnected, (participant) => {
    setCallStatus('La otra persona se unio.');
    attachParticipantTracks(participant);
  });
  room.on(RoomEvent.ParticipantDisconnected, () => setCallStatus('La otra persona salio de la llamada.'));
  room.on(RoomEvent.Disconnected, () => {
    clearMedia();
    state.room = null;
    ui.panel.classList.remove('is-visible');
  });
}

function attachExistingRemoteTracks() {
  state.room?.remoteParticipants.forEach((participant) => attachParticipantTracks(participant));
}

function attachParticipantTracks(participant) {
  participant?.trackPublications?.forEach((publication) => {
    if (publication.track) attachRemoteTrack(publication.track);
    else subscribeToPublication(publication);
  });
}

function subscribeToPublication(publication) {
  if (!publication || publication.isSubscribed) return;
  try {
    publication.setSubscribed?.(true);
  } catch (error) {
    console.warn('LiveKit subscribe failed', error);
  }
}

function attachRemoteTrack(track) {
  const trackId = track.sid || track.mediaStreamTrack?.id || '';
  if (trackId && ui.remote.querySelector(`[data-lk-track-id="${trackId}"]`)) return;
  const element = track.attach();
  if (trackId) element.dataset.lkTrackId = trackId;
  element.autoplay = true;
  element.playsInline = true;
  if (track.kind === 'audio') element.hidden = true;
  ui.remote.querySelector('.lk-empty-state')?.remove();
  ui.remote.appendChild(element);
  element.play?.().catch(() => {});
}

function detachTrack(track) {
  track.detach().forEach((element) => element.remove());
  ensureRemotePlaceholder();
}

function renderLocalTracks() {
  ui.local.innerHTML = '';
  state.room?.localParticipant.trackPublications.forEach((publication) => {
    const track = publication.track;
    if (!track || track.kind !== 'video') return;
    const element = track.attach();
    element.autoplay = true;
    element.muted = true;
    element.playsInline = true;
    ui.local.appendChild(element);
  });
}

async function toggleMicrophone() {
  if (!state.room) return;
  state.localAudioEnabled = !state.localAudioEnabled;
  await state.room.localParticipant.setMicrophoneEnabled(state.localAudioEnabled);
  updateControlLabels();
}

async function toggleCamera() {
  if (!state.room) return;
  state.localVideoEnabled = !state.localVideoEnabled;
  await state.room.localParticipant.setCameraEnabled(state.localVideoEnabled);
  renderLocalTracks();
  updateControlLabels();
}

async function hangUp(markEnded) {
  const sessionId = state.activeSessionId;
  const room = state.room;
  if (!room && !ui.panel.classList.contains('is-visible')) return;
  try {
    room?.disconnect();
    if (markEnded && sessionId) await endLiveKitCall({ sessionId });
  } catch (error) {
    console.error('LiveKit hangup failed', error);
  } finally {
    state.room = null;
    state.localVideoEnabled = false;
    state.localAudioEnabled = true;
    clearMedia();
    ui.panel.classList.remove('is-visible');
    updateControlLabels();
  }
}

function clearMedia() {
  ui.remote.querySelectorAll('video, audio').forEach((element) => element.remove());
  ui.local.innerHTML = '';
  ensureRemotePlaceholder();
}

function ensureRemotePlaceholder() {
  if (!ui.remote.querySelector('video, audio, .lk-empty-state')) ui.remote.innerHTML = '<div class="lk-empty-state"><strong>Esperando conexion</strong><span>Cuando la otra persona se una, aparecera aqui.</span></div>';
}

function setCallButtonsBusy(isBusy) {
  ui.audioBtn.disabled = isBusy;
  ui.videoBtn.disabled = isBusy;
  ui.answerBtn.disabled = isBusy;
  ui.declineBtn.disabled = isBusy;
}

function setCallStatus(text) { ui.status.textContent = text; }
function updateControlLabels() { ui.micBtn.textContent = state.localAudioEnabled ? 'Silenciar' : 'Activar microfono'; ui.cameraBtn.textContent = state.localVideoEnabled ? 'Apagar camara' : 'Activar camara'; }
function timestampMillis(value) { if (!value) return 0; if (typeof value.toMillis === 'function') return value.toMillis(); if (value instanceof Date) return value.getTime(); if (typeof value === 'number') return value; return 0; }
function getOtherParticipantName(session) { const uid = state.user?.uid; if (!uid) return ''; if ((session.speakerId === uid || session.speakerUserId === uid) && session.listenerAlias) return session.listenerAlias; if ((session.listenerId === uid || session.listenerUserId === uid) && session.speakerAlias) return session.speakerAlias; return ''; }
