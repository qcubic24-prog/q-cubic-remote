// Q-CUBIC Remote - host window: meets the phone on the relay, then streams the screen directly.
// Copyright (c) 2026 Pruthvi. All rights reserved.
'use strict';

const N = window.QCRNet;
const $ = (id) => document.getElementById(id);

// fast = Smooth, balanced = HD (default), sharp = Ultra
const QUALITY = {
  fast:     { maxWidth: 1280, fps: 60, bitrate: 4000000,  pref: 'maintain-framerate',  hint: 'motion' },
  balanced: { maxWidth: 1920, fps: 30, bitrate: 8000000,  pref: 'maintain-resolution', hint: 'detail' },
  sharp:    { maxWidth: 2560, fps: 30, bitrate: 16000000, pref: 'maintain-resolution', hint: 'text' },
};
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;

let info = null;
let topics = null;
let trusted = new Map();      // kid -> { key, secret, name }
let code = null, codeKey = null, codeExpires = 0, fails = 0;
let session = null;           // { sid, key, relay, pc, stream, sender, track, pairing, phoneName }

function log(t) { if (info && info.debug) window.qcr.log(t); }
function setStatus(text, on) { $('status').textContent = text; $('dot').classList.toggle('on', !!on); }

async function newCode() {
  code = N.randomDigits(6);
  codeExpires = Date.now() + CODE_LIFETIME_MS;
  fails = 0;
  $('code').textContent = code;
  codeKey = await N.pairKey(info.deviceId, code);
  log('[pair-code] ' + code);
}

async function loadTrusted(list) {
  trusted = new Map();
  for (const t of list) trusted.set(t.kid, { key: await N.trustKey(t.secret), secret: t.secret, name: t.name });
  $('phones').textContent = list.length ? list.map((t) => t.name).join(', ') : 'None yet';
}

function stopSession() {
  if (!session) return;
  try { session.pc.close(); } catch (e) {}
  if (session.stopCrop) { try { session.stopCrop(); } catch (e) {} }
  if (session.stream) session.stream.getTracks().forEach((t) => t.stop());
  if (session.audio) session.audio.getTracks().forEach((t) => t.stop());
  session = null;
  window.qcr.awake(false);
}

async function applyQuality(name) {
  if (!session || !session.sender || !session.track) return;
  const q = QUALITY[name] || QUALITY.balanced;
  try { session.track.contentHint = q.hint; } catch (e) {}
  const s = session.track.getSettings();
  const scale = s.width && s.width > q.maxWidth ? s.width / q.maxWidth : 1;
  try {
    const p = session.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = q.bitrate;
    p.encodings[0].maxFramerate = q.fps;
    p.encodings[0].scaleResolutionDownBy = scale;
    p.degradationPreference = q.pref;
    await session.sender.setParameters(p);
    log('quality ' + name + ' scale ' + scale.toFixed(2));
  } catch (e) { log('quality error ' + e.message); }
}

function preferH264(transceiver) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    const h264 = caps.codecs.filter((c) => /h264/i.test(c.mimeType));
    const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
    if (h264.length) transceiver.setCodecPreferences([...h264, ...rest]);
  } catch (e) {}
}

async function send(relay, sid, key, obj) {
  const env = await N.seal(key, obj);
  relay.publish(topics.outbox(sid), JSON.stringify(env));
}

// Capture the PC screen and send it to the phone. For one app (crop = true), only the app window's
// area of the screen is sent, so the phone gets the app in its own (portrait) shape.
async function showTarget(s, crop) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { max: 3840 }, height: { max: 2160 }, frameRate: { ideal: 60, max: 60 } }, audio: false });
  } catch (e) { log('capture failed ' + e.message); return false; }
  if (session !== s) { stream.getTracks().forEach((t) => t.stop()); return false; }
  const old = s.stream, oldStop = s.stopCrop;
  s.stopCrop = null;
  const gen = s.gen = (s.gen || 0) + 1;      // which "open" this picture belongs to
  const screenTrack = stream.getVideoTracks()[0];
  screenTrack.contentHint = 'detail';
  let track = screenTrack;
  if (crop && typeof MediaStreamTrackProcessor === 'function') {
    const c = cropPipeline(s, screenTrack, gen);
    track = c.track; s.stopCrop = c.stop;
  }
  s.stream = stream;
  s.track = track;
  track.contentHint = 'detail';
  await s.sender.replaceTrack(track);
  if (oldStop) oldStop();
  if (old) old.getTracks().forEach((t) => t.stop());
  applyQuality(s.quality || 'balanced');
  if (track === screenTrack) setTimeout(() => { if (session === s && s.gen === gen) reply(s, { t: 'ev', e: 'frame', g: gen }); }, 300);
  return gen;
}

