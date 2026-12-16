// VoiceBridge AI — mic capture worklet (loaded via chrome.runtime.getURL, NOT a blob:
// URL, because the extension Content Security Policy blocks blob: scripts).
//
// Resampling done properly (v0.5.2): the old code did
//   step = Math.round(inRate / 16000);  take every step-th sample
// which is wrong for 44.1 kHz (~8% fast) and 22.05 kHz (step 1 = no
// decimation at all, 38% fast). Now: exact-ratio linear interpolation
// between neighbouring input samples, with a cheap one-pole low-pass
// (~7 kHz) before decimation so high frequencies do not alias down.
// The sample rate comes from the AudioWorkletGlobalScope `sampleRate`
// global, so it is correct from the very first buffer; the port message
// from translator.js (sent before the node is connected) confirms it.
class VbPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = [];        // 16 kHz output samples waiting to be sent
    this.inBuf = [];      // low-passed input-rate samples not yet consumed
    this.readPos = 0;     // fractional position in inBuf (input-rate samples)
    this.lp = 0;          // one-pole low-pass state
    this.inRate = sampleRate; // correct from the first buffer - not a hardcoded 48000
    this._setLp();
    this.port.onmessage = (e) => {
      const r = (e.data && e.data.sampleRate) || 0;
      if (r && r !== this.inRate) { this.inRate = r; this._setLp(); }
    };
  }
  _setLp() {
    // One-pole low-pass, cutoff ~7 kHz: cheap anti-aliasing before decimation.
    const dt = 1 / this.inRate;
    const rc = 1 / (2 * Math.PI * 7000);
    this.lpAlpha = dt / (rc + dt);
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.lp += this.lpAlpha * (ch[i] - this.lp);
      this.inBuf.push(this.lp);
    }
    const ratio = this.inRate / 16000; // input samples per output sample (exact)
    while (this.readPos + 1 < this.inBuf.length) {
      const i0 = Math.floor(this.readPos);
      const frac = this.readPos - i0;
      this.out.push(this.inBuf[i0] * (1 - frac) + this.inBuf[i0 + 1] * frac);
      this.readPos += ratio;
    }
    // Drop consumed input samples, keeping one for interpolation continuity.
    const drop = Math.max(0, Math.floor(this.readPos) - 1);
    if (drop > 0) { this.inBuf.splice(0, drop); this.readPos -= drop; }
    while (this.out.length >= 32000) this.port.postMessage(this.out.splice(0, 32000)); // 2 s @16k
    return true;
  }
}
registerProcessor("vb-pcm", VbPcm);
