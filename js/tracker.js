// FIS in-browser tracking engine.
//
// Honest scope: this is a real computer-vision tracker (normalised cross
// correlation template matching + constant-velocity Kalman prediction +
// occlusion coasting and re-acquisition + kit-colour team classification),
// run frame by frame on the device. It is NOT a trained multi-object detector:
// the analyst seeds each player (or the auto-seed pass proposes candidates from
// motion), and identity is then maintained by the tracker. A trained
// detector+ByteTrack pipeline needs a GPU server - see docs/CV-PIPELINE.md.

import { KalmanCV, clamp } from './core/math.js';

// ---------- image helpers (work on {data, width, height} RGBA or gray) ----------
export function toGray(img) {
  if (img.gray) return img;
  const { data, width, height } = img;
  const g = new Float32Array(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    g[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return { gray: g, width, height };
}

export function downsample(img, factor) {
  if (factor <= 1) return img;
  const w = Math.floor(img.width / factor), h = Math.floor(img.height / factor);
  const g = new Float32Array(w * h);
  const src = img.gray ?? toGray(img).gray;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let dy = 0; dy < factor; dy++) for (let dx = 0; dx < factor; dx++) {
      s += src[(y * factor + dy) * img.width + (x * factor + dx)] || 0;
    }
    g[y * w + x] = s / (factor * factor);
  }
  return { gray: g, width: w, height: h };
}

export function extractPatch(img, cx, cy, pw, ph) {
  const { gray, width, height } = img.gray ? img : toGray(img);
  const x0 = Math.round(cx - pw / 2), y0 = Math.round(cy - ph / 2);
  const out = new Float32Array(pw * ph);
  let sum = 0, n = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const sx = clamp(x0 + x, 0, width - 1), sy = clamp(y0 + y, 0, height - 1);
    const v = gray[sy * width + sx];
    out[y * pw + x] = v; sum += v; n++;
  }
  const m = sum / n;
  let ss = 0;
  for (let i = 0; i < out.length; i++) { out[i] -= m; ss += out[i] * out[i]; }
  const norm = Math.sqrt(ss) || 1e-6;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return { data: out, w: pw, h: ph, x0, y0 };
}

// Normalised cross-correlation of a zero-mean unit-norm patch at a centre.
export function nccAt(img, patch, cx, cy) {
  const { gray, width, height } = img;
  const pw = patch.w, ph = patch.h;
  const x0 = Math.round(cx - pw / 2), y0 = Math.round(cy - ph / 2);
  if (x0 < 0 || y0 < 0 || x0 + pw > width || y0 + ph > height) return -1;
  let sum = 0;
  for (let y = 0; y < ph; y++) {
    let row = (y0 + y) * width + x0;
    for (let x = 0; x < pw; x++) sum += gray[row + x];
  }
  const m = sum / (pw * ph);
  let dot = 0, ss = 0;
  const d = patch.data;
  for (let y = 0; y < ph; y++) {
    let row = (y0 + y) * width + x0;
    for (let x = 0; x < pw; x++) {
      const v = gray[row + x] - m;
      dot += v * d[y * pw + x];
      ss += v * v;
    }
  }
  const nv = Math.sqrt(ss) || 1e-6;
  return dot / nv;
}

export function search(img, patch, cx, cy, radius, stride = 2) {
  let best = -2, bx = cx, by = cy;
  for (let dy = -radius; dy <= radius; dy += stride) {
    for (let dx = -radius; dx <= radius; dx += stride) {
      const s = nccAt(img, patch, cx + dx, cy + dy);
      if (s > best) { best = s; bx = cx + dx; by = cy + dy; }
    }
  }
  // refine around the coarse winner
  for (let dy = -stride; dy <= stride; dy++) {
    for (let dx = -stride; dx <= stride; dx++) {
      const s = nccAt(img, patch, bx + dx, by + dy);
      if (s > best) { best = s; bx = bx + dx; by = by + dy; }
    }
  }
  return { score: best, x: bx, y: by };
}

// ---------- tracks ----------
let seq = 0;