// Cut the app window's rectangle out of every screen frame (no copying of pixels).
function cropPipeline(s, screenTrack, gen) {
  const st = { rect: null, alive: true, missing: 0, sent: false };
  const poll = async () => {
    if (!st.alive) return;
    try {
      const r = await window.qcr.qos('rect');
      if (r && r.width > 20 && r.height > 20 && !r.minimized) { st.rect = r; st.missing = 0; }
      else if (++st.missing === 8 && session === s && st.alive && s.gen === gen) reply(s, { t: 'ev', e: 'closed', g: gen });
    } catch (e) {}
    if (st.alive) setTimeout(poll, 400);
  };
  poll();
  const processor = new MediaStreamTrackProcessor({ track: screenTrack });
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  const even = (n) => Math.max(0, Math.floor(n / 2) * 2);
  const transformer = new TransformStream({
    transform(frame, ctl) {
      const r = st.rect;
      if (!r) { frame.close(); return; }       // wait until the window position is known
      const fw = frame.codedWidth, fh = frame.codedHeight;
      const kx = fw / (r.sw || fw), ky = fh / (r.sh || fh);
      let x = even((r.x - (r.sx || 0)) * kx), y = even((r.y - (r.sy || 0)) * ky);
      let w = even(r.width * kx), h = even(r.height * ky);
      if (x >= fw || y >= fh) { frame.close(); return; }
      w = Math.min(w, even(fw - x)); h = Math.min(h, even(fh - y));
      if (w < 16 || h < 16) { frame.close(); return; }
      let out;
      try { out = new VideoFrame(frame, { visibleRect: { x, y, width: w, height: h }, displayWidth: w, displayHeight: h }); }
      catch (e) { out = null; }
      frame.close();
      if (out) {
        ctl.enqueue(out);
        // Tell the phone the new app's picture is on its way, so it never shows the old one.
        if (!st.sent && st.alive && session === s && s.gen === gen) { st.sent = true; reply(s, { t: 'ev', e: 'frame', g: gen }); }
      }
    },
  });
  processor.readable.pipeThrough(transformer).pipeTo(generator.writable).catch(() => {});
  return {
    track: generator,
    stop: () => { st.alive = false; try { generator.stop(); } catch (e) {} },
  };
}

async function hideTarget(s) {
  s.gen = (s.gen || 0) + 1;
  if (s.stopCrop) { s.stopCrop(); s.stopCrop = null; }
  if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
  s.stream = null; s.track = null;
  try { await s.sender.replaceTrack(null); } catch (e) {}
}

// Big answers (app icons, wallpaper) are split so they fit through the data channel.
const CHUNK = 48000;
function reply(s, obj) {
  if (!s.channel || s.channel.readyState !== 'open') return;
  const text = JSON.stringify(obj);
  if (text.length <= CHUNK) { s.channel.send(text); return; }
  const n = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < n; i++) s.channel.send(JSON.stringify({ t: 'part', id: obj.id, i, n, s: text.slice(i * CHUNK, (i + 1) * CHUNK) }));
}

const SHOW_OPS = new Set(['openApp', 'openSettings', 'openWindow', 'desktop', 'maximize']);
// Opening apps and going home run one after another, never mixed up.
const ORDERED = new Set(['openApp', 'openSettings', 'openWindow', 'desktop', 'home', 'closeWindow', 'minimize', 'maximize']);
let queue = Promise.resolve();
function onRequest(s, ev) {
  const op = String(ev.op || '');
  const work = async () => {
    let data = null;
    try {
      data = await window.qcr.qos(op, ev.args || {});
      if (SHOW_OPS.has(op) && data && data.ok) {
        const gen = await showTarget(s, !!data.crop);
        data.ok = !!gen; data.gen = gen || 0;
      }
      if (op === 'home' || op === 'closeWindow' || op === 'minimize') await hideTarget(s);
    } catch (e) { data = { ok: false, error: e.message }; }
    reply(s, { t: 'res', id: ev.id, data });
  };
  if (ORDERED.has(op)) queue = queue.then(work, work);
  else work();
}

