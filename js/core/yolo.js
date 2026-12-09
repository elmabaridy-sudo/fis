// Real object detection on the device.
//
// YOLOv8n (COCO, 80 classes) exported to ONNX and run through onnxruntime-web,
// which compiles to WebAssembly and runs inside the browser tab. No server, no
// upload, no network after the first load. The two classes this app uses are
// person (0) and sports ball (32).
//
// Every box and score this module returns comes out of the model. Nothing here
// invents a detection: if the model finds no player in a frame, the frame has
// zero boxes and the UI says so.

// Two places the runtime and the model can come from: the copy shipped inside the
// app (same origin, works fully offline), or the public CDN (used when the copy is
// not in the build). The app tries the local copy first.
const LOCAL_ORT = new URL('../../vendor/ort/', import.meta.url).href;
const LOCAL_MODEL = new URL('../../models/yolov8n.onnx', import.meta.url).href;

export const CDN = {
  ort: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/',
  model: 'https://huggingface.co/deepghs/yolos/resolve/main/yolov8n/model.onnx',
};

let resolved = null;
export async function resolveAssets() {
  if (resolved) return resolved;
  try {
    const r = await fetch(LOCAL_MODEL, { method: 'HEAD' });
    if (r.ok) { resolved = { ort: LOCAL_ORT, model: LOCAL_MODEL, source: 'local' }; return resolved; }
  } catch { /* fall through to the CDN */ }
  resolved = { ort: CDN.ort, model: CDN.model, source: 'cdn' };
  return resolved;
}

export const MODEL_URL = LOCAL_MODEL;

export const COCO = { PERSON: 0, BALL: 32 };

let ortPromise = null;

export async function loadOrt() {
  if (ortPromise) return ortPromise;
  ortPromise = (async () => {
    const { ort: ortDir } = await resolveAssets();
    const ort = await import(/* webpackIgnore: true */ ortDir + 'ort.wasm.min.mjs');
    const env = ort.env;
    env.wasm.wasmPaths = ortDir;
    // GitHub Pages cannot send COOP/COEP, so SharedArrayBuffer is unavailable and
    // multi-threaded WASM would throw. One thread is the honest setting here.
    env.wasm.numThreads = 1;
    env.wasm.proxy = false;
    env.logLevel = 'error';
    return ort;
  })();
  return ortPromise;
}

// Letterbox: keep the aspect ratio, pad with grey 114 (the value YOLOv8 was
// trained with). Returns the scale and offsets so boxes can be mapped back.
function fit(srcW, srcH, size) {
  const r = Math.min(size / srcW, size / srcH);
  const w = Math.round(srcW * r);
  const h = Math.round(srcH * r);
  return { r, w, h, dx: Math.floor((size - w) / 2), dy: Math.floor((size - h) / 2) };
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const uni = a.w * a.h + b.w * b.h - inter;
  return uni > 0 ? inter / uni : 0;
}

function nms(boxes, thr) {
  boxes.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const b of boxes) {
    if (keep.every(k => k.cls !== b.cls || iou(k, b) < thr)) keep.push(b);
  }
  return keep;
}

export class Detector {
  constructor({ size = 640, conf = 0.25, ballConf = 0.12, iouThr = 0.45 } = {}) {
    this.size = size;
    this.conf = conf;
    this.ballConf = ballConf;
    this.iouThr = iouThr;
    this.session = null;
    this.ort = null;
    this.inputName = null;
    this.outputName = null;
    this.canvas = null;
    this.ctx = null;
    this.loadMs = 0;
  }

  get ready() { return !!this.session; }

