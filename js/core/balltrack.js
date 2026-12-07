// Ball tracker: keeps the ball cheap.
//
// Measured on a real clip: the ball needs about 640px of input to be seen at
// all (0 of 12 frames at 320px, 9 of 12 at 640px), and a 640 pass costs about
// 440 ms per frame. So the ball is not looked for over the whole frame every
// time. Once the ball is known, the next search is a small crop around where
// the ball should be, blown up to the cheap input size: a 128px crop at 320px
// input is a 2.5x zoom for the price of a 320 pass (about 116 ms).
//
// When the ball leaves that crop the search widens by itself (192, then 256,
// then the whole frame), so a fast ball or a wrong prediction costs time, not
// the ball.

import { Detector, COCO } from './yolo.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class BallTracker {
  constructor({ trackSize = 320, crop = 128, acquireSize = 640, ballConf = 0.12, ladder = [192, 256], acquireEvery = 1, widen = [] } = {}) {
    this.trackSize = trackSize;
    this.crop = crop;
    this.acquireSize = acquireSize;
    this.ballConf = ballConf;
    this.ladder = ladder;
    this.widen = widen;
    // While the ball is lost, a whole-frame search runs only every Nth step:
    // a ball that is out of frame or hidden behind players stays hidden, and
    // searching for it every frame is how the cheap tracker becomes expensive.
    this.acquireEvery = Math.max(1, acquireEvery);
    this.small = null;
    this.big = null;
    this.canvas = document.createElement('canvas');
    this.canvas.width = trackSize;
    this.canvas.height = trackSize;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.last = null;
    this.prev = null;
    this.miss = 0;
    this.absentSteps = 0;
    this.stats = { steps: 0, hits: 0, skips: 0, fullSearches: 0, cropSearches: 0, ms: 0, widenSteps: 0 };
  }

  get ready() { return !!(this.small && this.big && this.small.ready && this.big.ready); }

  async load(onProgress) {
    this.small = this.small ?? new Detector({ size: this.trackSize, ballConf: this.ballConf });
    this.big = this.big ?? new Detector({ size: this.acquireSize, ballConf: this.ballConf });
    if (!this.small.ready) await this.small.load(onProgress);
    if (!this.big.ready) await this.big.load(onProgress);
    return this;
  }

  reset() { this.last = null; this.prev = null; this.miss = 0; this.absentSteps = 0; }

  // Where the ball should be now, from its last two sightings. Damped: a ball
  // does not keep its exact heading, so the guess leans short of a straight line.
  predict(t) {
    if (!this.last) return null;
    const dt = t - this.last.t;
    let vx = 0, vy = 0;
    if (this.prev) {
      const pdt = Math.max(0.001, this.last.t - this.prev.t);
      vx = (this.last.cx - this.prev.cx) / pdt;
      vy = (this.last.cy - this.prev.cy) / pdt;
    }
    const damp = 0.6;
    return { cx: this.last.cx + vx * dt * damp, cy: this.last.cy + vy * dt * damp };
  }

  pickCropBox(boxes, sx, sy, cs) {
    const k = cs / this.trackSize;
    return boxes
      .filter(b => b.cls === COCO.BALL)
      .map(b => ({ cls: COCO.BALL, score: b.score, x: sx + b.x * k, y: sy + b.y * k, w: b.w * k, h: b.h * k }))
      .sort((a, b) => b.score - a.score)[0] ?? null;
  }

  // One search step at video time t. Returns { ball, ms, mode, searches }.
  async step(video, t) {
    const W = video.videoWidth, H = video.videoHeight;
    const guess = this.predict(t);
    const plan = [];
    if (guess) {
      // The crop grows with how long the ball has been missing, so a fast ball
      // or a wrong guess widens the search instead of losing it. Past 224px the
      // zoom is gone, so the next step is the whole frame at the big size.
      const sizes = [this.crop, ...this.widen];
      const cs = sizes[Math.min(this.miss, sizes.length - 1)];
      if (this.miss < sizes.length) plan.push({ crop: cs, mode: this.miss === 0 ? 'track' : 'widen' });
      if (this.miss >= sizes.length && this.absentSteps % this.acquireEvery === 0) plan.push({ crop: 0, mode: 'acquire' });
    } else if (this.absentSteps % this.acquireEvery === 0) {
      plan.push({ crop: 0, mode: 'acquire' });
    }
    if (!plan.length) { this.stats.steps++; this.stats.skips++; this.absentSteps++; this.miss++; return { ball: null, ms: 0, mode: 'skip', searches: 0, miss: this.miss }; }

    let ball = null, ms = 0, mode = 'none', searches = 0;
    for (const p of plan) {
      searches++;
      if (p.crop === 0) {
        const r = await this.big.detect(video);
        ms += r.ms;
        this.stats.fullSearches++;
        const b = r.boxes.filter(x => x.cls === COCO.BALL).sort((a, b) => b.score - a.score)[0];
        if (b) ball = { ...b, src: 'full' };
      } else {
        const cs = Math.min(p.crop, W, H);
        const sx = clamp(guess.cx - cs / 2, 0, Math.max(0, W - cs));
        const sy = clamp(guess.cy - cs / 2, 0, Math.max(0, H - cs));
        this.ctx.clearRect(0, 0, this.trackSize, this.trackSize);
        this.ctx.drawImage(video, sx, sy, cs, cs, 0, 0, this.trackSize, this.trackSize);
        const r = await this.small.detect(this.canvas);
        ms += r.ms;
        this.stats.cropSearches++;
        if (p.mode === 'widen') this.stats.widenSteps++;
        const b = this.pickCropBox(r.boxes, sx, sy, cs);
        if (b) ball = { ...b, src: p.mode };
      }
      if (ball) { mode = p.mode; break; }
    }

    this.stats.steps++;
    this.stats.ms += ms;
    if (ball) {
      this.stats.hits++;
      this.absentSteps = 0;
      const cx = ball.x + ball.w / 2, cy = ball.y + ball.h / 2;
      this.prev = this.last ? { cx: this.last.cx, cy: this.last.cy, t: this.last.t } : null;
      this.last = { cx, cy, t, score: ball.score, box: ball };
      this.miss = 0;
    } else {
      this.miss++;
      this.absentSteps++;
      if (this.miss > 4) { this.prev = null; }
    }
    return { ball, ms: Math.round(ms), mode, searches, miss: this.miss };
  }
}