export class Track {
  constructor({ x, y, dt = 0.2, patch, kind = 'player', label = null }) {
    this.id = 'tr' + (++seq);
    this.kind = kind;              // 'player' | 'ball'
    this.label = label;
    this.team = null;
    this.kf = new KalmanCV(x, y, dt);
    this.patch = patch;
    this.state = 'active';         // active | coasting | lost
    this.conf = 1;
    this.lostFrames = 0;
    this.hits = 1;
    this.history = [{ t: 0, x, y }];
    this.kit = null;
  }
}

export class Tracker {
  constructor({ dt = 0.2, patchSize = 26, searchRadius = 14, minScore = 0.55, ballPatch = 14, ballRadius = 26 } = {}) {
    this.dt = dt;
    this.patchSize = patchSize;
    this.searchRadius = searchRadius;
    this.minScore = minScore;
    this.ballPatch = ballPatch;
    this.ballRadius = ballRadius;
    this.tracks = [];
    this.frames = 0;
  }

  seed(img, x, y, opts = {}) {
    const ps = opts.kind === 'ball' ? this.ballPatch : (opts.patchSize ?? this.patchSize);
    const patch = extractPatch(img, x, y, ps, ps);
    const tr = new Track({ x, y, dt: this.dt, patch, kind: opts.kind // FIS in-browser tracking engine.
      //
      // Honest scope: this is a real computer-vision tracker (normalised cross
      // correlation template matching + constant-velocity Kalman prediction +
      // occlusion coasting and re-acquisition + kit-colour team classification),
      // run frame by frame on the device. It is NOT a trained multi-object detector:
      // the analyst seeds each player (or the auto-seed pass proposes candidates from
      // motion), and identity is then maintained by the tracker. A trained
      // detector+ByteTrack pipeline needs a GPU server - see docs/CV-PIPELINE.md.
      
      import { KalmanCV, clamp } from './core/math.js';
    
    // ---------- image helpers (work on {data, width, height} RGBA or gray) ----------
    export function toGray(img) {
        if (img.gray) return img;
            const { data, width, height } = img;
        const g = new Float32Array(width * height);
        for (let i = 0,?? 'player', label: opts.label ?? null });
    tr.kit = opts.kind === 'ball' ? null : kitSample(img, x, y, ps);
    this.tracks.push(tr);
    return tr;
  }

  remove(id) { this.tracks = this.tracks.filter(t => t.id !== id); }

  // Advance one frame. img must be the same scale as when tracks were seeded.
  step(img, t = this.frames * this.dt) {
    this.frames++;
    const out = [];
    for (const tr of this.tracks) {
      const isBall = tr.kind === 'ball';
      const radius = (isBall ? this.ballRadius : this.searchRadius) + (tr.state === 'coasting' ? (isBall ? 18 : 10) : 0);
      const pred = tr.kf.predict(this.dt).pos;
      const r = search(img, tr.patch, pred.x, pred.y, radius, tr.state === 'active' ? 2 : 3);
      const minScore = tr.state === 'active' ? this.minScore : this.minScore - 0.12;
      if (r.score >= minScore) {
        tr.kf.update(r.x, r.y);
        tr.conf = clamp(0.35 + r.score * 0.65, 0, 1);
        tr.state = 'active';
        tr.lostFrames = 0;
        tr.hits++;
        // refresh the template slowly to survive lighting/pose drift
        if (tr.hits % 6 === 0 && r.score > 0.72) tr.patch = blendPatch(tr.patch, extractPatch(img, r.x, r.y, tr.patch.w, tr.patch.h), 0.25);
      } else {
        tr.lostFrames++;
        tr.conf = Math.max(0, tr.conf * 0.7);
        tr.state = tr.lostFrames > 6 ? 'lost' : 'coasting';
      }
      const p = tr.kf.pos;
      tr.history.push({ t, x: p.x, y: p.y, conf: tr.conf, state: tr.state });
      out.push({ id: tr.id, x: p.x, y: p.y, conf: tr.conf, state: tr.state, kind: tr.kind });
    }
    return out;
  }
}

function blendPatch(a, b, alpha) {
  const data = new Float32Array(a.data.length);
  for (let i = 0; i < data.length; i++) data[i] = a.data[i] * (1 - alpha) + b.data[i] * alpha;
  return { data, w: a.w, h: a.h, x0: b.x0, y0: b.y0 };
}

// ---------- kit colour (team classification) ----------
// Returns mean hue (0..1) and saturation of the most saturated pixels in the box.
export function kitSample(img, cx, cy, size) {
  if (!img.data || img.data.length < 4) return null;
  const { data, width, height } = img;
  const x0 = clamp(Math.round(cx - size / 2), 0, width - 1), y0 = clamp(Math.round(cy - size / 2), 0, height - 1);
  const x1 = clamp(x0 + size, 0, width), y1 = clamp(y0 + size, 0, height);
  const px = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * width + x) * 4;
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const sat = max === 0 ? 0 : (max - min) / max;
    px.push({ h: hue(r, g, b), s: sat, v: max });
  }
  px.sort((a, b) => b.s * b.v - a.s * a.v);
  const top = px.slice(0, Math.max(6, Math.floor(px.length * 0.35)));
  return { hue: top.reduce((s, p) => s + p.h, 0) / top.length, sat: top.reduce((s, p) => s + p.s, 0) / top.length };
}

