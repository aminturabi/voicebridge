// VoiceBridge AI — translator app logic (Manifest V3, no build step).
// v0.5.2: call auto-resumes after reconnect; face capture has a 5-min timeout;
// mic-start failures no longer leak the mic/audio context; code-1006 double
// log collapsed + dead-tunnel guidance after 3 in a row; worklet resampling fixed.
// v0.5.1: chunk brake (no busy flood), reconnect backoff fixed, close reason logged.
// v0.5.0: video-call UI (light theme, call stage, subtitle overlay, self-view)
// + in-extension face capture: records a 10 s camera clip and uploads it to
// the bridge, which prepares the MuseTalk avatar from it.
const $ = (id) => document.getElementById(id);

let ws = null;
let seq = 0;
let inFlight = 0;   // chunks sent, result/error not yet back (brake input)
let streaming = false;
let micStream = null;
let audioCtx = null;
let workletNode = null;
let playQueue = [];       // {seq, b64, videoB64} waiting to play
let playing = false;
let expectedSeq = 0;      // next sequence number to play (keeps media in order)
let reconnectTimer = null;
let reconnectDelay = 1000;
let backendUrl = "";
let backendToken = "";
let authFailed = false;
let authed = false;
let skippedSeqs = new Set();
let currentAudio = null;
let currentVideo = null;
let queueWaitSince = 0;
let camStream = null;     // self-view / face-capture camera stream
let capturing = false;
let captureTimer = null;  // 5-min face-setup timeout (fix 7)
let callActive = false;   // a call was in progress when the socket dropped (auto-resume, fix 6)
let consec1006 = 0;       // consecutive abnormal (1006) closes (dead-tunnel guidance, fix 10)
const FACE_REC_MS = () => (window.__FACE_REC_MS || 10000);

// ---- tiny helpers ---------------------------------------------------------
function log(msg, cls = "") {
  const el = $("log");
  const d = document.createElement("div");
  if (cls) d.className = cls;
  d.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  el.prepend(d);
  while (el.children.length > 200) el.lastChild.remove();
}
window.addEventListener("error", (ev) => { try { log("Page error: " + (ev.message || (ev.error && ev.error.message) || ev.error), "err"); } catch (_) {} });
function setStatus(s) {
  const p = $("status");
  p.className = "pill " + s;
  p.textContent = { disconnected: "Disconnected", connecting: "Connecting…", connected: "Connected", error: "Error" }[s] || s;
}
function addCaption(boxId, text, seqN) {
  const box = $(boxId);
  if (box.querySelector('[style]')) box.innerHTML = "";
  const d = document.createElement("div");
  d.className = "line";
  const s = document.createElement("span");
  s.className = "seq"; s.textContent = "#" + seqN;
  d.appendChild(s); d.appendChild(document.createTextNode(text));
  box.appendChild(d);
  while (box.children.length > 12) box.firstChild.remove();
}
function f32ToB64(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(i16.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] || "");
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}
function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
function setFaceStatus(t) { $("faceStatus").textContent = t; }

