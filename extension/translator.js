// VoiceBridge AI — translator app logic (Manifest V3, no build step).
const $ = (id) => document.getElementById(id);

let ws = null;
let seq = 0;
let streaming = false;
let micStream = null;
let audioCtx = null;
let workletNode = null;
let playQueue = [];       // {seq, b64} waiting to play
let playing = false;
let expectedSeq = 0;      // next sequence number to play (keeps audio in order)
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

// ---- tiny helpers ---------------------------------------------------------
function log(msg, cls = "") {
  const el = $("log");
  const d = document.createElement("div");
  if (cls) d.className = cls;
  d.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  el.prepend(d);
  while (el.children.length > 200) el.lastChild.remove();
}
// v0.3.1: never fail silently — uncaught page errors show up in the event log.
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
function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
function setAvatarTalking(on) {
  $("avatarWrap").classList.toggle("talking", on);
}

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
    setStatus("connected"); reconnectDelay = 1000;
    log("WebSocket connected — waiting for auth.");
    // NOTE: do NOT sendConfig() here. The v2 server expects {type:"auth"} as the
    // FIRST message and closes the connection on anything else (4401).
  };
  ws.onmessage = (e) => { try { handleMsg(JSON.parse(e.data)); } catch (err) { log("Bad message from backend.", "err"); } };
  ws.onclose = () => {
    setStatus("disconnected");
    if (streaming) stop(false);
    log("Connection closed.", "err");
    scheduleReconnect();
  };
  ws.onerror = () => { setStatus("error"); log("Connection error — is the Colab tunnel still up?", "err"); };
}
function disconnect(silent) {
  authed = false;
  clearTimeout(reconnectTimer);
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} ws = null; }
  if (!silent) { setStatus("disconnected"); log("Disconnected."); }
}
function scheduleReconnect() 
{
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
    lipsync: $("lipSync").checked,     // v0.4.0: ask the bridge for MuseTalk video per chunk
  }));
}

// ---- microphone streaming (16 kHz mono PCM via AudioWorklet) --------------


async function start() {
  if (!ws || ws.readyState !== 1) { log("Connect to the backend first.", "err"); return; }
  if (!authed) { log("Still authenticating with the backend — wait a second and try again.", "err"); return; }
  if (streaming) return;
  log("Requesting microphone access… (if a permission prompt appears in the address bar, allow it)");
  sendConfig();
  try {
    micStream = await Promise.race([
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("mic prompt timed out"), { name: "TimeoutError" })), 20000)),
    ]);
  } catch (e) {
    if (e && e.name === "TimeoutError") log("Mic request timed out — the browser's permission prompt may be waiting unanswered in the address bar. Allow the mic, then press Start again.", "err");
    else log("Microphone blocked — allow mic access for this page.", "err");
    return;
  }
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  // v0.3.3: the worklet is a packaged file, loaded by URL. (A blob: URL was blocked
  // by the extension's Content Security Policy: script-src 'self' — that was the
  // "Failed to load worklet module script" console error, and the real reason
  // captions stayed empty.)
  try {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));
  } catch (e) { log("Audio capture failed to start (" + (e && e.message || e) + "). Reload the extension page and try again.", "err"); return; }
  // v0.3.2: the context can start "suspended" (autoplay policy, especially after the
  // getUserMedia await). A suspended context never runs the worklet -> zero chunks are
  // ever sent -> captions stay empty with no error at all. Always resume it.
  try { if (audioCtx.state === "suspended") await audioCtx.resume(); } catch (_) {}
  const src = audioCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(audioCtx, "vb-pcm");
  workletNode.port.postMessage({ sampleRate: audioCtx.sampleRate });
  workletNode.port.onmessage = (e) => sendChunk(e.data);
  src.connect(workletNode);
  streaming = true; seq = 0; expectedSeq = 0; playQueue = []; skippedSeqs.clear(); queueWaitSince = 0;
  $("btnStart").disabled = true; $("btnStop").disabled = false;
  log("🎙️ Streaming started — speak now. (mic audio: " + audioCtx.state + " @ " + audioCtx.sampleRate + " Hz)");
}
function sendChunk(f32) {
  if (!streaming || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: "chunk", seq: seq++, audio_b64: f32ToB64(f32), sample_rate: 16000 }));
}
function stop(sendStop = true) {
  if (!streaming) return;
  streaming = false;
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
  $("btnStart").disabled = false; $("btnStop").disabled = true;
  log("⏹ Streaming stopped.");
}

// ---- incoming results ------------------------------------------------------
function handleMsg(m) {
  if (m.type === "ready") { authed = true; log("Backend ready."); sendConfig(); return; }
  if (m.type === "config_ack") {
    log(`Backend config: source=${m.source_lang || "auto"} target=${m.target_lang}`);
    if (m.lipsync && !m.lipsync_available) log("Lip-sync is ON here, but the notebook has not loaded MuseTalk yet — run Step 14 there. Chunks will stay audio-only until then.", "err");
    else if (m.lipsync) log("Lip-sync on — chunks will arrive as MuseTalk video (a few seconds slower each).");
    return;
  }
  if (m.type === "result") {
    addCaption("srcCap", m.transcript, m.seq);
    addCaption("tgtCap", m.translated, m.seq);
    const L = m.latency || {};
    $("latency").textContent = `Last clip — ASR ${L.asr ?? "?"}s · MT ${L.translation ?? "?"}s · TTS ${L.tts ?? "?"}s` + (L.lipsync != null ? ` · Lip-sync ${L.lipsync}s` : "");
    if (m.lipsync_error) log("Lip-sync skipped for clip #" + m.seq + ": " + m.lipsync_error, "err");
    enqueueMedia(m.seq, m.audio_b64, m.video_b64);
    return;
  }
  if (m.type === "auth_required") { if (backendToken) ws.send(JSON.stringify({ type: "auth", token: backendToken })); else log("Backend wants an access token — paste it and reconnect.", "err"); return; }
  if (m.type === "auth_failed") { authFailed = true; setStatus("error"); log("Access token rejected — re-run the bridge cell and paste the NEW token.", "err"); return; }
  if (m.type === "pong") return;
  if (m.type === "error") { log("Backend: " + m.message, "err"); if (typeof m.seq === "number") { if (m.seq === expectedSeq) { expectedSeq++; pumpAudio(); } else skippedSeqs.add(m.seq); } return; }
}
// Ordered playback: only play the next expected sequence number.
// v0.4.0: a queue item may carry a MuseTalk video (videoB64). The video has
// the translated audio muxed in, so when it exists we play the VIDEO (face +
// voice together) and skip the separate audio for that clip.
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
    // Stall guard (v0.2.1 waited forever on one lost clip): after 4 s, jump to the lowest queued clip.
    if (playQueue.length && Date.now() - queueWaitSince > 4000) { expectedSeq = Math.min(...playQueue.map((q) => q.seq)); queueWaitSince = Date.now(); next = playQueue.find((q) => q.seq === expectedSeq); }
    else return;
  }
  queueWaitSince = 0;
  playing = true;
  playQueue = playQueue.filter((q) => q !== next);
  setAvatarTalking(true);
  const finishClip = () => {
    currentAudio = null;
    if (currentVideo) { try { currentVideo.pause(); } catch {} currentVideo = null; }
    setAvatarTalking(false);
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
$("srcLang").onchange = sendConfig;
$("tgtLang").onchange = sendConfig;
$("lipSync").onchange = sendConfig;
window.addEventListener("beforeunload", () => { try { stop(false); } catch {} disconnect(true); });
log("VoiceBridge AI loaded. Paste your Colab backend URL and press Connect.");
