# VoiceBridge AI — Chrome extension

Realtime speech translation UI for English, Mandarin Chinese, and Arabic.
It talks to the Colab backend over a secure WebSocket through a Cloudflare
tunnel (no signup, no API keys).

## Install (Chrome / Edge — "Load unpacked")

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select this folder (`voicebridge-extension/`)
4. Click the **VoiceBridge AI** toolbar icon — the translator opens in a new tab
   (a full tab is used instead of a popup so the microphone stream survives)

## Use

1. In Colab, open `voicebridge_full_ready.ipynb` and run the cells in order
   (skip "Step 8 — Your own audio file" unless you have a file to translate).
   When the **Step 8 — Extension bridge** cell finishes, it prints a
   `BACKEND URL` like `https://something.trycloudflare.com` **and an ACCESS TOKEN**.
2. Paste that URL into **Backend URL** and the token into **Access token** in the app and press **Connect**.
   Both change every time the bridge cell runs — an old token is rejected with `auth_failed`.
3. Choose source language (or Auto-detect) and target language.
4. Press **▶ Start**, grant microphone access, and speak.
5. Translated captions appear with per-clip latency; translated speech plays
   back automatically, in order.

## Notes

- **Keep the Colab tab open and running.** The tunnel URL only lives as long
  as the Colab runtime does. If Colab disconnects or recycles, re-run the
  bridge cell to get a fresh URL and paste it into the app again (the app
  auto-reconnects; toggle with the auto-reconnect checkbox).
- Microphone capture requires a secure context — the `https://` tunnel URL
  and `chrome-extension://` pages both qualify.
- Expected speed: ~2s audio chunks, each translated and spoken back a few
  seconds later (near-realtime, not zero-delay).
- The bridge cell also runs a **loopback self-test** (Step 9) that sends
  real audio through the public tunnel and verifies the transcript,
  translation, audio, and latency come back correctly.
- There is no lip-sync in this build — `/api/lipsync` intentionally
  answers 501.

## How it works (30 seconds)

Chrome captures mic audio → 16 kHz mono PCM chunks go over the WebSocket →
Colab transcribes (Whisper), translates (M2M100, all 6 directions), and
synthesizes speech (edge-tts) → translated audio streams back and plays.

## Security (v0.3.0)

The v2 bridge requires the per-run access token: the server closes any
connection that does not authenticate within 10 s. The token is printed
once by the bridge cell and dies with the session. The v0.2.1 extension
sends no token and is rejected by a v2 bridge — use this version.

## Playback (v0.3.0)

Silent / text-only clips no longer stall playback, a failed clip's sequence
is skipped instead of blocking the queue, and Stop clears the queue and
stops the currently playing clip.

## v0.3.1

Pressing Start now logs immediately ("Requesting microphone access…"), the mic
permission prompt times out after 20 s with a clear message instead of hanging
silently, and uncaught page errors are shown in the event log.

## v0.3.2

The AudioContext is now resumed if Chrome starts it suspended (a suspended context
silently captures zero audio, so captions stayed empty with no error). The
"Streaming started" log line now reports the audio state and sample rate.

## v0.3.3

The mic-capture AudioWorklet now ships as `pcm-worklet.js` and loads via
`chrome.runtime.getURL()`. Loading it from a `blob:` URL was blocked by the
extension Content Security Policy (`script-src 'self'`), so the worklet never
loaded, zero audio chunks were ever sent, and captions stayed empty. If the
worklet ever fails to load again, the event log now says so instead of failing
silently.

## v0.4.0 — MuseTalk lip-sync video

- New **Lip-sync video (MuseTalk)** toggle in the Live translation card. It is
  sent with the config (`lipsync: true`); the bridge (notebook v2.1+) then
  attaches a MuseTalk mp4 (`video_b64`, translated audio muxed in) to each
  result, and the panel plays the face video in the same ordered queue —
  video replaces the separate audio for that clip so lips and voice stay
  together.
- Requires in the notebook: Step 14 run (MuseTalk env + persistent worker)
  and your avatar prepared. If lip-sync is unavailable or a render fails,
  the bridge marks the chunk with `lipsync_error` and the extension logs it
  and plays the audio as before — the voice path never depends on video.
- If a video fails to play in the browser, the extension falls back to that
  clip's audio automatically.

## v0.5.0 — video-call UI + face capture in the app

- **New light ("white") call-style UI** (Amin's pick over the dark theme): a
  big call stage with the lip-synced face, subtitle overlay on the video,
  your own camera as a picture-in-picture self-view, and round call controls
  (Set up my face / Start call / End).
- **Face capture lives in the extension now** — no notebook camera needed.
  "📷 Set up my face" records a 10 s camera clip and uploads it over the
  same WebSocket (`{type:"avatar"}`); bridge v2.2 saves it as
  `/content/face.mp4` and runs Step 14's `prepare_avatar()`. The reply
  (`avatar_result`) drives the on-stage status line. Requires Step 14 to be
  run in the notebook first; without it the bridge says so and the voice
  path is unaffected.