function hue(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return 0;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h /= 6;
  return h < 0 ? h + 1 : h;
}

// Assign teams from kit hues using circular 2-means (hue is circular).
export function assignTeams(tracks) {
  const withKit = tracks.filter(t => t.kit && t.kit.sat > 0.12);
  if (withKit.length < 4) return { ok: false, reason: 'ألوان القمصان غير واضحة في اللقطات المختارة' };
  const toVec = h => [Math.cos(h * 2 * Math.PI), Math.sin(h * 2 * Math.PI)];
  let c1 = toVec(withKit[0].kit.hue), c2 = toVec(withKit[withKit.length - 1].kit.hue);
  for (let it = 0; it < 25; it++) {
    const g1 = [], g2 = [];
    for (const t of withKit) {
      const v = toVec(t.kit.hue);
      const d1 = (v[0] - c1[0]) ** 2 + (v[1] - c1[1]) ** 2;
      const d2 = (v[0] - c2[0]) ** 2 + (v[1] - c2[1]) ** 2;
      (d1 <= d2 ? g1 : g2).push(v);
    }
    const avg = g => g.length ? [g.reduce((s, v) => s + v[0], 0) / g.length, g.reduce((s, v) => s + v[1], 0) / g.length] : c1;
    c1 = avg(g1); c2 = avg(g2);
  }
  const sep = Math.hypot(c1[0] - c2[0], c1[1] - c2[1]);
  for (const t of withKit) {
    const v = toVec(t.kit.hue);
    const d1 = (v[0] - c1[0]) ** 2 + (v[1] - c1[1]) ** 2;
    const d2 = (v[0] - c2[0]) ** 2 + (v[1] - c2[1]) ** 2;
    t.team = d1 <= d2 ? 'A' : 'B';
    t.teamConf = clamp(1 - Math.abs(d1 - d2) / Math.max(1e-6, sep * sep), 0, 1);
  }
  return { ok: sep > 0.35, separation: Math.round(sep * 100) / 100, assigned: withKit.length, a: withKit.filter(t => t.team === 'A').length, b: withKit.filter(t => t.team === 'B').length };
}

// Motion seeding: frame differencing against a background model proposes
// candidate positions. The analyst confirms which candidates are players.
export function motionCandidates(img, prev, { threshold = 22, minArea = 90, maxCandidates = 30 } = {}) {
  const cur = img.gray ?? toGray(img).gray;
  const old = prev.gray ?? toGray(prev).gray;
  const { width, height } = img;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = Math.abs(cur[i] - old[i]) > threshold ? 1 : 0;
  const visited = new Uint8Array(width * height);
  const blobs = [];
  const stack = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || visited[i]) continue;
    let sx = 0, sy = 0, n = 0;
    stack.length = 0; stack.push(i); visited[i] = 1;
    while (stack.length) {
      const p = stack.pop();
      const x = p % width, y = (p / width) | 0;
      sx += x; sy += y; n++;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const q = ny * width + nx;
        if (mask[q] && !visited[q]) { visited[q] = 1; stack.push(q); }
      }
    }
    if (n >= minArea) blobs.push({ x: sx / n, y: sy / n, area: n, conf: clamp(n / (minArea * 4), 0.2, 0.95) });
  }
  blobs.sort((a, b) => b.area - a.area);
  return blobs.slice(0, maxCandidates);
}