// ---- connection -----------------------------------------------------------
function connect() {
  backendUrl = $("backendUrl").value.trim().replace(/\/+$/, "");
  backendToken = $("accessToken").value.trim();
  authFailed = false; authed = false;
  if (!backendUrl) { log("Enter the backend URL first (the BACKEND URL printed by the Colab bridge cell).", "err"); return; }
  if (!backendToken) { log("Enter the access token too — the bridge cell prints a fresh one every run. Without it the server closes the connection.", "err"); return; }
  try { new URL(backendUrl); } catch { log("That doesn't look like a valid URL.", "err"); return; }
  disconnect(true);
  setStatus("connecting");
  log("Connecting to " + backendUrl + " …");
  const wsUrl = backendUrl.replace(/^http/, "ws") + "/ws/translate";
  ws = new WebSocket(wsUrl);
  ws.onopen = () => {
    setStatus("connected");
    // NOTE: reconnectDelay resets on "ready" (auth success), NOT here: a
    // server that accepts the socket then refuses it (e.g. too many
    // connections) used to reset the backoff every attempt, so retries
    // hammered every ~2 s forever (live 2026-12-10).
    log("WebSocket connected — waiting for auth.");
    // NOTE: do NOT sendConfig() here. The v2 server expects {type:"auth"} as the
    // FIRST message and closes the connection on anything else (4401).
  };
  ws.onmessage = (e) => { try { handleMsg(JSON.parse(e.data)); } catch (err) { log("Bad message from backend.", "err"); } };
  ws.onclose = (e) => {
    setStatus("disconnected");
    // stop(false) tears the mic down but leaves callActive alone, so the
    // "ready" handler can resume the call once the socket is back (fix 6).
    if (streaming) stop(false);
    _resetCapture(); // a dropped socket can never deliver avatar_result (fix 7)
    const why = (e && e.reason) ? ": " + e.reason : "";
    const code = (e && e.code && e.code !== 1000) ? " (code " + e.code + ")" : "";
    log("Connection closed" + why + code + ".", "err");
    // 1006 = abnormal close (handshake never completed / tunnel dead). Count
    // consecutive ones; after 3, say plainly what to do (fix 10).
    if (e && e.code === 1006) {
      consec1006++;
      if (consec1006 === 3) log("Tunnel looks dead — re-run the bridge cell in Colab and paste the NEW URL + token.", "err");
    } else {
      consec1006 = 0;
    }
    scheduleReconnect();
  };
  // No log here: onerror fires for the SAME event onclose reports, so logging
  // in both printed two lines per failed attempt (fix 10). onclose carries it.
  ws.onerror = () => { setStatus("error"); };
}
function disconnect(silent) {
  authed = false;
  clearTimeout(reconnectTimer);
  _resetCapture();
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} ws = null; }
  if (!silent) { setStatus("disconnected"); log("Disconnected."); }
}
function scheduleReconnect() {
  if (authFailed) { log("Not retrying — authentication failed. Re-run the bridge cell and paste the NEW token."); return; }
  if (!$("autoReconnect").checked) { log("Auto-reconnect is off."); return; }
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    log(`Retrying connection in ${reconnectDelay / 1000}s … (Colab may have recycled — re-run the bridge cell if this keeps failing)`);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    connect();
  }, reconnectDelay);
}
function sendConfig() {
  if (!authed) return; // never send config before the auth handshake completes
  if (!ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({
    type: "config",
    source_lang: $("srcLang").value,   // "auto" | "en" | "zh" | "ar"
    target_lang: $("tgtLang").value,
    lipsync: $("lipSync").checked,     // ask the bridge for MuseTalk video per chunk
  }));
}

// ---- camera: self-view + face capture --------------------------------------
async function openCamera() {
  if (camStream) return camStream;
  camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
  return camStream;
}
function closeCamera() {
  if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
  $("selfVideo").style.display = "none";
  $("camVideo").style.display = "none";
}
async function showSelfView() {
  try {
    const s = await openCamera();
    const v = $("selfVideo");
    v.srcObject = s; v.style.display = "block";
    await v.play().catch(() => {});
  } catch (_) { /* camera is cosmetic during a call — audio still works */ }
}
function _resetCapture(msg) {
  // End a face-setup attempt and free the button: called on avatar_result,
  // on timeout, on disconnect, and on capture failure. Without this a
  // connection drop mid-prep left `capturing` true and the button disabled
  // until the page was reloaded.
  capturing = false;
  clearTimeout(captureTimer); captureTimer = null;
  $("btnFace").disabled = false;
  if (msg) setFaceStatus(msg);
}
async function captureFace() {
  if (capturing) return;
  if (!ws || ws.readyState !== 1 || !authed) { log("Connect to the backend first, then set up your face.", "err"); return; }
  let stream;
  try {
    stream = await openCamera();
  } catch (e) { log("Camera blocked — allow camera access for this page, then try again.", "err"); return; }
  capturing = true;
  $("btnFace").disabled = true;
  // 5-minute timeout: if the connection drops mid-prep no avatar_result ever
  // arrives, so without this the button stays disabled until reload.
  clearTimeout(captureTimer);
  captureTimer = setTimeout(() => {
    if (capturing) {
      _resetCapture("Face setup timed out (5 min) — the connection may have dropped. Reconnect and try again.");
      log("Face setup timed out — no answer from the notebook in 5 minutes.", "err");
    }
  }, 5 * 60 * 1000);
  const cam = $("camVideo");
  cam.srcObject = stream; cam.style.display = "block";
  $("stagePlaceholder").style.display = "none";
  await cam.play().catch(() => {});
  const secs = Math.round(FACE_REC_MS() / 1000);
  setFaceStatus(`Recording your face for ${secs}s — look at the camera, keep your whole face in frame, stay still-ish.`);
  log(`📷 Recording your face (${secs}s)…`);
  let rec;
  try {
    rec = new MediaRecorder(stream, { mimeType: "video/webm" });
  } catch (e) {
    log("This browser cannot record a face clip (MediaRecorder failed: " + (e && e.message || e) + ").", "err");
    _resetCapture("Face capture is not supported in this browser.");
    if (!streaming) closeCamera();
    return;
  }
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise((r) => { rec.onstop = r; });
  rec.start();
  setTimeout(() => { try { rec.stop(); } catch {} }, FACE_REC_MS());
  await stopped;
  cam.style.display = "none";
  if (!streaming) closeCamera(); else showSelfView();
  try {
    const b64 = await blobToB64(new Blob(chunks, { type: "video/webm" }));
    setFaceStatus("Face recorded — sending it to the notebook and preparing your avatar. This takes 1-3 minutes, keep this tab open…");
    log("📤 Face clip sent — preparing your avatar (1-3 min)…");
    ws.send(JSON.stringify({ type: "avatar", format: "webm", video_b64: b64 }));
  } catch (e) {
    setFaceStatus("Could not send the face clip — try again.");
    log("Face upload failed: " + (e && e.message || e), "err");
    _resetCapture();
  }
  // capturing stays true until avatar_result arrives, the timeout fires,
  // or the connection drops (all of which reset it now).
}

