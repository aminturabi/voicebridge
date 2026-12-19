# VoiceBridge v2 — Audit, Changes, and Test Evidence

Updated notebook: `voicebridge_full_ready_v2.ipynb` (31 cells, no stale outputs).
Updated extension: `voicebridge-extension-v0.3.3.zip` (required — v0.2.1 cannot authenticate to the v2 bridge).
Full change log, Colab instructions, model audit, and limitations also live in the notebook's Appendix cell.

## What the audit of the uploaded v1 actually found (evidence, not guesses)

- **Callback crash** (`Cannot read properties of undefined (reading 'ok')`): v1 JS did
  `const d = res.data['application/json']` with no null check. Any non-standard Colab reply
  envelope (error, `text/plain`, empty) makes `d` undefined and `d.ok` throws.
- **`max_length` vs `max_new_tokens`**: v1's own self-test output shows the Transformers warning
  on every call, and `translate()` used `max_length=256` (prompt + output). Also
  `websockets==17.2` produced pip dependency errors against Colab's `google-genai` /
  `langgraph-sdk` / `google-adk` (visible in v1's bridge-cell output).
- **Fixed-filename races**: `chunk.webm`, `tts_{lang}.mp3`, `live_{target}.wav` shared by all chunks.
- **Bridge duplicated the whole pipeline** and reloaded M2M100 a second time.
- **No auth**: the public tunnel URL alone gave anyone free inference on the Colab GPU.
- **Loopback test failed in the uploaded file itself**: `gaierror: Name or service not known`
  — it tested only through the (dead) tunnel hostname, never the local server.
- **Playback**: the Colab panel played every clip immediately with `new Audio(...)` (overlap,
  out-of-order); the extension waited forever on one lost clip.
- **Self-test honesty**: v1's own recorded output was 6/6 PASS but English WER **42.9%** on
  synthetic edge-tts audio — reported, not hidden, in v2.

## What v2 changes (headline)

Callback parsing handles every Colab envelope · `max_new_tokens` only (both models'
`generation_config.max_length` cleared) · `websockets==15.0.1` (fits Colab's pinned deps) ·
energy VAD with hangover + silence-skip · `_INFER_LOCK` serializes inference, `mt_tok.src_lang`
set/restore per call · uuid-unique temp files + cleanup · edge-tts timeout/retry/MP3 validation,
degrades to text-only · same-language echo guard · structured `_Metrics` (p50/p95, GPU/RSS) ·
per-run token auth (`auth_required` → `auth` → `ready`), validation, rate limit, 3-connection cap,
180 s idle timeout, backpressure, per-chunk error isolation · bridge reuses Step-4/5 code ·
local-first loopback + unauthenticated-rejection check · 42 model-free tests · benchmark cell ·
`stop_all()` shutdown · extension v0.3.0 (token field, auth ordering, stall-proof playback).

Model stack **unchanged on purpose**: Whisper-small + M2M100-418M + edge-tts.
Alternatives were rejected on Colab-fit evidence (see Appendix): faster-whisper/ctranslate2 fails
on Colab's current image, Kokoro has no cp313 wheels, SeamlessM4T/NLLB exceed the free-tier budget.
edge-tts is a **hosted service, not open-source weights** — it needs internet and can time out.

## Test evidence (all run against the final files — nothing faked)

| Check | Result |
|---|---|
| Notebook nbformat validation + all 16 code cells compile (shell lines stripped) | PASS, 0 stale outputs |
| Notebook Step-10 tests, executed with stubbed torch (no models): VAD, metrics percentiles, WS validation, auth, same-lang guard, filenames, WAV/MP3 validation, playback ordering, silence/malformed chunks, lock serialization, temp cleanup | **42/42 PASS** |
| WS integration: real local WebSocket (websockets 15.0.1), notebook's own `_ws_handler`, stubbed inference: auth_required first, wrong-token rejection, unauth chunk rejection, ready/config/ping, bad-JSON + bad-lang errors, chunk result + seq echo, rate limiting, 4th-connection refusal | **12/12 PASS** |
| Extension v0.3.0 JS: functional harness (stubbed DOM/WS/Audio): auth ordering (nothing before auth, config after ready), out-of-order playback, duplicate guard, empty-clip advance, errored-seq skip, auth_failed handling | **11/11 PASS** |
| Mic-panel JS syntax (`node --check`), extension JS syntax | PASS |
| Colab mic-panel JS: same `vbParseResult` fix as the callback bug | verified by inspection + syntax check |

## NOT verified here — needs Amin in Colab (manual tests)

- [ ] Fresh-runtime **Run all**: Step-6 self-test 6/6 PASS on a real T4/CPU.
- [ ] Live mic: Start → speak → ordered playback → Stop releases the mic (browser mic icon clears).
- [ ] Extension v0.3.0 end-to-end: URL + token → Connect → Start → two-way en↔zh conversation, no echo loop.
- [ ] Step-11 benchmark: record *your* ASR/MT/TTS/RTF numbers (no numbers are claimed for v2 anywhere).
- [ ] Long session: 15+ min continuous use, no memory growth (Step-12 diagnostics).
- [ ] Meeting audio: **not supported** — remote-participant capture needs tab capture and is untested/ unclaimed.

## Known limitations (short version — full list in the Appendix)

No true streaming TTS (per-chunk audio, not per-word) · 1–2 s latency is a goal, not a guarantee
(edge-tts network time usually dominates; CPU Whisper is slower than T4) · Colab recycles kill the
tunnel URL + token (re-run the bridge cell) · token is demo-grade shared-secret auth, not production
security · meeting/Zoom/Meet remote-audio integration is **not** implemented or claimed.

## v0.3.1 (2026-10-14, after Amin's "Start does nothing" report)

Diagnosis: v0.3.0 logged nothing between the Start click and the mic permission resolving, so a pending/unanswered browser permission prompt looked exactly like a dead button. Fix: Start now logs "Requesting microphone access…" immediately, the permission prompt times out after 20 s with a clear message, and uncaught page errors are surfaced in the event log. Extension JS harness: 13/13 PASS (incl. new Start-feedback tests).

## v0.3.2 (2026-10-14, Amin's "nothing in the caption" report)

Root cause fixed: Chrome can start the AudioContext suspended (autoplay policy, especially after the getUserMedia await) — a suspended context never runs the capture worklet, so zero audio chunks are ever sent and captions stay empty with no error at all. The context is now resumed, and the "Streaming started" log reports the audio state + sample rate. Extension JS harness: 15/15 PASS.

## v0.3.3 (2026-10-14, Amin's console errors)

Real root cause, from the console: the mic-capture AudioWorklet was built from a `blob:` URL, which the extension Content Security Policy (`script-src 'self'`) blocks — "Failed to load worklet module script". The worklet never loaded, zero audio chunks were ever sent, captions stayed empty. (The earlier "suspended AudioContext" theory was wrong; the console evidence overruled it.) Fix: the worklet ships as `pcm-worklet.js` and loads via `chrome.runtime.getURL()` (satisfies `script-src 'self'`); a worklet load failure now logs visibly instead of failing silently. Extension JS harness: 15/15 PASS.

## Step 13 - Wav2Lip lip-sync add-on (2026-11-30)

Amin's decision (2026-11-30, after a 6-model comparison): use **Wav2Lip first** as the lip-sync baseline for the FYP; **MuseTalk** (MIT, real-time, sharper) is the planned upgrade, to be compared on the same clip + audio. LatentSync = demo-video only; SadTalker = wrong task (photo animation); VideoReTalking = comparison only; NeRF models = per-person training, skipped.

Notebook change: v2 grew 31 -> **35 cells**. New Step 13 (cells 30-33, before the Appendix): intro markdown, `lipsync.py` (setup + `lip_sync(face, audio)`), demo markdown, `lipsync_demo.py` (EN text -> ZH voice via the existing pipeline -> lip-synced video; prints SKIPPED with instructions if no `/content/face.mp4` exists - never fakes a result).

Key engineering calls, verified against the actual repo (cloned and read locally, not from memory):
- Wav2Lip's `requirements.txt` pins torch==1.1.0 / numpy==1.17.1 / librosa==0.7.0 / numba==0.48 (2020) - **not installed**; it would break the notebook's working Colab environment. The inference code only needs torch, cv2, librosa, scipy, tqdm - all already on Colab. Only addition: `gdown`, installed only if missing.
- Checkpoint: official Wav2Lip + GAN file (Google Drive id from the project README), size-verified >100 MB after download; s3fd face-detector weights from the official Adrian Bulat URL, size-verified >50 MB.
- Batch sizes set for a free T4 (wav2lip 16 vs repo default 128; face-det 8). Inference runs as a subprocess in the repo dir with `TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD=1` (the 2020 checkpoint predates torch's weights-only default; official source only).
- Face files are copied to a dot-free clean name because `inference.py` parses extensions with `split('.')`.

Status: cells compile, notebook validates (nbformat 4.5, no stale outputs). **Not yet run on Colab** - first live run is Amin's: Run all, then Step 13 demo with a face video. License reminder: Wav2Lip is research/non-commercial only - FYP demo and evaluation use is fine; it must not ship in a paid product.

## Step 14 - MuseTalk LIVE lip-sync (2026-11-30)

Amin's redirect (2026-11-30): he wants lip-sync **real-time in video** - camera on, face syncing while he talks - not Wav2Lip's record-then-process flow. Decision: **MuseTalk 1.5 becomes the main lip-sync model** (Step 14); Wav2Lip (Step 13) stays as the offline FYP comparison baseline.

Notebook: 35 -> **40 cells**. Step 14 = intro md, `livetalk_setup.py`, `livetalk.py`, demo md, `livetalk_demo.py`.

Verified from the actual MuseTalk repo (cloned and read locally):
- Its requirements pin numpy==1.23.5 / tensorflow==2.12.0 / transformers==4.39.2 - uninstallable on Colab Python 3.13 and destructive to the main env. Solution: **isolated miniconda Python 3.10 env**, MuseTalk runs as a subprocess; the notebook env is untouched. TensorFlow skipped - grep confirms no inference code imports it. mmpose/mmcv/mmdet installed via openmim (needed for DWPose landmarks in preprocessing.py).
- Realtime flow is avatar-based (`scripts/realtime_inference.py` + a generated `vb_live.yaml`): `record_face_clip()` captures 10 s from the notebook webcam (getUserMedia + MediaRecorder, same mechanism the Step-7 mic panel already proved in his Colab) -> `prepare_avatar()` once -> `live_lipsync(mp3)` per translated chunk. Batch size forced to 8 (default 20 risks OOM on a T4 next to Whisper + M2M100). v1.5 weights only (~4 GB via huggingface_hub snapshot_download + gdown/curl for face-parse), not the full download_weights.sh set.
- Honest scope, written into the notebook itself: the avatar is his recorded clip re-animated per chunk, a few seconds behind the live speech, in sync with the translated voice. Zero-delay frame streaming is not claimed.

Status: cells compile, notebook validates. **Not yet run on Colab** - setup is a one-time ~10-20 min install per runtime; first live run is Amin's, on a T4.

## Extension lip-sync wiring - bridge v2.1 + extension v0.4.0 (2026-12-06)

Amin asked whether the models work in the extension so he can test voice + translation + lip-sync together. They did not - Steps 13/14 were notebook-only. Built and tested the full wiring:

- **Persistent MuseTalk worker** (new `vb_musetalk_worker.py`, written into the MuseTalk dir by Step 14): loads the v1.5 models ONCE and renders per request over stdin/stdout JSON lines. This fixes a real flaw in the first Step 14 design: calling `realtime_inference.py` per chunk would reload ~4 GB of models every chunk (20-60 s each). `live_lipsync()` now goes through the worker; `prepare_avatar()` still uses the one-shot CLI. Also fixed: avatar outputs actually land in `MuseTalk/results/v15/avatars/<id>/` (the repo hardcodes `./results`, ignoring `--result_dir`) - the file search now looks there.
- **Bridge v2.1** (Step 8): config accepts `lipsync: true` (read from the raw message, validator unchanged); per chunk, after the normal pipeline result, `_attach_lipsync()` re-synthesizes the translation and renders it via Step 14's `live_lipsync()` - looked up lazily in notebook globals because Step 14 runs after Step 8 - and attaches `video_b64` (mp4, audio muxed in, 8 MB cap) + `latency.lipsync`. Every failure mode degrades to audio-only with a `lipsync_error` note; the voice path can never be blocked by video. `/health` reports version 2.1 + `lipsync_loaded`; `/api/lipsync` now reports status (200 when loaded) instead of the old blanket 501.
- **Extension v0.4.0**: "Lip-sync video (MuseTalk)" toggle sent with config; results enter the same ordered playback queue as media items - a clip with video plays in the panel's `<video>` element (its own muxed audio, so lips and voice stay together) instead of the separate audio; video playback failure falls back to that clip's audio; `lipsync_error` is logged per clip. The stale v0.2.1 sources that were sitting in `~/workspace/voicebridge-extension/` were replaced with the true v0.3.3 base before editing - that folder is now the canonical extension source.

Tests (all with stubbed ML - the real MuseTalk render still needs Amin's Colab T4 run):
- `test_bridge_lipsync.py`: real websockets 15.0.1 server + client, 8/8 PASS - auth/config/chunk with video attached, lipsync off = no video, render exception = audio intact + error note, Step 14 missing = available=false + graceful audio-only, health + status routes.
- `test_extension_lipsync.py` (Playwright, real Chromium): PASS - toggle sends lipsync:true, a real mp4 result plays in the video element and advances the ordered queue, audio-only and lipsync_error clips still play as audio, zero page errors. The pre-existing v0.3.x DOM regression test also passes against the v0.4.0 page.

Status: code complete and protocol-tested. End-to-end with a REAL MuseTalk render inside the extension is still pending Amin's first Colab run (Step 14 setup + avatar prep, then extension v0.4.0 with the toggle on).

## Extension v0.5.0 - video-call UI + face capture in the app (2026-12-07)

Amin's feedback on v0.4.0 (with a screenshot): (1) he wants the WHITE/light UI back - the other build's light design "was looking great", not v0.4.0's dark theme; (2) no way to capture his face or see lip-sync in the extension; (3) make the UI "like the real call". Built v0.5.0 to all three:

- **Light call-style UI**: white cards on a light background; a 16:9 call stage (lip-sync video fills it, subtitle overlay for source + translated lines, LIVE chip, latency chip), picture-in-picture self-view of his own camera during the call, round call controls (Set up my face / Start call / End), caption history + event log below.
- **Face capture in the extension**: "Set up my face" records a 10 s camera clip (MediaRecorder webm) and uploads it over the same WebSocket as a new `{type:"avatar"}` message. Bridge v2.2 (Step 8) saves it as `/content/face.mp4` and runs Step 14's `prepare_avatar()` in a thread (no chunk semaphore, translation keeps flowing); the `avatar_result` reply drives the on-stage status. Validator gained the avatar type (~30 MB cap); the WS wire limit was raised to fit uploads while chunk caps stay validator-enforced. If Step 14 is not loaded, the reply says so and the face is still saved; voice path untouched.
- Tests: `test_bridge_avatar.py` ALL PASS (real validator: accepts avatar, rejects bad format/empty; WS flow with stubbed prep: exact bytes land in /content/face.mp4, prep called, chunk after avatar fine; Step-14-missing path replies with guidance). `test_extension_callui.py` PASS in Chromium with the fake camera: light theme verified, capture produced a real 40 KB avatar message, avatar_result updates the status, a lip-sync video plays on the stage with subtitles and advances the queue. `test_bridge_lipsync.py` regression still ALL PASS.

Live state at build time: Amin's Colab (T4) from the Dec 6 test is still running Steps 1-9 with bridge v2.1 - v0.5.0's capture needs the NEW notebook's bridge (v2.2) + Step 14, so his next Colab run should use the updated notebook from GitHub and run Step 14's setup + code cells.

## Bridge v2.3 - live failure fixes (2026-12-08)

Amin's first real face-capture attempt (his own Colab run, extension v0.5.0) failed: the log showed only "Avatar setup failed: avatar error: TypeError" and "Lip-sync skipped for clip #3: UnboundLocalError", plus a 19x "rate_limited" flood - v2.2 reported only exception class names, so the causes were undiagnosable from the log. Fixes in bridge v2.3 + livetalk:

- **Errors carry their message now**: `_handle_avatar` / `_attach_lipsync` print the full traceback in the notebook and return `Type: message` to the client.
- **Worker boot**: MuseTalk prints plain-text lines ("Load Checkpoint...") to stdout before its ready JSON; the worker client now skips non-JSON lines while waiting for `{"ready": true}` (verified by a fake-worker test), tolerates stray lines between responses, and the worker's stderr goes to `musetalk_worker.log` (was /dev/null - its crash tracebacks were invisible) whose tail is printed on failure.
- **Rate limiter**: strict min-interval replaced with a token bucket (burst 6, refill 1 per interval) - a processing stall no longer makes the queued backlog drain into rate-limit rejections.

Tests: test_worker_client.py (fake MuseTalk worker), test_bridge_v23.py (error messages + burst drain), test_bridge_avatar.py and test_bridge_lipsync.py regressions - all PASS (stubbed ML; a real MuseTalk render is still untested and needs a T4 session).

## Notebook cleanup (2026-12-08)

At Amin's request ("remove unnecessary comments and markdown"): the notebook's markdown is now one line per step (18 small cells), the appendix is a 5-bullet limits list (full documentation lives in this report), and comment-only lines are stripped from code cells at build time by `build_v2.py` (inline comments kept). The builder AST-compares every cell before/after stripping and refuses to write if semantics change - so the cleaned notebook is provably the same code. 39 cells (the old "Notes & limits" markdown cell was removed).

## Bridge v2.4 - MPLBACKEND fix (2026-12-08)

The first proper end-to-end lip-sync test (T4, 2026-12-08 01:24-02:11 PKT) found why avatar prep had been failing: Colab exports `MPLBACKEND=module://matplotlib_inline.backend_inline`, the MuseTalk conda-env subprocesses inherited it, and that env's matplotlib rejects the value at import time (mmpose -> xtcocotools -> matplotlib.pyplot), so both `prepare_avatar()` and the worker died before any model loaded. Fix: livetalk.py now launches every MuseTalk subprocess with a scrubbed env (`MPLBACKEND=Agg`). Everything else in that test passed: T4 on first attempt, Steps 1-5/7/8 clean, Step 14 setup 486 s, Chinese TTS fine.

## Bridge v2.5 - worker protocol fix (2026-12-08)

Retest with v2.4 (T4, 02:17-03:04 PKT): the MPLBACKEND fix worked - avatar preparation SUCCEEDED for the first time (320.2 s, real synced sample clip_0.mp4 produced) and the persistent worker booted. The live render then failed deterministically: MuseTalk's inference path prints non-JSON lines to the worker's stdout (its protocol channel), and livetalk.py's render() did a bare json.loads on each line, so the first stray line raised JSONDecodeError and killed the worker. Fix, both ends: (1) the worker now reserves a duplicated fd 1 for JSON replies only and sends every other print to stderr; (2) render() skips non-JSON lines instead of dying on them. Local worker-client test now also covers a mid-render stray line.

## Bridge v2.6 + extension v0.5.1 - busy flood + connection lockout (2026-12-10)

Amin's own session log (2026-12-10 12:52 PKT) showed the full failure chain: connect + auth + config OK, call started, then "busy: server at capacity" from the first chunks (the first lip-sync chunk held the pipeline while the MuseTalk worker booted/rendered; the extension kept sending every 2 s with no brake), face setup pressed DURING the call, and after ending the call every reconnect was closed within ~1 s with no reason shown. Root causes: (1) no client-side chunk brake; (2) stale sessions (page reloads) held all 3 connection slots until the 180 s idle timeout, and the bridge refused new connections silently; (3) the extension reset its reconnect backoff on socket-open, so a refuse-after-open loop hammered every ~2 s forever. Fixes: extension v0.5.1 holds new chunks while 2 are unacknowledged (seq stays contiguous), resets backoff only on auth success, and logs the close code/reason; bridge v2.6 sends a human-readable "too many connections" error before closing and pings peers (20 s) so dead slots free fast. Local tests: bridge suite + worker client ALL PASS (stubbed ML); translator.js syntax-checked. Still unproven live: a completed worker render on T4.

## Bridge v2.7 + extension v0.5.2 - audit fixes (2026-12-16)

Full static audit of the stack (notebook cells, bridge, worker, extension) found 13 issues; all fixed, all local tests pass (stubbed ML). Not yet pushed to GitHub.

CRITICAL — livetalk.py render(): the `while True` loop swallowed `queue.Empty` (it is an Exception), so timeout=300 never fired and a dead worker hung the call forever, holding the bridge's _INFLIGHT semaphore so every later chunk got "busy". Now queue.Empty is its own case, the deadline is a wall clock, the worker's liveness is checked every iteration, and on timeout or death the worker is killed, proc cleared, and the chunk degrades to audio-only. New test: a fake worker that prints ready then exits — render(timeout=2) returns None in 2.0 s and the client restarts afterwards.

HIGH — re-capturing a face in the same runtime always failed: realtime_inference.py prompts interactively ("<id> exists, re-create it? (y/n)") and the subprocess inherited the kernel stdin (EOFError or hang). prepare_avatar() now deletes the existing avatar dir first, and _mt_infer_once() runs prep with stdin=DEVNULL. New test test_bridge_reprep.py: two prepare_avatar() calls in one runtime both succeed, every prep subprocess got stdin=DEVNULL, and a run that produces no new file returns None instead of a stale mp4 (candidate snapshot, not just mtime). Also fixed in the same file: _mt_yaml wrote bbox_shift: 5 but v15 forces 0 — now writes 0.

- pcm-worklet.js: resampling was nearest-sample decimation (step = round(inRate/16000)) — wrong for 44.1 kHz (~8% fast) and 22.05 kHz (no decimation, 38% fast). Now exact-ratio linear interpolation with a one-pole ~7 kHz low-pass before decimation; the rate comes from the AudioWorkletGlobalScope sampleRate from the first buffer (translator.js already posts it before connecting the node).
- bridge _attach_lipsync(): re-synthesized the translation a second time although _process_live_chunk had already synthesized the identical text. _process_live_chunk now returns the mp3 path (mp3_path, server-side only); _attach_lipsync reuses it (falling back to one synthesize only when the chunk has no mp3), pops it so it never goes over the wire, and the bridge handler deletes the file on the audio-only path too.
- livetalk_setup.py: silent downloads fixed — curl -fSL everywhere (a 404 used to save an error page and fail later/confusingly), return codes checked for the requirements fetch, and downloaded file sizes verified (10 MB floor for face-parse weights; test -s for miniconda/resnet18).
- translator.js reconnect now resumes the call: callActive survives a socket drop (stop(false) leaves it set; manual End clears it) and the "ready" handler restarts the call (seq/inFlight/expectedSeq/playQueue reset by start()). Never auto-starts a call that was never started.
- translator.js captureFace(): 5-minute timeout resets capturing and re-enables the button, reset on disconnect/avatar_result; MediaRecorder construction wrapped in try/catch.
- translator.js start(): mic-start failure no longer leaks micStream/audioCtx (addModule failure path cleaned up; a late-resolving getUserMedia after the 20 s timeout is stopped too).
- translator.js code 1006: onerror no longer logs (onclose already reports the same event — the double log is gone); after 3 consecutive 1006 closes it logs "Tunnel looks dead — re-run the bridge cell in Colab and paste the NEW URL + token". Retries continue at the 15 s max backoff. No fetch() health probe (the bridge has no CORS headers for the extension origin).
- livetalk_demo.py: the unproven "render (~2-4 s)" claim removed — render time is unmeasured on T4; first render is slow while the worker boots.
- pipeline.py translate(src=None): _resolve_pair returns src=None for "auto"/None, then mt_tok.src_lang = None raised. Now raises a clear ValueError telling the caller to pass a detected code.
- bridge.py tidy: unused last_activity removed; websockets is only installed when the exact 15.0.1 is not already present. /health version 2.7.

Tests (PYTHONPATH=~/workspace/.wstest, stubbed ML): test_bridge_v23.py, test_bridge_avatar.py, test_bridge_lipsync.py, test_worker_client.py (incl. new dying-worker case), test_bridge_reprep.py (new) — ALL PASS. translator.js/background.js/pcm-worklet.js pass node --check. Notebook rebuilt: 39 cells. Extension zip: voicebridge-extension-v0.5.2.zip.

## Bridge v2.8 - avatar prep frees GPU first (2026-12-16)

Amin pressed "Set up my face" a second time in a running T4 session and prep failed with torch.cuda.OutOfMemoryError: only 23.75 MiB free on the 14.56 GiB T4. Cause: the persistent MuseTalk worker (started by earlier renders) held ~4-6 GB of GPU while the one-shot prep CLI tried to load the same ~4-5 GB of models in a separate process. The v2.7 avatar-dir-removal fix worked (log showed "removing previous avatar 'amin'…") - this was purely a memory collision. Fix: _handle_avatar() now logs free GPU memory (torch.cuda.mem_get_info) and stops the worker via stop_musetalk() BEFORE prepare_avatar(); the worker restarts lazily on the next chunk, and the voice models stay loaded. A prep failure now tells the client the worker was stopped first and to restart the runtime if the T4 is still full. Hardening in the same change: render() and start() now treat proc == None (worker stopped mid-render/boot) as a clean stop instead of raising AttributeError on .poll(), so a mid-flight render degrades to audio-only. Local tests: full suite ALL PASS, including new test_bridge_avatar_oom.py (stop-before-prep order, GPU log line, failure note, audio-only degradation with the connection alive, mid-flight kill+proc=None and kill-only both return None within the deadline, render with worker already stopped returns None).

## Step 14 setup fix (v2.9) - sd-vae safetensors now downloaded (2026-12-16)

Root cause of the Dec 16 face-setup failures found live: the Step 14 setup cell downloaded the VAE with `allow_patterns=['config.json','diffusion_pytorch_model.bin']` - the `diffusion_pytorch_model.safetensors` file was explicitly excluded, and diffusers' VAE load fails without it ("no file named diffusion_pytorch_model.safetensors found in directory models/sd-vae"). Restoring the file (335 MB from stabilityai/sd-vae-ft-mse) plus killing the two orphaned worker processes fixed avatar prep on Amin's own face clip: PREPARE_AVATAR True in 149.2 s, and the bridge round-trip with lip-sync passed on his face (mouth visibly moving between frames). The setup cell now fetches the safetensors file in the main HF block AND has its own guard for warm runtimes that already have unet.pth (the main block is skipped once unet.pth exists). Bridge /health version 2.9. Local tests: full suite ALL PASS (stubbed ML).

## Lip-sync optimization (v2.10) - prepare inside the worker + warm start (2026-12-19)

Why: after Dec 16 the lip-sync had still never worked in a live extension call - every call fell back to audio-only because the avatar was not prepared, and the one verified render was a single notebook round-trip. Two measured wastes were behind the slowness: avatar prep took 149 s (most of it the one-shot CLI reloading ~4 GB of models in a second process, which also OOMed the T4 on Dec 16), and the first lip-synced chunk took ~59 s because the worker cold-started its models (~45 s) on first use, vs ~13 s warm.

Changes (bridge 2.10):
- Avatar prep now runs INSIDE the persistent worker (new `{"prepare": true}` request): the models are already loaded, so prep skips the CLI's model reload and cannot OOM the T4 (no second process). The worker deletes the old avatar dir itself, so the interactive re-create prompt can never read from the protocol stdin. Any worker-prep failure falls back to the proven one-shot CLI automatically.
- After a successful prep, the worker is warmed in the background (`warm_musetalk()`), so the first chunk renders in ~13 s instead of ~59 s.
- The worker client's reply-wait loop is now one shared `_await_reply()` helper (render + prepare); the v2.7 dead-worker timeout behaviour is unchanged. Worker start is lock-guarded (RLock) so the warm thread, render and prepare can never boot two workers at once.
- Deliberately NOT changed: the serial voice-then-render pipeline. The video must stay in sync with the translated audio for the demo; rendering in the background would show a face ~13 s behind the live voice. Throughput is render-bound (~13 s per 2.4 s chunk on a T4); the fix for a live call is the warm worker, not a decoupled video.

Tests: full local suite ALL PASS (stubbed ML), plus new worker-client tests - worker prepare returns the sample video, render after prepare reuses the warm worker, prepare_avatar falls back to the CLI on worker failure and never calls the CLI when the worker works. Live verification on a fresh T4 run is the next step (see Dec 19 live test).

## Live verification, v2.10 fresh T4 run (2026-12-19, 22:54-23:59 PKT)
Full test on a fresh runtime, T4, Python 3.13.18, torch 2.14.1+cu130: Step 6 all 6 directions PASS (7.3 s, English ASR WER 0.0%); Step 9 local + tunnel loopback PASS (voice total 1.203 s local, 0.973 s tunnel); Step 14 setup 503.6 s. Test A: PREPARE_AVATAR True via the NEW in-worker prep (no CLI fallback line) - but it took 669.3 s (11 min), far longer than the 149.2 s CLI prep on Dec 16; the reason is not yet known (T4 variance is the likely cause; the docstring's "~1-3 min" claim is corrected to "several minutes, 2.5-11 min measured"). Test A render: 17.9 s, 0.35 MB, 3.552 s. Test B: bridge round-trip PASSED - "Hello, this is a voice translation." -> "您好,这是一个语音翻译。", lipsync True, no error, latency ASR 0.559 / MT 0.247 / TTS 0.67 / total 1.491 / lip-sync 13.523 s (first chunk - the v2.10 warm-worker target met, vs ~59 s cold on Dec 16); bridge video 0.29 MB, 2.784 s; frames show the mouth visibly animating. /health: version 2.10, lipsync_loaded true, lipsync_ok 1, zero failures. The test used the MuseTalk sample face (sun.mp4); Amin's own face clip died with the Dec 16 runtime, so his avatar must be re-recorded via the extension before a lip-synced call with his face.