// The PC's sound, sent for the whole time the phone is connected (music, videos, calls).
async function startAudio(s) {
  if (s.audio || !s.audioSender) return;
  try {
    const st = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    st.getVideoTracks().forEach((t) => t.stop());
    const a = st.getAudioTracks()[0];
    if (!a) $('sound').textContent = 'Sound: Windows gave no sound to share.';
    if (!a || session !== s) { st.getTracks().forEach((t) => t.stop()); return; }
    a.contentHint = 'music';
    s.audio = st;
    await s.audioSender.replaceTrack(a);
    try {
      const p = s.audioSender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = 128000;
      await s.audioSender.setParameters(p);
    } catch (e) {}
    log('audio on');
    $('sound').textContent = 'Sound: sending this PC’s sound to the phone.';
  } catch (e) { log('audio failed ' + e.message); $('sound').textContent = 'Sound: could not capture this PC’s sound (' + e.message + ').'; }
}

// Sharper start and music-quality stereo sound (the browser's defaults are made for video calls).
function tuneSdp(sdp) {
  const lines = sdp.split('\r\n');
  const pts = { opus: [], video: [] };
  lines.forEach((l) => {
    const m = l.match(/^a=rtpmap:(\d+) ([\w-]+)\//);
    if (!m) return;
    if (/opus/i.test(m[2])) pts.opus.push(m[1]);
    if (/H264|VP8|VP9|AV1/i.test(m[2])) pts.video.push(m[1]);
  });
  return lines.map((l) => {
    const m = l.match(/^a=fmtp:(\d+) (.*)$/);
    if (!m) return l;
    if (pts.opus.includes(m[1]) && !/stereo=/.test(m[2])) return l + ';stereo=1;sprop-stereo=1;maxaveragebitrate=128000';
    if (pts.video.includes(m[1]) && !/x-google-start-bitrate/.test(m[2])) return l + ';x-google-start-bitrate=3000';
    return l;
  }).join('\r\n');
}

async function startSession(sid, key, relay, hello, pairing) {
  stopSession();
  const s = { sid, key, relay, pairing, phoneName: String(hello.name || 'Phone').slice(0, 40) };
  session = s;
  setStatus('Phone found. Connecting...', true);

  // Direct when the networks allow it, through the TURN relay when they do not.
  let turn = [];
  try { turn = (await window.qcr.turn()) || []; } catch (e) {}
  if (session !== s) return;
  const ice = N.ICE_SERVERS.concat(turn);
  const pc = new RTCPeerConnection({ iceServers: ice });
  s.pc = pc;
  // The video starts empty; the phone chooses an app (or the whole screen) after connecting.
  const tr = pc.addTransceiver('video', { direction: 'sendonly' });
  s.sender = tr.sender;
  preferH264(tr);
  s.audioSender = pc.addTransceiver('audio', { direction: 'sendonly' }).sender;

  const ch = pc.createDataChannel('input', { ordered: true });
  s.channel = ch;
  ch.onopen = async () => {
    if (!s.pairing) return;
    const secret = N.newSecret();
    const kid = await N.keyId(secret);
    ch.send(JSON.stringify({ t: 'trust', secret, deviceId: info.deviceId, name: info.hostName }));
    await window.qcr.addTrusted({ kid, secret, name: s.phoneName });
    const fresh = await window.qcr.info();
    await loadTrusted(fresh.trusted);
    await newCode();            // a code works only once
  };
  ch.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.t === 'quality') { s.quality = ev.v; applyQuality(ev.v); return; }
    if (ev.t === 'q') { onRequest(s, ev); return; }
    window.qcr.sendInput(ev);
  };

  pc.onconnectionstatechange = () => {
    if (session !== s) return;
    const st = pc.connectionState;
    if (st === 'connected') { setStatus('Connected to ' + s.phoneName + '.', true); applyQuality(s.quality || 'balanced'); window.qcr.awake(true); startAudio(s); }
    if (st !== 'connected' && st !== 'connecting') window.qcr.awake(false);
    if (st === 'failed' || st === 'closed') window.qcr.qos('home');
    if (st === 'failed') { setStatus('Could not connect to the phone on this network.', false); stopSession(); }
    if (st === 'disconnected' || st === 'closed') { setStatus('Phone disconnected. Waiting...', false); }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription({ type: 'offer', sdp: tuneSdp(offer.sdp) });
  await N.waitForIce(pc, 3000);
  await send(relay, sid, key, { type: 'offer', sdp: pc.localDescription.sdp, pairing, hostName: info.hostName, ice: turn });
  log('offer sent to ' + sid);
}