// ---- microphone streaming (16 kHz mono PCM via packaged AudioWorklet) -----
async function start() {
  if (!ws || ws.readyState !== 1) { log("Connect to the backend first.", "err"); return; }
  if (!authed) { log("Still authenticating with the backend — wait a second and try again.", "err"); return; }
  if (streaming) return;
  log("Requesting microphone access… (if a permission prompt appears in the address bar, allow it)");
  sendConfig();
  const micP = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  try {
    micStream = await Promise.race([
      micP,
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("mic prompt timed out"), { name: "TimeoutError" })), 20000)),
    ]);
  } catch (e) {
    // If the mic resolves LATE (after the timeout won the race) its stream
    // would otherwise leak unowned - stop it unless it became our micStream.
    micP.then((s) => { if (s !== micStream) s.getTracks().forEach((t) => t.stop()); }).catch(() => {});
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    if (e && e.name === "TimeoutError") log("Mic request timed out — the browser's permission prompt may be waiting unanswered in the address bar. Allow the mic, then press Start again.", "err");
    else log("Microphone blocked — allow mic access for this page.", "err");
    return;
  }
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));
  } catch (e) {
    log("Audio capture failed to start (" + (e && e.message || e) + "). Reload the extension page and try again.", "err");
    // The old code returned here leaking both: the mic was already open and
    // the AudioContext already created. Stop/close them (fix 8).
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
    return;
  }
  try { if (audioCtx.state === "suspended") await audioCtx.resume(); } catch (_) {}
  const src = audioCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(audioCtx, "vb-pcm");
  // The sample rate goes to the worklet BEFORE the node is connected, so the
  // first buffer is already resampled at the right rate (the worklet also
  // reads the AudioWorkletGlobalScope sampleRate as its initial value).
  workletNode.port.postMessage({ sampleRate: audioCtx.sampleRate });
  workletNode.port.onmessage = (e) => sendChunk(e.data);
  src.connect(workletNode);
  streaming = true; callActive = true; seq = 0; inFlight = 0; expectedSeq = 0; playQueue = []; skippedSeqs.clear(); queueWaitSince = 0;
  $("btnStart").disabled = true; $("btnStop").disabled = false;
  $("liveChip").style.display = "block";
  showSelfView();
  log("🎙️ Call started — speak now. (mic audio: " + audioCtx.state + " @ " + audioCtx.sampleRate + " Hz)");
}
function sendChunk(f32) {
  if (!streaming || !ws || ws.readyState !== 1) return;
  // Brake: the bridge processes one chunk at a time and holds at most 2.
  // Sending into a jam only earns "busy" rejections and dropped speech
  // (live 2026-12-10: a busy flood while the MuseTalk worker booted).
  // Hold new chunks until results come back; seq stays contiguous.
  if (inFlight >= 2) return;
  inFlight++;
  ws.send(JSON.stringify({ type: "chunk", seq: seq++, audio_b64: f32ToB64(f32), sample_rate: 16000 }));
}
function stop(sendStop = true) {
  if (!streaming) return;
  streaming = false;
  // Manual End (sendStop=true) cancels any auto-resume. A socket drop calls
  // stop(false), which leaves callActive set so the call resumes on reconnect.
  if (sendStop) callActive = false;
  playQueue = []; skippedSeqs.clear(); queueWaitSince = 0;
  if (currentAudio) { try { currentAudio.pause(); } catch {} currentAudio = null; }
  if (currentVideo) { try { currentVideo.pause(); } catch {} currentVideo = null; }
  if (ws && ws.readyState === 1 && sendStop) {
    ws.send(JSON.stringify({ type: "flush" }));
    ws.send(JSON.stringify({ type: "stop" }));
  }
  if (workletNode) { try { workletNode.disconnect(); } catch {} workletNode = null; }
  if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
  if (!capturing) closeCamera();
  $("btnStart").disabled = false; $("btnStop").disabled = true;
  $("liveChip").style.display = "none";
  log("⏹ Call ended.");
}

