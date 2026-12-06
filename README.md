# VoiceBridge - Colab Notebook (v2)

Realtime voice translator that runs in Google Colab: talk into the mic, hear it back translated.
English ⇄ 中文 ⇄ العربية - plus MuseTalk live lip-sync (Step 14) and Wav2Lip offline baseline (Step 13).

**Open the notebook in Colab:**
https://colab.research.google.com/github/aminturabi/voicebridge/blob/main/voicebridge_full_ready_v2.ipynb

## Files
- `voicebridge_full_ready_v2.ipynb` - the notebook (35 cells). Run top-to-bottom in a fresh runtime; use a T4 GPU runtime for conversation-speed latency.
- `voicebridge-v2-report.md` - audit findings, v1 -> v2 change log, test evidence, limitations.

## Stack
- **ASR:** OpenAI Whisper-small (transformers, pure torch)
- **Translation:** Meta M2M100-418M - one model, all 6 directions, no English pivot
- **Voices:** Microsoft edge-tts (hosted service - Aria en-US, Xiaoxiao zh-CN, Zariyah ar-SA)
- **Lip-sync:** MuseTalk 1.5 live mode (Step 14, isolated Python 3.10 env - camera clip becomes an avatar, each translated chunk is rendered on your face); Wav2Lip + GAN as the offline baseline (Step 13). Also wired into the Chrome extension v0.4.0 (bridge v2.1): tick "Lip-sync video" and every translated chunk arrives as your synced face video
- **Bridge:** token-authenticated WebSocket server + Cloudflare tunnel for the Chrome extension (extension v0.3.3 required)

## Honest limits
- Chunk-based near-realtime, not zero-delay. CPU runtimes are slow - use T4.
- The bridge URL + token are per-session and die with the Colab runtime.
- Wav2Lip's license is research / non-commercial only - FYP demo and evaluation use.
- Meeting/Zoom remote-participant audio is NOT integrated; the extension captures your own mic only.

Part of the VoiceBridge FYP (UET Mardan). The package repo lives at https://github.com/aminturabi/VoiceBridge-AI