async function onRelayMessage(topic, payload, relay) {
  if (topic !== topics.inbox) return;
  let env; try { env = JSON.parse(payload); } catch (e) { return; }
  if (!env || typeof env.sid !== 'string' || !/^[a-f0-9]{16,48}$/.test(env.sid) || !env.iv || !env.ct) return;

  // An answer for the session that is starting
  if (session && session.sid === env.sid) {
    try {
      const msg = await N.open(session.key, env);
      if (msg.type === 'answer' && session.pc && !session.pc.currentRemoteDescription) {
        await session.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        log('answer applied');
      }
    } catch (e) {}
    return;
  }

  // A new phone saying hello. The phone says it on every relay and repeats it until the PC
  // answers, so each hello is handled once only (two answers at once would break the connection).
  if (seenSids.has(env.sid)) return;
  let key, pairing;
  if (env.kid) {
    const t = trusted.get(String(env.kid));
    if (!t) return;
    key = t.key; pairing = false;
  } else {
    if (Date.now() > codeExpires) await newCode();
    key = codeKey; pairing = true;
  }
  seenSids.set(env.sid, Date.now());
  if (seenSids.size > 200) { const old = Date.now() - 10 * 60000; for (const [k, t] of seenSids) if (t < old) seenSids.delete(k); }
  let hello;
  try { hello = await N.open(key, env); }
  catch (e) {
    seenSids.delete(env.sid);
    if (pairing && ++fails >= MAX_FAILS) await newCode();
    return;
  }
  if (hello.type !== 'hello' || Math.abs(Date.now() - Number(hello.ts)) > 10 * 60 * 1000) return;
  startSession(env.sid, key, relay, hello, pairing);
}

const seenSids = new Map();
const relayByUrl = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keep one live connection per relay, reconnecting after drops.
async function relayLoop(url) {
  let attempt = 0;
  for (;;) {
    const r = new N.Relay(url);
    r.onMessage(onRelayMessage);
    r.subscribe(topics.inbox);
    const closed = new Promise((res) => { r.onclose = res; });
    try {
      await r.connect();
      attempt = 0;
      relayByUrl[url] = r;
      updateRelayText();
      log('relay ok ' + url);
      await closed;
    } catch (e) {
      log('relay fail ' + url + ' ' + e.message);
    }
    relayByUrl[url] = null;
    updateRelayText();
    await sleep(Math.min(30000, 2000 * ++attempt));
  }
}

function updateRelayText() {
  const live = Object.values(relayByUrl).filter((r) => r && r.ready).length;
  $('relay').textContent = live ? 'Online: ready for your phone from any network.' : 'Offline: check this PC’s internet.';
  if (!session) setStatus(live ? 'Waiting for your phone...' : 'Not online yet...', false);
}

(async () => {
  info = await window.qcr.info();
  const id = info.deviceId;
  $('deviceId').textContent = id.slice(0, 3) + ' ' + id.slice(3, 6) + ' ' + id.slice(6);
  log('[device-id] ' + id);
  topics = await N.topics(id);
  await loadTrusted(info.trusted);
  await newCode();
  $('newCode').onclick = () => newCode();
  // Relay for mobile data / strict networks
  const showTurn = (r) => {
    $('turnLink').value = (r && r.link) || '';
    $('turnState').textContent = r && r.link ? 'Your relay link is saved. Mobile data will work.'
      : r && r.builtin ? 'Using the Q-CUBIC relay. Mobile data will work.'
      : 'No relay yet: home Wi-Fi to most networks works, some mobile data may not.';
  };
  showTurn(await window.qcr.turnLink());
  $('turnSave').onclick = async () => {
    const r = await window.qcr.turnLink($('turnLink').value);
    if (!r.ok) { $('turnState').textContent = 'That is not a link. It should start with https://'; return; }
    const list = await window.qcr.turn();
    showTurn(r);
    if (r.link && !list.length) $('turnState').textContent = 'Saved, but the relay did not answer. Check the link.';
  };
  $('clearPhones').onclick = async () => { await window.qcr.clearTrusted(); await loadTrusted([]); stopSession(); };
  setInterval(() => { if (Date.now() > codeExpires) newCode(); updateRelayText(); }, 15000);
  for (const url of (info.brokers || N.BROKERS)) relayLoop(url);
})();