// ---- incoming results ------------------------------------------------------
function handleMsg(m) {
  if (m.type === "ready") {
    authed = true; reconnectDelay = 1000; consec1006 = 0;
    log("Backend ready."); sendConfig();
    // Auto-resume: if a call was in progress when the socket dropped, the
    // checkbox promised auto-reconnect - restart the call now (start()
    // resets seq/inFlight/expectedSeq/playQueue). Never auto-start a call
    // that was never started (callActive is false then).
    if (callActive && !streaming) { log("Connection back — resuming your call…"); start(); }
    return;
  }
  if (m.type === "config_ack") {
    log(`Backend config: source=${m.source_lang || "auto"} target=${m.target_lang}`);
    if (m.lipsync && !m.lipsync_available) log("Lip-sync is ON here, but the notebook has not loaded MuseTalk yet — run Step 14 there. Chunks will stay audio-only until then.", "err");
    else if (m.lipsync) log("Lip-sync on — chunks will arrive as MuseTalk video (a few seconds slower each).");
    return;
  }
  if (m.type === "avatar_result") {
    _resetCapture();
    if (m.ok) {
      setFaceStatus("✅ Avatar ready — press Start call and speak. Your face will speak the translation.");
      log("✅ Avatar ready — lip-sync is live.");
      if (!$("lipSync").checked) { $("lipSync").checked = true; sendConfig(); }
    } else {
      setFaceStatus("Avatar not ready: " + (m.message || "unknown error"));
      log("Avatar setup failed: " + (m.message || "?"), "err");
    }
    return;
  }
  if (m.type === "result") {
    inFlight = Math.max(0, inFlight - 1);
    if (m.transcript) { addCaption("srcCap", m.transcript, m.seq); $("capOverlaySrc").textContent = m.transcript; }
    if (m.translated) { addCaption("tgtCap", m.translated, m.seq); $("capOverlayTgt").textContent = m.translated; }
    const L = m.latency || {};
    const lat = `ASR ${L.asr ?? "?"}s · MT ${L.translation ?? "?"}s · TTS ${L.tts ?? "?"}s` + (L.lipsync != null ? ` · Lip-sync ${L.lipsync}s` : "");
    $("latency").textContent = "Last clip — " + lat;
    $("latencyChip").textContent = lat;
    if (m.lipsync_error) log("Lip-sync skipped for clip #" + m.seq + ": " + m.lipsync_error, "err");
    enqueueMedia(m.seq, m.audio_b64, m.video_b64);
    return;
  }
  if (m.type === "auth_required") { if (backendToken) ws.send(JSON.stringify({ type: "auth", token: backendToken })); else log("Backend wants an access token — paste it and reconnect.", "err"); return; }
  if (m.type === "auth_failed") { authFailed = true; setStatus("error"); log("Access token rejected — re-run the bridge cell and paste the NEW token.", "err"); return; }
  if (m.type === "pong") return;
  if (m.type === "error") { log("Backend: " + m.message, "err"); if (typeof m.seq === "number") { inFlight = Math.max(0, inFlight - 1); if (m.seq === expectedSeq) { expectedSeq++; pumpAudio(); } else skippedSeqs.add(m.seq); } return; }
}
// Ordered playback: only play the next expected sequence number. A queue item
// may carry a MuseTalk video (videoB64) with the translated audio muxed in —
// then we play the VIDEO on the stage (face + voice together) and skip the
// separate audio for that clip.
function enqueueMedia(seqN, b64, videoB64) {
  if (!b64 && !videoB64) { // silent / text-only clip: advance past it so playback never stalls
    if (seqN === expectedSeq) { expectedSeq++; pumpAudio(); }
    else skippedSeqs.add(seqN);
    return;
  }
  if (playQueue.some((q) => q.seq === seqN)) return; // duplicate guard
  playQueue.push({ seq: seqN, b64, videoB64 });
  playQueue.sort((a, b) => a.seq - b.seq);
  if (!queueWaitSince) queueWaitSince = Date.now();
  pumpAudio();
}
async function pumpAudio() {
  if (playing) return;
  while (skippedSeqs.has(expectedSeq)) { skippedSeqs.delete(expectedSeq); expectedSeq++; }
  let next = playQueue.find((q) => q.seq === expectedSeq);
  if (!next) {
    // Stall guard: after 4 s waiting on a lost clip, jump to the lowest queued clip.
    if (playQueue.length && Date.now() - queueWaitSince > 4000) { expectedSeq = Math.min(...playQueue.map((q) => q.seq)); queueWaitSince = Date.now(); next = playQueue.find((q) => q.seq === expectedSeq); }
    else return;
  }
  queueWaitSince = 0;
  playing = true;
  playQueue = playQueue.filter((q) => q !== next);
  const finishClip = () => {
    currentAudio = null;
    if (currentVideo) { try { currentVideo.pause(); } catch {} currentVideo = null; }
    expectedSeq++; playing = false; pumpAudio();
  };
  const playAudio = async () => {
    if (!next.b64) { finishClip(); return; }
    const url = URL.createObjectURL(b64ToBlob(next.b64, "audio/wav"));
    const audio = new Audio(url);
    currentAudio = audio;
    const done = () => { URL.revokeObjectURL(url); finishClip(); };
    audio.onended = done;
    audio.onerror = () => { log("Audio playback failed for clip #" + next.seq, "err"); done(); };
    try { await audio.play(); } catch { done(); }
  };
  if (next.videoB64) {
    const vUrl = URL.createObjectURL(b64ToBlob(next.videoB64, "video/mp4"));
    const video = $("lipVideo");
    currentVideo = video;
    video.style.display = "block";
    $("stagePlaceholder").style.display = "none";
    video.src = vUrl;
    const doneV = () => {
      video.onended = null; video.onerror = null;
      URL.revokeObjectURL(vUrl);
      finishClip();
    };
    video.onended = doneV;
    video.onerror = () => {
      log("Video playback failed for clip #" + next.seq + " — playing its audio instead.", "err");
      video.onended = null; video.onerror = null;
      URL.revokeObjectURL(vUrl);
      if (currentVideo === video) currentVideo = null;
      video.style.display = "none";
      playAudio();
    };
    try { await video.play(); } catch { video.style.display = "none"; if (currentVideo === video) currentVideo = null; playAudio(); }
    return;
  }
  playAudio();
}

// ---- wire up ------------------------------------------------------------------
$("btnConnect").onclick = connect;
$("btnDisconnect").onclick = () => disconnect(false);
$("btnStart").onclick = start;
$("btnStop").onclick = () => stop(true);
$("btnFace").onclick = captureFace;
$("srcLang").onchange = sendConfig;
$("tgtLang").onchange = sendConfig;
$("lipSync").onchange = sendConfig;
window.addEventListener("beforeunload", () => { try { stop(false); } catch {} disconnect(true); });
log("VoiceBridge AI loaded. Paste your Colab backend URL and press Connect.");