  async load(onProgress) {
    const t0 = performance.now();
    const ort = await loadOrt();
    this.ort = ort;

    const assets = await resolveAssets();
    this.source = assets.source;

    // Cache-first through the Cache API: after the first successful download the
    // model is on the device, so detection keeps working with no network at all.
    let cache = null;
    try { cache = await caches.open('fis-cdn-v1'); } catch { /* no Cache API */ }
    const req = new Request(assets.model);
    let buf = null;
    const hit = cache ? await cache.match(req).catch(() => null) : null;
    if (hit) {
      buf = await hit.arrayBuffer();
      this.fromCache = true;
    } else {
      const res = await fetch(assets.model);
      if (!res.ok) throw new Error(`تعذر تحميل الموديل (${res.status}). أول تشغيل للكشف محتاج إنترنت مرة واحدة.`);
      const total = Number(res.headers.get('content-length')) || 0;
      if (res.body && onProgress) {
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          onProgress({ got, total, pct: total ? got / total : 0 });
        }
        const all = new Uint8Array(got);
        let off = 0;
        for (const c of chunks) { all.set(c, off); off += c.length; }
        buf = all.buffer;
      } else {
        buf = await res.arrayBuffer();
      }
      if (cache) {
        cache.put(req, new Response(buf.slice(0), { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
      }
    }

    this.session = await ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    this.inputName = this.session.inputNames[0];
    this.outputName = this.session.outputNames[0];

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.size;
    this.canvas.height = this.size;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.loadMs = performance.now() - t0;
    return this;
  }

  // source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement | ImageBitmap
  // returns { boxes, ms, size } with boxes in SOURCE pixel coordinates.
  async detect(source) {
    if (!this.session) throw new Error('الموديل لم يُحمَّل بعد');
    const srcW = source.videoWidth || source.naturalWidth || source.width;
    const srcH = source.videoHeight || source.naturalHeight || source.height;
    if (!srcW || !srcH) throw new Error('لا يوجد إطار للتحليل');

    const S = this.size;
    const f = fit(srcW, srcH, S);
    const ctx = this.ctx;
    ctx.fillStyle = 'rgb(114,114,114)';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(source, f.dx, f.dy, f.w, f.h);

    const img = ctx.getImageData(0, 0, S, S).data;
    const n = S * S;
    const data = new Float32Array(3 * n);
    for (let i = 0, p = 0; i < img.length; i += 4, p++) {
      data[p] = img[i] / 255;
      data[n + p] = img[i + 1] / 255;
      data[2 * n + p] = img[i + 2] / 255;
    }

    const t0 = performance.now();
    const feeds = { [this.inputName]: new this.ort.Tensor('float32', data, [1, 3, S, S]) };
    const out = await this.session.run(feeds);
    const ms = performance.now() - t0;

    const tensor = out[this.outputName];
    const dims = tensor.dims;          // [1, 4 + classes, anchors]
    const anchors = dims[2];
    const stride = dims[1];
    const raw = tensor.data;

    const persons = [], balls = [];
    for (let a = 0; a < anchors; a++) {
      const person = raw[4 * anchors + a];
      const ball = raw[(4 + COCO.BALL) * anchors + a];
      let cls = -1, score = 0;
      if (person >= this.conf) { cls = COCO.PERSON; score = person; }
      else if (ball >= this.ballConf) { cls = COCO.BALL; score = ball; }
      if (cls < 0) continue;

      const cx = raw[a], cy = raw[anchors + a];
      const w = raw[2 * anchors + a], h = raw[3 * anchors + a];
      const x = (cx - w / 2 - f.dx) / f.r;
      const y = (cy - h / 2 - f.dy) / f.r;
      const bw = w / f.r, bh = h / f.r;
      if (bw < 2 || bh < 2) continue;
      const box = { cls, score, x, y, w: bw, h: bh };
      (cls === COCO.BALL ? balls : persons).push(box);
    }

    const boxes = nms(persons, this.iouThr).concat(nms(balls, 0.3));
    return { boxes, ms, srcW, srcH, anchors };
  }
}

// Draw detections on a canvas that is sized to the source pixels.
// cls 0 = person (green), 1 = ball (amber), 2 = referee candidate (blue).
export function drawBoxes(canvas, boxes, { lineWidth = 2 } = {}) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const b of boxes) {
    const ball = b.cls === COCO.BALL;
    const ref = b.cls === 2;
    ctx.strokeStyle = ball ? '#ffd166' : ref ? '#7cc4ff' : '#3ddc97';
    ctx.lineWidth = ball ? lineWidth + 1 : lineWidth;
    if (ref) ctx.setLineDash([6, 4]);
    ctx.strokeRect(b.x, b.y, b.w, b.h);
    ctx.setLineDash([]);
    if (ball) {
      ctx.beginPath();
      ctx.arc(b.x + b.w / 2, b.y + b.h / 2, Math.max(b.w, b.h) / 2 + 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}
