// VoiceBridge AI — mic capture worklet (loaded via chrome.runtime.getURL, NOT a blob:
// URL, because the extension Content Security Policy blocks blob: scripts).
class VbPcm extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.inRate = 48000;
    this.port.onmessage = (e) => { this.inRate = e.data.sampleRate || 48000; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const step = Math.max(1, Math.round(this.inRate / 16000));
    for (let i = 0; i < ch.length; i += step) this.buf.push(ch[i]);
    while (this.buf.length >= 32000) this.port.postMessage(this.buf.splice(0, 32000)); // 2 s @16k
    return true;
  }
}
registerProcessor("vb-pcm", VbPcm);
