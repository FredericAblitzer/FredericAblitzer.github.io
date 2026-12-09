'use strict';
class TriggerCapture {
  constructor(rate, level, preSeconds, totalSeconds) {
    this.rate = rate;
    this.level = level;
    this.preFrames = Math.round(preSeconds * rate);
    this.target = Math.round(totalSeconds * rate);
    if (!Number.isFinite(this.target) || !Number.isFinite(this.preFrames) || this.preFrames < 0 || this.target <= this.preFrames) {
      throw new Error('Pretrigger must be shorter than the total duration, with at least one sample after the trigger.');
    }
    this.postFrames = this.target - this.preFrames;
    this.channels = [new Float32Array(this.target), new Float32Array(this.target)];
    this.historySize = Math.max(this.preFrames, Math.round(2 * rate), 1);
    this.history = [new Float32Array(this.historySize), new Float32Array(this.historySize)];
    this.historyCount = 0;
    this.writeIndex = 0;
    this.previous = 0;
    this.count = 0;
    this.triggered = false;
    this.clipped = false;
  }
  get done() { return this.triggered && this.count === this.target; }
  historyTail(channel, count) {
    const result = new Float32Array(count);
    const start = (this.writeIndex - count + this.historySize) % this.historySize;
    const first = Math.min(count, this.historySize - start);
    result.set(this.history[channel].subarray(start, start + first));
    result.set(this.history[channel].subarray(0, count - first), first);
    return result;
  }
  append(left, right) {
    for (let i = 0; i < left.length && !this.done; i++) {
      const amplitude = Math.abs(left[i]);
      if (!this.triggered && this.historyCount >= this.preFrames && this.previous < this.level && amplitude >= this.level) {
        for (let ch = 0; ch < 2; ch++) {
          const pre = this.historyTail(ch, this.preFrames);
          this.channels[ch].set(pre);
          if (pre.some(value => Math.abs(value) >= .999)) this.clipped = true;
        }
        this.count = this.preFrames;
        this.triggered = true;
      }
      if (this.triggered) {
        this.channels[0][this.count] = left[i];
        this.channels[1][this.count++] = right[i];
        if (amplitude >= .999 || Math.abs(right[i]) >= .999) this.clipped = true;
      } else {
        this.history[0][this.writeIndex] = left[i];
        this.history[1][this.writeIndex] = right[i];
        this.writeIndex = (this.writeIndex + 1) % this.historySize;
        this.historyCount = Math.min(this.historyCount + 1, this.historySize);
      }
      this.previous = amplitude;
    }
  }
}


class ModalCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sequence = 0;
    this.active = false;
    this.port.onmessage = ({ data }) => {
      try {
        if (data.type === 'arm') {
          this.capture = new TriggerCapture(sampleRate, data.level, data.pretrigger, data.duration);
          this.previewStride = Math.max(1, Math.ceil(this.capture.target / 1000));
          this.previewBins = [[], []];
          this.previewScanned = 0;
          this.id = data.id;
          this.expectedFrame = null;
          this.frameDiscontinuities = 0;
          this.firstFrame = null;
          this.ready = false;
          this.active = true;
        } else if (data.type === 'stop') this.active = false;
        else if (data.type === 'preview') this.preview();
      } catch (error) { this.fail(error.message); }
    };
  }
  send(type, data = {}, transfer = []) {
    this.port.postMessage({ type, id: this.id, sequence: ++this.sequence, ...data }, transfer);
  }
  fail(message) {
    this.active = false;
    this.send('error', { message });
  }
  preview() {
    const c = this.capture;
    if (!this.active || !c) { this.send('preview', { inactive: true }); return; }
    const count = c.triggered ? c.count : Math.min(c.historyCount, Math.round(sampleRate * 2));
    const offset = c.triggered ? 0 : -count / sampleRate;
    const traces = [0, 1].map(ch => {
      if (c.triggered) {
        const x = [], y = [];
        for (const bin of this.previewBins[ch]) {
          for (const j of bin.lo === bin.hi ? [bin.lo] : [Math.min(bin.lo, bin.hi), Math.max(bin.lo, bin.hi)]) {
            x.push(j / sampleRate); y.push(c.channels[ch][j]);
          }
        }
        return { x, y };
      }
      const samples = c.historyTail(ch, count);
      const x = [], y = [], stride = Math.max(1, Math.ceil(count / 1000));
      for (let i = 0; i < count; i += stride) {
        let lo = i, hi = i;
        for (let j = i + 1; j < Math.min(count, i + stride); j++) {
          if (samples[j] < samples[lo]) lo = j;
          if (samples[j] > samples[hi]) hi = j;
        }
        for (const j of lo === hi ? [lo] : [Math.min(lo, hi), Math.max(lo, hi)]) {
          x.push(j / sampleRate + offset); y.push(samples[j]);
        }
      }
      return { x, y };
    });
    this.send('preview', { traces, triggered: c.triggered, count, historyCount: c.historyCount });
  }
  process(inputs, outputs) {
    for (const output of outputs) for (const channel of output) channel.fill(0);
    if (!this.active) return true;
    const input = inputs[0];
    const c = this.capture;
    if (!input || input.length !== 2 || !input[0].length || input[0].length !== input[1].length) {
      this.fail('Stereo audio input interrupted. Current measurement discarded.'); return true;
    }
    if (this.expectedFrame !== null && currentFrame !== this.expectedFrame) {
      this.frameDiscontinuities++;
      this.send('continuity-warning', { expectedFrame: this.expectedFrame, actualFrame: currentFrame });
    }
    if (this.firstFrame === null) this.firstFrame = currentFrame;
    this.expectedFrame = currentFrame + input[0].length;
    if (!this.ready && c.historyCount >= c.preFrames) {
      this.ready = true; this.send('ready');
    }
    const wasTriggered = c.triggered;
    c.append(input[0], input[1]);
    if (!this.ready && c.historyCount >= c.preFrames) {
      this.ready = true; this.send('ready');
    }
    // Incremental extrema: preview cost does not grow with record duration.
    if (c.triggered) {
      for (let i = this.previewScanned; i < c.count; i++) {
        const index = Math.floor(i / this.previewStride);
        for (let ch = 0; ch < 2; ch++) {
          const bins = this.previewBins[ch], samples = c.channels[ch];
          const bin = bins[index] || (bins[index] = { lo: i, hi: i });
          if (samples[i] < samples[bin.lo]) bin.lo = i;
          if (samples[i] > samples[bin.hi]) bin.hi = i;
        }
      }
      this.previewScanned = c.count;
    }
    if (!wasTriggered && c.triggered) this.send('triggered');
    if (c.done) {
      this.active = false;
      this.send('complete', { channels: c.channels, clipped: c.clipped, count: c.count,
        continuity: { checked: true, warning: this.frameDiscontinuities > 0, frameDiscontinuities: this.frameDiscontinuities, firstFrame: this.firstFrame, endFrame: this.expectedFrame, sampleRate } },
        c.channels.map(channel => channel.buffer));
    }
    return true;
  }
}
registerProcessor('modal-capture-v9', ModalCaptureProcessor);
