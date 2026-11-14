// PERSONAL: PDF -> EPUB in the browser, before upload (FilesPage "Convert PDF", output "EPUB").
// Each page's own text layer is used when it is clean; otherwise pdf.js renders the page and an on-device-free
// OCR reads it: OpenThai2.0-OCR-Text (iApp, Apache-2.0; a DB line detector + CTC line recognizer, ONNX) on
// onnxruntime-web, its runtime/line_engine.py ported to JavaScript (page orientation and deskew not ported).
// Running headers/footers, chapters and paragraphs are rebuilt from the line boxes and a reflowable EPUB 3
// (with an EPUB 2 toc.ncx) is zipped in memory. The device only serves this file.
//
// onnxruntime-web and the two models load from jsDelivr / Hugging Face (pinned versions); the first time, the
// page saves them gzipped to /ocr/ on the card (~7.6 MB) and loads that copy when the internet cannot be reached.
// pdf.js comes from pdfxtc.js (window.PdfXtc.loadPdfjs), with its own card copy in /pdfjs/.
(function () {
  'use strict';

  const ORT_VERSION = '1.31.1';
  const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
  const MODEL_REV = '40e8e9ff752b65153b1a71d521ec9390882afd7e';  // iapp/OpenThai2.0-OCR-Text, 2026-11-14
  const MODEL_URL = `https://huggingface.co/iapp/OpenThai2.0-OCR-Text/resolve/${MODEL_REV}/`;
  const CARD_DIR = '/ocr';
  const REV = MODEL_REV.slice(0, 8);
  const CARD_FILES = [
    { name: `ort-${ORT_VERSION}.bundle.min.mjs.gz`, url: ORT_CDN + 'ort.wasm.bundle.min.mjs', key: 'ortJs' },
    { name: `ort-${ORT_VERSION}.wasm.gz`, url: ORT_CDN + 'ort-wasm-simd-threaded.wasm', key: 'wasm' },
    { name: `det-${REV}.onnx.gz`, url: MODEL_URL + 'det.onnx', key: 'det' },
    { name: `rec-${REV}.onnx.gz`, url: MODEL_URL + 'rec.onnx', key: 'rec' },
    { name: `dict-${REV}.txt.gz`, url: MODEL_URL + 'rec_dict.txt', key: 'dict' },
  ];

  // ---------------------------------------------------------------- loading (CDN first, card copy offline)

  const gzip = (buf) => new Response(new Blob([buf]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
  const gunzip = (blob) => new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();

  async function cardNames() {
    try {
      const res = await fetch('/api/files?path=' + encodeURIComponent(CARD_DIR));
      return res.ok ? new Set((await res.json()).map((f) => f.name)) : new Set();
    } catch (e) {
      return new Set();
    }
  }

  async function fetchAll(fromCard, onStatus) {
    const out = {};
    for (const f of CARD_FILES) {
      if (onStatus) onStatus(`Loading the OCR engine${fromCard ? ' from the SD card' : ''} (${f.url.split('/').pop()})...`);
      const res = fromCard ? await fetch('/download?path=' + encodeURIComponent(`${CARD_DIR}/${f.name}`)) : await fetch(f.url);
      if (!res.ok) throw new Error(`${fromCard ? CARD_DIR + '/' + f.name : f.url}: ${res.status}`);
      out[f.key] = fromCard ? await gunzip(await res.blob()) : await res.arrayBuffer();
    }
    return out;
  }

  // The downloaded copy, once per card: gzipped and uploaded next to the books' folder.
  async function saveToCard(files, onStatus) {
    const have = await cardNames();
    const missing = CARD_FILES.filter((f) => !have.has(f.name));
    if (!missing.length) return;
    if (!have.size) {
      const form = new FormData();
      form.append('name', CARD_DIR.slice(1));
      form.append('path', '/');
      await fetch('/mkdir', { method: 'POST', body: form });     // "already exists" is fine too
    }
    for (const f of missing) {
      if (onStatus) onStatus(`Saving the OCR engine to the SD card for offline use (${f.url.split('/').pop()})...`);
      const body = new FormData();
      body.append('file', await gzip(files[f.key]), f.name);
      const res = await fetch('/upload?path=' + encodeURIComponent(CARD_DIR), { method: 'POST', body });
      if (!res.ok) throw new Error(`upload ${f.name}: ${res.status} ${await res.text()}`);
    }
  }

  let engine = null;
  // `source: 'card'` skips the internet (tests); `save: false` keeps the card untouched.
  async function loadOcr({ onStatus = null, source = 'auto', save = true } = {}) {
    if (engine) return engine;
    let files = null, cdnError = null;
    if (source !== 'card') {
      try {
        files = await fetchAll(false, onStatus);
      } catch (e) {
        cdnError = e;
      }
    }
    if (files && save && 'CompressionStream' in window) {
      try {
        await saveToCard(files, onStatus);
      } catch (e) {
        console.warn('[PdfEpub] could not save the OCR engine to the card:', e);   // converting still works
      }
    }
    if (!files) {
      if (cdnError) console.warn('[PdfEpub] OCR engine not reachable online, trying the card:', cdnError);
      try {
        if (!('DecompressionStream' in window)) throw new Error('this browser cannot read the gzipped copy');
        files = await fetchAll(true, onStatus);
      } catch (e) {
        throw new Error('Cannot load the OCR engine: no internet, and no saved copy on the SD card yet ' +
                        `(convert once while online; ${e.message})`);
      }
    }
    const url = URL.createObjectURL(new Blob([files.ortJs], { type: 'text/javascript' }));
    const ort = await import(url);
    ort.env.wasm.wasmBinary = files.wasm;
    // Threads need a cross-origin isolated page, which the device's pages are not.
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    engine = await LineOCR.create(ort, { det: files.det, rec: files.rec }, new TextDecoder().decode(files.dict));
    return engine;
  }

  // ---------------------------------------------------------------- OCR engine (port of line_engine.py)

  // Not ported (yet): page orientation (sideways / upside down) and deskew; word boxes.

  const DET = { limit: 1280, thresh: 0.2, boxThresh: 0.4, unclip: 1.4, minSize: 3, maxCandidates: 3000, splitGap: 1.2 };
  const REC = { height: 48, maxW: 3200, batch: 16, dropBelow: 0.8, minChars: 2, junkBelow: 0.9, junkInvalid: 0.05 };
  const DET_MEAN = [0.485, 0.456, 0.406]; // applied in BGR channel order, as the Python feeds BGR
  const DET_STD = [0.229, 0.224, 0.225];

  // ---------------------------------------------------------------- small math
  const median = (a) => {
    if (!a.length) return NaN;
    const s = Float64Array.from(a).sort();
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const xs = (b) => b.map((p) => p[0]);
  const ys = (b) => b.map((p) => p[1]);

  function orderPoints(pts) {
    const s = pts.map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0]);
    const left = s.slice(0, 2).sort((a, b) => a[1] - b[1]);
    const right = s.slice(2).sort((a, b) => a[1] - b[1]);
    return [left[0], right[0], right[1], left[1]];
  }

  function convexHull(points) {
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], hi = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
    lo.pop(); hi.pop();
    return lo.concat(hi);
  }

  // cv2.minAreaRect + boxPoints + order_points -> [box, shorter side]
  function minAreaRect(points) {
    const h = convexHull(points);
    if (h.length === 1) return [orderPoints([h[0], h[0], h[0], h[0]]), 0];
    if (h.length === 2) return [orderPoints([h[0], h[1], h[1], h[0]]), 0];
    let best = null;
    for (let i = 0; i < h.length; i++) {
      const a = h[i], b = h[(i + 1) % h.length];
      const len = dist(a, b) || 1;
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len; // edge direction
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (const q of h) {
        const u = q[0] * ux + q[1] * uy, v = -q[0] * uy + q[1] * ux;
        if (u < minU) minU = u; if (u > maxU) maxU = u; if (v < minV) minV = v; if (v > maxV) maxV = v;
      }
      const area = (maxU - minU) * (maxV - minV);
      if (!best || area < best.area) best = { area, ux, uy, minU, maxU, minV, maxV };
    }
    const { ux, uy, minU, maxU, minV, maxV } = best;
    const pt = (u, v) => [u * ux - v * uy, u * uy + v * ux];
    const box = orderPoints([pt(minU, minV), pt(maxU, minV), pt(maxU, maxV), pt(minU, maxV)]);
    return [box, Math.min(maxU - minU, maxV - minV)];
  }

  // _unclip + _mini_box: pyclipper's round offset of the box by d = area * ratio / perimeter, then
  // minAreaRect. pyclipper works on integers (input truncated, output rounded); for a convex box the
  // offset's extremes are each edge pushed out by d, so the edges' offset end points stand in for the arcs.
  function unclipRect(box, ratio) {
    const w = dist(box[0], box[1]), h = dist(box[0], box[3]);
    const length = 2 * (w + h);
    if (!length) return null;
    const d = (w * h * ratio) / length;
    const q = box.map(([x, y]) => [Math.trunc(x), Math.trunc(y)]);
    const cx = (q[0][0] + q[2][0]) / 2, cy = (q[0][1] + q[2][1]) / 2;
    const pts = [];
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], len = dist(a, b);
      if (!len) continue;
      let nx = (b[1] - a[1]) / len, ny = -(b[0] - a[0]) / len;
      if (nx * ((a[0] + b[0]) / 2 - cx) + ny * ((a[1] + b[1]) / 2 - cy) < 0) { nx = -nx; ny = -ny; } // outward
      for (const p of [a, b]) pts.push([Math.round(p[0] + nx * d), Math.round(p[1] + ny * d)]);
    }
    return pts.length ? minAreaRect(pts) : null;
  }

  // _box_score: mean probability inside the box (cv2.fillPoly mask on integer corners).
  function boxScore(prob, w, h, box) {
    const clamp = (v, hi) => Math.min(hi, Math.max(0, v));
    const x0 = clamp(Math.floor(Math.min(...xs(box))), w - 1), x1 = clamp(Math.ceil(Math.max(...xs(box))), w - 1);
    const y0 = clamp(Math.floor(Math.min(...ys(box))), h - 1), y1 = clamp(Math.ceil(Math.max(...ys(box))), h - 1);
    const q = box.map(([x, y]) => [Math.trunc(x - x0), Math.trunc(y - y0)]);
    // convex quad, either winding: inside when all edge cross products share a sign (edges included)
    let sum = 0, n = 0;
    for (let y = 0; y <= y1 - y0; y++) for (let x = 0; x <= x1 - x0; x++) {
      let pos = 0, neg = 0;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4];
        const cr = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
        if (cr > 0) pos++; else if (cr < 0) neg++;
      }
      if (!pos || !neg) { sum += prob[(y + y0) * w + x + x0]; n++; }
    }
    return n ? sum / n : 0;
  }

  // ---------------------------------------------------------------- images
  // Gray: { w, h, data: Uint8Array }. RGB(A) input from canvas getImageData.
  function toGray(img) {
    const { width: w, height: h, data } = img;
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) {
      g[i] = Math.round(0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2]); // cv2 BGR2GRAY
    }
    return { w, h, data: g };
  }

  // cv2.resize INTER_LINEAR on one channel (half-pixel centres, no antialias).
  function resizeLinear(src, sw, sh, dw, dh, stride = 1, off = 0, out = new Float32Array(dw * dh)) {
    const fx = sw / dw, fy = sh / dh;
    for (let y = 0; y < dh; y++) {
      let sy = (y + 0.5) * fy - 0.5;
      let y0 = Math.floor(sy), ay = sy - y0;
      if (y0 < 0) { y0 = 0; ay = 0; }
      if (y0 >= sh - 1) { y0 = sh - 1; ay = 0; }
      const y1 = Math.min(y0 + 1, sh - 1);
      for (let x = 0; x < dw; x++) {
        let sx = (x + 0.5) * fx - 0.5;
        let x0 = Math.floor(sx), ax = sx - x0;
        if (x0 < 0) { x0 = 0; ax = 0; }
        if (x0 >= sw - 1) { x0 = sw - 1; ax = 0; }
        const x1 = Math.min(x0 + 1, sw - 1);
        const p = (yy, xx) => src[(yy * sw + xx) * stride + off];
        out[y * dw + x] = (p(y0, x0) * (1 - ax) + p(y0, x1) * ax) * (1 - ay) + (p(y1, x0) * (1 - ax) + p(y1, x1) * ax) * ay;
      }
    }
    return out;
  }
  const u8 = (f) => { const o = new Uint8Array(f.length); for (let i = 0; i < f.length; i++) o[i] = Math.min(255, Math.max(0, Math.round(f[i]))); return o; };

  function cubicW(t) {
    const A = -0.75, x = Math.abs(t);
    if (x <= 1) return ((A + 2) * x - (A + 3)) * x * x + 1;
    if (x < 2) return ((A * x - 5 * A) * x + 8 * A) * x - 4 * A;
    return 0;
  }

  // crop_line(turn=0): the quad cut out level, bicubic, replicated border.
  function cropLine(g, box) {
    const w = Math.max(1, Math.trunc(Math.max(dist(box[0], box[1]), dist(box[2], box[3]))));
    const h = Math.max(1, Math.trunc(Math.max(dist(box[0], box[3]), dist(box[1], box[2]))));
    const out = new Uint8Array(w * h);
    const ux = [(box[1][0] - box[0][0]) / w, (box[1][1] - box[0][1]) / w];
    const vy = [(box[3][0] - box[0][0]) / h, (box[3][1] - box[0][1]) / h];
    const { w: W, h: H, data } = g;
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const sx = box[0][0] + u * ux[0] + v * vy[0], sy = box[0][1] + u * ux[1] + v * vy[1];
        const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
        let acc = 0;
        for (let j = -1; j <= 2; j++) {
          const yy = Math.min(H - 1, Math.max(0, y0 + j)), wy = cubicW(j - fy);
          let row = 0;
          for (let i = -1; i <= 2; i++) row += data[yy * W + Math.min(W - 1, Math.max(0, x0 + i))] * cubicW(i - fx);
          acc += row * wy;
        }
        out[v * w + u] = Math.min(255, Math.max(0, Math.round(acc)));
      }
    }
    return { w, h, data: out };
  }

  function rot90(c, k) { // np.rot90: k=1 counter-clockwise, k=-1 clockwise
    const { w, h, data } = c, out = new Uint8Array(w * h);
    for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) {
      out[i * h + j] = k === 1 ? data[j * w + (w - 1 - i)] : data[(h - 1 - j) * w + i];
    }
    return { w: h, h: w, data: out };
  }

  // _flatten: dark text on white from any line crop.
  function flatten(c) {
    const { w, h, data } = c;
    const k = Math.max(2, Math.floor(h / 6));
    const bg0 = new Uint8Array(w);
    const col = new Float64Array(2 * k);
    for (let x = 0; x < w; x++) {
      for (let i = 0; i < k; i++) { col[i] = data[i * w + x]; col[k + i] = data[(h - k + i) * w + x]; }
      bg0[x] = Math.trunc(median(col));
    }
    const win = Math.max(3, Math.min(h | 1, 255)), r = win >> 1;
    const bg = new Float32Array(w), hist = new Int32Array(256);
    for (let x = 0; x < w; x++) { // 1-D median along the line, replicated ends (cv2.medianBlur on a 3-row copy)
      hist.fill(0);
      for (let t = -r; t <= r; t++) hist[bg0[Math.min(w - 1, Math.max(0, x + t))]]++;
      let acc = 0, v = 0;
      for (; v < 256; v++) { acc += hist[v]; if (acc > r) break; }
      bg[x] = v;
    }
    const d = new Uint8Array(w * h), dh = new Float64Array(256);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = Math.abs(data[y * w + x] - bg[x]); d[y * w + x] = v; dh[v]++; }
    for (let i = 1; i < 256; i++) dh[i] += dh[i - 1];
    const target = 0.98 * dh[255];
    let q = 0; while (q < 256 && dh[q] < target) q++;
    const hi = Math.max(q, 24);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = Math.trunc(255 - Math.min(255, Math.max(0, d[i] * (255 / hi))));
    return { w, h, data: out };
  }

  // ---------------------------------------------------------------- Thai text
  const PUA = { 0xF700: 0x0E10, 0xF701: 0x0E34, 0xF702: 0x0E35, 0xF703: 0x0E36, 0xF704: 0x0E37, 0xF705: 0x0E48, 0xF706: 0x0E49,
    0xF707: 0x0E4A, 0xF708: 0x0E4B, 0xF709: 0x0E4C, 0xF70A: 0x0E48, 0xF70B: 0x0E49, 0xF70C: 0x0E4A, 0xF70D: 0x0E4B, 0xF70E: 0x0E4C,
    0xF70F: 0x0E0D, 0xF710: 0x0E31, 0xF711: 0x0E4D, 0xF712: 0x0E47, 0xF713: 0x0E48, 0xF714: 0x0E49, 0xF715: 0x0E4A, 0xF716: 0x0E4B,
    0xF717: 0x0E4C, 0xF718: 0x0E38, 0xF719: 0x0E39, 0xF71A: 0x0E3A };
  const VOWEL_MARKS = "ัิีึืฺุู็", TONE_MARKS = "่้๊๋์๎", NIKHAHIT = "ํ";
  const MARK_RUN = new RegExp("[" + VOWEL_MARKS + TONE_MARKS + NIKHAHIT + "]{2,}", "g");
  const SARA_AM = /([่-๋]?)ํ([่-๋]?)า/g;
  const markRank = (c) => (VOWEL_MARKS.includes(c) ? 0 : TONE_MARKS.includes(c) ? 1 : 2);

  function canonical(text) {
    let t = "";
    for (const ch of text || "") {
      const cp = ch.codePointAt(0);
      if (PUA[cp]) t += String.fromCodePoint(PUA[cp]);
      else if ("​‌‍⁠­﻿".includes(ch)) continue;
      else t += cp === 0xa0 ? " " : ch;
    }
    t = t.normalize("NFC");
    t = t.replace(MARK_RUN, (run) => {
      const s = [...run].map((c, i) => [c, i]).sort((a, b) => markRank(a[0]) - markRank(b[0]) || a[1] - b[1]).map((x) => x[0]);
      return s.filter((c, i) => i === 0 || s[i - 1] !== c).join("");
    });
    t = t.replace(SARA_AM, (_, a, b) => a + b + "ำ");
    t = t.replaceAll("เเ", "แ").replaceAll("ำำ", "ำ");
    t = t.replace(/\r\n?/g, "\n");
    return t.split("\n").map((l) => l.replace(/[ \t\f\v]+/g, " ").trim()).join("\n").trim();
  }

  const LONE_W = /(?<![A-Za-z])[Ww](?=\.?[ก-ฮเ-ไ])/g;
  const ZERO_IN_THAI = /(?<=[๐-๙])[Oo0]|[Oo0](?=[๐-๙])/g;
  const fixScripts = (t) => t.replace(LONE_W, "พ").replace(ZERO_IN_THAI, "๐");

  const isThai = (c) => c >= "฀" && c <= "๿";
  const isCons = (c) => c >= "ก" && c <= "ฮ";
  const MARKS = new Set("ัิีึืฺุู็่้๊๋์ํ๎");
  const LEADING = new Set("เแโใไ");
  function invalidShare(text) {
    let thai = 0, bad = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (!isThai(ch)) continue;
      thai++;
      const prev = i ? text[i - 1] : " ";
      if (MARKS.has(ch) && !(isCons(prev) || (MARKS.has(prev) && i >= 2 && isCons(text[i - 2])))) bad++;
      else if (LEADING.has(ch) && !(i + 1 < text.length && isCons(text[i + 1]))) bad++;
    }
    return thai ? bad / thai : 0;
  }

  // ---------------------------------------------------------------- layout
  function lineHeight(boxes) {
    const hs = boxes.map((b) => Math.max(dist(b[0], b[3]), 1));
    const lines = boxes.filter((b, i) => dist(b[0], b[1]) >= 2 * hs[i]).map((b) => Math.max(dist(b[0], b[3]), 1));
    return hs.length ? median(lines.length >= 3 ? lines : hs) : 1;
  }

  function pageSkew(boxes) {
    const a = [];
    for (const b of boxes) {
      const dx = b[1][0] - b[0][0], dy = b[1][1] - b[0][1];
      if (Math.hypot(dx, dy) >= 3 * Math.max(dist(b[0], b[3]), 1)) a.push((Math.atan2(dy, dx) * 180) / Math.PI);
    }
    return a.length ? median(a) : 0;
  }

  function gaps(iv, minGap) {
    iv = iv.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    let reach = iv[0][1];
    for (const [lo, hi] of iv.slice(1)) { if (lo - reach >= minGap) out.push([reach, lo]); reach = Math.max(reach, hi); }
    return out;
  }

  const DIGITS = new Set("0123456789๐๑๒๓๔๕๖๗๘๙");
  const ENUM = /^\s*\(?([0-9๐-๙]{1,4})\s*[.)]/;
  const enumOf = (t) => { const m = ENUM.exec(t); return m ? parseInt(m[1].replace(/[๐-๙]/g, (d) => d.charCodeAt(0) - 0x0e50), 10) : null; };

  function prose(col, ext, hmed, texts) {
    if (col.length < 12) return false;
    const widths = col.map((i) => ext[i][1] - ext[i][0]);
    const span = Math.max(...col.map((i) => ext[i][1])) - Math.min(...col.map((i) => ext[i][0]));
    if (median(widths) < 7 * hmed || mean(widths.map((w) => (w >= 0.75 * span ? 1 : 0))) < 0.5) return false;
    if (texts) {
      const chars = col.flatMap((i) => [...texts[i]].filter((c) => !/\s/.test(c)));
      if (chars.length && chars.filter((c) => DIGITS.has(c)).length > 0.3 * chars.length) return false;
    }
    return true;
  }
  function numberedAcross(lcol, rcol, ext, hmed, texts) {
    if (!texts) return false;
    let pairs = 0;
    for (const i of lcol) {
      const a = enumOf(texts[i]);
      if (a === null) continue;
      const cy = (ext[i][2] + ext[i][3]) / 2;
      if (rcol.some((j) => enumOf(texts[j]) === a + 1 && Math.abs((ext[j][2] + ext[j][3]) / 2 - cy) <= 0.5 * hmed)) pairs++;
    }
    return pairs >= 0.5 * Math.min(lcol.length, rcol.length);
  }
  function nextTo(side, ext, hmed, gutterOnRight) {
    if (!side.length) return side;
    const g = gaps(side.map((i) => [ext[i][0], ext[i][1]]), 0.8 * hmed);
    if (!g.length) return side;
    return gutterOnRight ? side.filter((i) => ext[i][0] >= g[g.length - 1][1]) : side.filter((i) => ext[i][1] <= g[0][0]);
  }
  function blocks(idx, ext, hmed, texts, depth = 0) {
    if (idx.length < 6 || depth > 12) return [idx];
    const cuts = [];
    for (const [g0, g1] of gaps(idx.map((i) => [ext[i][0], ext[i][1]]), 0.8 * hmed)) {
      const left = idx.filter((i) => ext[i][1] <= g0), right = idx.filter((i) => ext[i][0] >= g1);
      const lcol = nextTo(left, ext, hmed, true), rcol = nextTo(right, ext, hmed, false);
      if (prose(lcol, ext, hmed, texts) && prose(rcol, ext, hmed, texts) && !numberedAcross(lcol, rcol, ext, hmed, texts)) {
        cuts.push([g1 - g0, left, right]);
      }
    }
    if (cuts.length) {
      const [, left, right] = cuts.reduce((a, b) => (b[0] > a[0] ? b : a));
      return blocks(left, ext, hmed, texts, depth + 1).concat(blocks(right, ext, hmed, texts, depth + 1));
    }
    const hg = gaps(idx.map((i) => [ext[i][2], ext[i][3]]), 0.8 * hmed);
    if (!hg.length) return [idx];
    const [g0, g1] = hg.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    const top = idx.filter((i) => ext[i][3] <= g0), bottom = idx.filter((i) => ext[i][2] >= g1);
    return blocks(top, ext, hmed, texts, depth + 1).concat(blocks(bottom, ext, hmed, texts, depth + 1));
  }

  function readingOrder(boxes, angle, texts) {
    if (!boxes.length) return [];
    const a = (-angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const ext = boxes.map((b) => {
      const p = b.map(([x, y]) => [c * x - s * y, s * x + c * y]);
      return [Math.min(...xs(p)), Math.max(...xs(p)), Math.min(...ys(p)), Math.max(...ys(p))];
    });
    const hmed = lineHeight(boxes);
    const idx = boxes.map((_, i) => i);
    const blks = blocks(idx, ext, hmed, texts);
    const cy = ext.map((e) => (e[2] + e[3]) / 2), rx = ext.map((e) => (e[0] + e[1]) / 2);
    const hs = boxes.map((b) => Math.max(dist(b[0], b[3]), 1));
    const tol = 0.5 * hmed;
    const rows = [];
    for (const blk of blks) {
      let full = blk.filter((i) => hs[i] >= 0.6 * hmed);
      if (!full.length) full = blk.slice();
      const fs = new Set(full);
      const small = blk.filter((i) => !fs.has(i));
      const brows = [];
      for (const i of full.slice().sort((p, q) => cy[p] - cy[q])) {
        if (brows.length && Math.abs(cy[i] - mean(brows[brows.length - 1].map((j) => cy[j]))) <= tol) brows[brows.length - 1].push(i);
        else brows.push([i]);
      }
      const centre = brows.map((r) => mean(r.map((j) => cy[j])));
      for (const i of small) {
        const d = centre.map((cc) => Math.abs(cy[i] - cc));
        const m = d.length ? Math.min(...d) : Infinity;
        if (d.length && m <= tol + 0.5 * hs[i]) brows[d.indexOf(m)].push(i);
        else { brows.push([i]); centre.push(cy[i]); }
      }
      const order = brows.map((_, r) => r).sort((p, q) => centre[p] - centre[q]);
      for (const r of order) rows.push(brows[r].slice().sort((p, q) => rx[p] - rx[q]));
    }
    return rows;
  }

  function fragments(boxes, rec) {
    const out = new Set();
    if (boxes.length < 3) return out;
    const hs = boxes.map((b) => dist(b[0], b[3]));
    const hmed = lineHeight(boxes);
    boxes.forEach((b, i) => {
      if (hs[i] >= 0.35 * hmed || (rec[i] ? rec[i][0] : "").replaceAll(" ", "").length > 3) return;
      const x0 = Math.min(...xs(b)), x1 = Math.max(...xs(b)), y0 = Math.min(...ys(b)), y1 = Math.max(...ys(b));
      for (let j = 0; j < boxes.length; j++) {
        const c = boxes[j];
        if (j === i || hs[j] < 0.6 * hmed) continue;
        if (Math.min(...xs(c)) <= x1 && x0 <= Math.max(...xs(c)) &&
            Math.min(Math.abs(y0 - Math.max(...ys(c))), Math.abs(Math.min(...ys(c)) - y1)) <= 0.5 * hmed) { out.add(i); break; }
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- engine
  class LineOCR {
    // ort: the onnxruntime-web module; files: { det, rec } ArrayBuffers; dict: rec_dict.txt text
    static async create(ort, files, dict, opts = {}) {
      const so = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
      const o = new LineOCR();
      o.ort = ort;
      o.det = await ort.InferenceSession.create(files.det, so);
      o.rec = await ort.InferenceSession.create(files.rec, so);
      o.chars = [""].concat(dict.split("\n").filter((c) => c), [" "]);
      o.timing = { det: 0, rec: 0, post: 0 };
      o.opts = opts;
      return o;
    }

    async detect(img) {
      const H0 = img.height, W0 = img.width;
      const pad = Math.max(8, Math.trunc(0.05 * Math.min(H0, W0)));
      const w = W0 + 2 * pad, h = H0 + 2 * pad;
      const s = Math.min(DET.limit / Math.max(h, w), 4);
      const rh = Math.max(32, Math.round((h * s) / 32) * 32), rw = Math.max(32, Math.round((w * s) / 32) * 32);
      // padded RGBA view, resized per channel
      const padded = new Uint8ClampedArray(w * h * 4).fill(255);
      for (let y = 0; y < H0; y++) padded.set(img.data.subarray(y * W0 * 4, (y + 1) * W0 * 4), ((y + pad) * w + pad) * 4);
      const x = new Float32Array(3 * rh * rw);
      const plane = new Float32Array(rh * rw);
      [2, 1, 0].forEach((srcCh, c) => { // BGR order
        resizeLinear(padded, w, h, rw, rh, 4, srcCh, plane);
        for (let i = 0; i < plane.length; i++) {
          const v = Math.min(255, Math.max(0, Math.round(plane[i]))) / 255; // cv2 resizes uint8
          x[c * plane.length + i] = (v - DET_MEAN[c]) / DET_STD[c];
        }
      });
      const t = performance.now();
      const res = await this.det.run({ [this.det.inputNames[0]]: new this.ort.Tensor("float32", x, [1, 3, rh, rw]) });
      this.timing.det += performance.now() - t;
      const prob = res[this.det.outputNames[0]].data; // [1,1,rh,rw]
      const t2 = performance.now();
      const sx = w / rw, sy = h / rh;
      // connected components of prob > thresh (8-connected) stand in for cv2.findContours(RETR_LIST)
      const lab = new Int32Array(rw * rh), stack = new Int32Array(rw * rh);
      const boxes = [];
      let n = 0;
      for (let p0 = 0; p0 < lab.length && n < DET.maxCandidates; p0++) {
        if (lab[p0] || prob[p0] <= DET.thresh) continue;
        n++;
        let sp = 0; stack[sp++] = p0; lab[p0] = n;
        const pts = [];
        while (sp) {
          const p = stack[--sp], px = p % rw, py = (p - px) / rw;
          pts.push([px, py]);
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const qx = px + dx, qy = py + dy;
            if (qx < 0 || qy < 0 || qx >= rw || qy >= rh) continue;
            const q = qy * rw + qx;
            if (!lab[q] && prob[q] > DET.thresh) { lab[q] = n; stack[sp++] = q; }
          }
        }
        let [box, side] = minAreaRect(pts);
        if (side < DET.minSize || boxScore(prob, rw, rh, box) < DET.boxThresh) continue;
        const big = unclipRect(box, DET.unclip);
        if (!big) continue;
        [box, side] = big;
        if (side < DET.minSize + 2) continue;
        box = box.map(([bx, by]) => [Math.min(W0 - 1, Math.max(0, bx * sx - pad)), Math.min(H0 - 1, Math.max(0, by * sy - pad))]);
        if (Math.max(...xs(box)) - Math.min(...xs(box)) >= 2 && Math.max(...ys(box)) - Math.min(...ys(box)) >= 2) boxes.push(box);
      }
      this.timing.post += performance.now() - t2;
      return boxes;
    }

    async recognize(crops) { // gray crops -> [text, conf]
      const H = REC.height;
      const prepped = crops.map((c) => {
        const rw = Math.max(1, Math.ceil((H * c.w) / Math.max(c.h, 1)));
        return flatten({ w: rw, h: H, data: u8(resizeLinear(c.data, c.w, c.h, rw, H)) });
      });
      const ratios = prepped.map((c) => c.w / Math.max(c.h, 1));
      const out = new Array(crops.length).fill(null).map(() => ["", 0]);
      const order = ratios.map((_, i) => i).sort((a, b) => ratios[a] - ratios[b]);
      for (let b = 0; b < order.length; b += REC.batch) {
        const idx = order.slice(b, b + REC.batch);
        const W = Math.min(REC.maxW, Math.max(16, Math.ceil(H * Math.max(...idx.map((i) => ratios[i])))));
        const batch = new Float32Array(idx.length * 3 * H * W);
        idx.forEach((i, nIdx) => {
          const c = prepped[i], rw = Math.min(W, c.w);
          for (let ch = 0; ch < 3; ch++) {
            const base = (nIdx * 3 + ch) * H * W;
            for (let y = 0; y < H; y++) for (let x = 0; x < rw; x++) batch[base + y * W + x] = (c.data[y * c.w + x] / 255 - 0.5) / 0.5;
          }
        });
        const t = performance.now();
        const res = await this.rec.run({ [this.rec.inputNames[0]]: new this.ort.Tensor("float32", batch, [idx.length, 3, H, W]) });
        this.timing.rec += performance.now() - t;
        const p = res[this.rec.outputNames[0]], [, T, C] = p.dims, d = p.data;
        idx.forEach((i, nIdx) => {
          let text = "", sum = 0, cnt = 0, prev = -1;
          for (let t2 = 0; t2 < T; t2++) {
            let best = 0, bv = -1;
            const o = (nIdx * T + t2) * C;
            for (let k = 0; k < C; k++) if (d[o + k] > bv) { bv = d[o + k]; best = k; }
            if (best !== prev && best !== 0) { text += best < this.chars.length ? this.chars[best] : ""; sum += bv; cnt++; }
            prev = best;
          }
          out[i] = [text, cnt ? sum / cnt : 0];
        });
      }
      return out;
    }

    async readBoxes(g, boxes) {
      const raw = boxes.map((b) => cropLine(g, b));
      const tall = raw.map((c, n) => (c.h >= 1.5 * c.w ? n : -1)).filter((n) => n >= 0);
      const res = await this.recognize(raw.concat([1, -1].flatMap((k) => tall.map((n) => rot90(raw[n], k)))));
      const out = res.slice(0, raw.length);
      tall.forEach((n, j) => {
        for (const alt of [res[raw.length + j], res[raw.length + tall.length + j]]) if (alt[1] > out[n][1]) out[n] = alt;
      });
      return out;
    }

    splitOne(g, b) {
      const ratio = DET.splitGap;
      if (!ratio) return [b];
      const c = cropLine(g, b), { w, h } = c;
      if (w < 4 * h || h < 4) return [b];
      const f = flatten(c);
      const ink = new Uint8Array(w);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (f.data[y * w + x] < 128) ink[x] = 1;
      const segs = [];
      let start = null, blank = 0;
      for (let x = 0; x < w; x++) {
        if (ink[x]) {
          if (start === null) start = x;
          else if (blank >= ratio * h) { segs.push([start, x - blank]); start = x; }
          blank = 0;
        } else if (start !== null) blank++;
      }
      if (start !== null) segs.push([start, w - blank]);
      if (!segs.length || (segs.length === 1 && segs[0][0] < ratio * h && w - segs[0][1] < ratio * h)) return [b];
      const top = [b[1][0] - b[0][0], b[1][1] - b[0][1]], bot = [b[2][0] - b[3][0], b[2][1] - b[3][1]];
      const pad = 0.15 * h;
      return segs.map(([x0, x1]) => {
        const t0 = Math.max(0, (x0 - pad) / w), t1 = Math.min(1, (x1 + pad) / w);
        return [[b[0][0] + t0 * top[0], b[0][1] + t0 * top[1]], [b[0][0] + t1 * top[0], b[0][1] + t1 * top[1]],
          [b[3][0] + t1 * bot[0], b[3][1] + t1 * bot[1]], [b[3][0] + t0 * bot[0], b[3][1] + t0 * bot[1]]];
      });
    }

    async page(g, boxes) {
      const groups = boxes.map((b) => this.splitOne(g, b));
      const changed = groups.map((gr, i) => gr.length > 1 || gr[0] !== boxes[i]);
      const pieces = groups.flat();
      const whole = boxes.filter((_, i) => changed[i]);
      const res = await this.readBoxes(g, pieces.concat(whole));
      const final = [], out = [];
      let k = 0, e = pieces.length;
      groups.forEach((gr, i) => {
        const r = res.slice(k, k + gr.length);
        k += gr.length;
        if (changed[i]) {
          const alt = res[e++];
          const nPieces = r.reduce((s, x) => s + x[0].replaceAll(" ", "").length, 0);
          if (Math.min(...r.map((x) => x[1])) < REC.dropBelow || nPieces < 0.9 * alt[0].replaceAll(" ", "").length) {
            final.push(boxes[i]); out.push(alt); return;
          }
        }
        final.push(...gr); out.push(...r);
      });
      const angle = pageSkew(final);
      const rows = readingOrder(final, angle, out.map((x) => x[0]));
      return { rows, angle, rec: out, boxes: final };
    }

    // img: { width, height, data: RGBA } (canvas ImageData)
    async read(img) {
      this.timing = { det: 0, rec: 0, post: 0 };
      const t0 = performance.now();
      const boxes = await this.detect(img);
      const g = toGray(img);
      const pg = await this.page(g, boxes);
      const frag = fragments(pg.boxes, pg.rec);
      const lines = [], rowTexts = [], dropped = [];
      pg.rows.forEach((r, ri) => {
        const parts = [];
        for (const i of r) {
          if (frag.has(i)) continue;
          let [text, conf] = pg.rec[i];
          text = fixScripts(canonical(text));
          if (!text || conf < REC.dropBelow || text.replaceAll(" ", "").length < REC.minChars ||
              (conf < REC.junkBelow && invalidShare(text) > REC.junkInvalid)) {
            if (text) dropped.push({ text, confidence: conf, box: pg.boxes[i] }); // chapter numbers, page numbers
            continue;
          }
          parts.push(text);
          lines.push({ text, confidence: conf, row: ri, box: pg.boxes[i] });
        }
        if (parts.length) rowTexts.push(parts.join(" "));
      });
      this.timing.total = performance.now() - t0;
      return { text: rowTexts.join("\n"), lines, dropped, timing: this.timing };
    }
  }

  // ---------------------------------------------------------------- layout and EPUB

  const HEADING = /^\s*((?:บทที่|ตอนที่|ตอน|บท|chapter|part|ภาค)\s*[0-9๐-๙]+.{0,60})$/i;
  const NUMBER = /^[0-9๐-๙]{1,3}$/;
  const MAX_RENDER_PIXELS = 16e6;
  const MAX_FILE_CHARS = 60000; // split long chapters: the reader lays out one XHTML file at a time

  const pct = (a, q) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
  const lmedian = (a) => pct(a, 0.5);
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const ext = (b) => ({ x0: Math.min(...b.map((p) => p[0])), x1: Math.max(...b.map((p) => p[0])), y0: Math.min(...b.map((p) => p[1])), y1: Math.max(...b.map((p) => p[1])) });

  async function renderPage(page, dpi) {
    let scale = dpi / 72, vp = page.getViewport({ scale });
    if (vp.width * vp.height > MAX_RENDER_PIXELS) { scale *= Math.sqrt(MAX_RENDER_PIXELS / (vp.width * vp.height)); vp = page.getViewport({ scale }); }
    const cv = new OffscreenCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const cx = cv.getContext("2d", { willReadFrequently: true });
    cx.fillStyle = "#fff";
    cx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: cx, viewport: vp }).promise;
    return cv;
  }

  // A picture page for the e-reader: grey JPEG, at most 960 px tall.
  async function pictureJpeg(cv) {
    const s = Math.min(1, 960 / cv.height), w = Math.round(cv.width * s), h = Math.round(cv.height * s);
    const out = new OffscreenCanvas(w, h), cx = out.getContext("2d");
    cx.filter = "grayscale(1)";
    cx.drawImage(cv, 0, 0, w, h);
    return new Uint8Array(await (await out.convertToBlob({ type: "image/jpeg", quality: 0.8 })).arrayBuffer());
  }

  // ---------------------------------------------------------------- layout

  // Edit distance at most a quarter of the longer string: the same running header read by OCR on two pages
  // ("E-book]" / "fE-book]", "hotmail.com" / "hotmailcom") still matches.
  function similar(a, b) {
    if (!a || !b || Math.abs(a.length - b.length) > 0.25 * Math.max(a.length, b.length)) return false;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1])));
      prev = cur;
    }
    return prev[b.length] <= 0.25 * Math.max(a.length, b.length);
  }

  function headerKeys(pages) {
    // Lines in the top/bottom 10 % whose text (digits aside) repeats on many pages, give or take a few misread
    // characters: running header/footer.
    const keyOf = (t) => t.replace(/[0-9๐-๙\s\W_]/g, "").toLowerCase();
    const bandOf = (l, p) => { const e = ext(l.box); return e.y1 < 0.1 * p.h ? "t" : e.y0 > 0.9 * p.h ? "b" : null; };
    const perPage = pages.map((p) => p.lines.map((l) => [bandOf(l, p), keyOf(l.text)]).filter(([b, k]) => b && k));
    const least = Math.max(3, 0.3 * pages.filter((p) => p.lines.length).length);
    const known = new Map();
    const repeated = (b, k) => {
      if (!known.has(b + k)) known.set(b + k, perPage.filter((c) => c.some(([cb, ck]) => cb === b && similar(k, ck))).length >= least);
      return known.get(b + k);
    };
    return { drop: (l, p) => {
      const b = bandOf(l, p);
      if (!b) return false;
      if (NUMBER.test(l.text.replace(/\s/g, ""))) return true; // page number
      const k = keyOf(l.text);
      return !!k && repeated(b, k);
    } };
  }

  function layout(pages) {
    const hdr = headerKeys(pages);
    const allH = pages.flatMap((p) => p.lines.map((l) => { const e = ext(l.box); return e.y1 - e.y0; }));
    const lineH = lmedian(allH) || 40;
    // rows per page (OCR row index), header/footer dropped
    for (const p of pages) {
      const rows = new Map();
      for (const l of p.lines) {
        if (hdr.drop(l, p)) continue;
        const e = ext(l.box);
        const r = rows.get(l.row) || { parts: [], x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
        r.parts.push([e.x0, l.text]);
        r.x0 = Math.min(r.x0, e.x0); r.x1 = Math.max(r.x1, e.x1); r.y0 = Math.min(r.y0, e.y0); r.y1 = Math.max(r.y1, e.y1);
        rows.set(l.row, r);
      }
      p.rows = [...rows.values()].map((r) => ({ ...r, text: r.parts.sort((a, b) => a[0] - b[0]).map((x) => x[1]).join(" ") }));
    }
    const wide = pages.flatMap((p) => p.rows.filter((r) => r.x1 - r.x0 > 0.5 * p.w));
    const L = pct(wide.map((r) => r.x0), 0.1), R = pct(wide.map((r) => r.x1), 0.9), mid = (L + R) / 2;
    const deltas = pages.flatMap((p) => p.rows.slice(1).map((r, i) => r.y0 - p.rows[i].y0)).filter((d) => d > 0 && d < 3 * lineH);
    const pitch = lmedian(deltas) || 1.4 * lineH;
    const centred = (r) => r.x0 > L + 2 * lineH && r.x1 < R - 2 * lineH && Math.abs((r.x0 + r.x1) / 2 - mid) < 1.5 * lineH;

    // Chapter starts. A big, centred, short line near the top ("1", "บทที่ 3") read by OCR, kept or dropped
    // by the line filter; or a page whose text starts well below the usual top with a lone mark centred
    // above it (the detector misses isolated digits: p.mark, read by markProbe). A page that starts low
    // with nothing readable above still opens a chapter, numbered in order.
    // where the page's text starts: its first row, past a short scrap in the top band (a page number the OCR
    // misread, so the header filter kept it)
    const bodyTop = (p) => {
      const r = p.rows.find((q) => !(q.y1 < 0.1 * p.h && q.text.replace(/\s/g, "").length <= 4));
      return r ? r.y0 : null;
    };
    const tops = pages.filter((p) => p.rows.length > 3).map(bodyTop).filter((t) => t !== null);
    const usualTop = pct(tops, 0.25); // most pages start at the top; chapter pages are the few that start low
    const title = (t) => (NUMBER.test(t.replace(/\s/g, "")) ? `บทที่ ${t.replace(/\s/g, "")}` : t);
    let counter = 0;
    for (const p of pages) {
      p.chapter = null;
      if (p.picture) continue;
      for (const l of p.lines.concat(p.dropped)) {
        const t = l.text.trim(), e = ext(l.box);
        if (!(NUMBER.test(t.replace(/\s/g, "")) || HEADING.test(t))) continue;
        if (e.y1 - e.y0 < 1.15 * lineH || e.y0 > 0.35 * p.h || Math.abs((e.x0 + e.x1) / 2 - mid) > 0.08 * (R - L)) continue;
        p.chapter = { title: title(t) };
        p.rows = p.rows.filter((r) => !(r.y0 >= e.y0 - lineH / 2 && r.y1 <= e.y1 + lineH / 2));
        break;
      }
      const top = bodyTop(p), low = top !== null && top > usualTop + 1.8 * pitch;
      if (!p.chapter && low) {
        const t = (p.mark || "").trim();
        p.chapter = { title: NUMBER.test(t.replace(/\s/g, "")) || HEADING.test(t) ? title(t) : `บทที่ ${counter + 1}` };
      }
      if (p.chapter) {
        // A number that goes backwards is a misread ("11" as "1"): the chapters run in order.
        const m = /([0-9๐-๙]+)/.exec(p.chapter.title);
        const n = m ? parseInt(m[1].replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50)), 10) : null;
        if (n !== null && n <= counter) p.chapter.title = p.chapter.title.replace(m[1], String(counter + 1));
        counter = n !== null && n > counter ? n : counter + 1;
      }
    }

    // blocks in reading order, paragraphs carried across pages
    const chapters = [];
    let ch = null, para = null, prev = null;
    const flush = () => { if (para) { ch.blocks.push(para); para = null; } };
    const open = (title) => { flush(); ch = { title, blocks: [] }; chapters.push(ch); prev = null; };
    for (const p of pages) {
      if (p.chapter) open(p.chapter.title);
      if (!ch) open(p.picture ? "ปก" : "เริ่มต้น");
      if (p.picture) { flush(); ch.blocks.push({ kind: "img", page: p.index }); prev = null; continue; }
      p.rows.forEach((r, i) => {
        const samePage = i > 0;
        const indent = r.x0 - L > 1.2 * lineH;
        const gap = samePage && r.y0 - p.rows[i - 1].y0 > 1.8 * pitch;
        const short = prev && prev.x1 < R - 3 * lineH;
        if (!para || indent || gap || short || centred(r) || (prev && centred(prev))) {
          flush();
          para = { kind: centred(r) ? "center" : "p", text: r.text };
        } else {
          const a = para.text.at(-1), b = r.text[0];
          para.text += isThai(a) && isThai(b) ? "" : " ";
          para.text += r.text;
        }
        prev = r;
      });
    }
    flush();
    return { chapters, stats: { lineH, pitch, L, R } };
  }

  // The lone mark centred above a page's text (a chapter number the detector skipped): the dark ink in the
  // middle third of the page between the top 4 % and the first wide line, read by the recognizer alone.
  async function markProbe(ocr, img, lines) {
    const { width: w, height: h, data } = img;
    const wideTops = lines.map((l) => ext(l.box)).filter((e) => e.x1 - e.x0 > 0.3 * w).map((e) => e.y0);
    if (!wideTops.length) return null;
    const y0 = Math.round(0.04 * h), y1 = Math.round(Math.min(...wideTops)) - 8, x0 = Math.round(w / 3), x1 = Math.round((2 * w) / 3);
    if (y1 - y0 < 20) return null;
    let bx0 = Infinity, bx1 = -1, by0 = Infinity, by1 = -1;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const j = (y * w + x) * 4;
      if (0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2] < 90) {
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
    }
    if (bx1 < 0 || by1 - by0 < 15 || by1 - by0 > 250 || bx1 - bx0 > w / 4) return null;
    const pad = Math.round(0.4 * (by1 - by0));
    const cx0 = Math.max(0, bx0 - pad), cx1 = Math.min(w, bx1 + pad + 1), cy0 = Math.max(0, by0 - pad), cy1 = Math.min(h, by1 + pad + 1);
    const cw = cx1 - cx0, chh = cy1 - cy0, g = new Uint8Array(cw * chh);
    for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
      const j = ((y + cy0) * w + x + cx0) * 4;
      g[y * cw + x] = Math.round(0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2]);
    }
    const [[text, conf]] = await ocr.recognize([{ w: cw, h: chh, data: g }]);
    return conf >= 0.6 ? text : null;
  }

  // ---------------------------------------------------------------- EPUB (zip)

  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (d) => { let c = 0xffffffff; for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const deflate = async (d) => new Uint8Array(await new Response(new Blob([d]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());

  async function zip(entries) { // [name, Uint8Array|string, store?]
    const enc = new TextEncoder(), parts = [], central = [];
    let off = 0;
    for (const [name, raw, store] of entries) {
      const data = typeof raw === "string" ? enc.encode(raw) : raw, nm = enc.encode(name);
      const body = store ? data : await deflate(data), crc = crc32(data), method = store ? 0 : 8;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, body.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nm.length, true);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, method, true); ch.setUint32(16, crc, true); ch.setUint32(20, body.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
      parts.push(new Uint8Array(lh.buffer), nm, body);
      central.push(new Uint8Array(ch.buffer), nm);
      off += 30 + nm.length + body.length;
    }
    const size = central.reduce((s, c) => s + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, size, true); end.setUint32(16, off, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/epub+zip" });
  }

  const CSS = `body { margin: 0 0.4em; line-height: 1.5; }
  p { margin: 0; text-indent: 1.5em; text-align: justify; }
  p.c { text-indent: 0; text-align: center; margin: 0.6em 0; }
  h1 { font-size: 1.4em; text-align: center; margin: 1em 0; }
  div.img { text-align: center; margin: 0.5em 0; } div.img img { max-width: 100%; max-height: 95vh; }`;

  const xhtml = (title, body) => `<?xml version="1.0" encoding="utf-8"?>
  <!DOCTYPE html>
  <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="th" lang="th">
  <head><meta charset="utf-8"/><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="../style.css"/></head>
  <body>
  ${body}
  </body>
  </html>`;

  async function buildEpub({ title, author = "", chapters, images, cover }) {
    const id = "urn:uuid:" + crypto.randomUUID();
    const files = [], manifest = [], spine = [], nav = [];
    chapters.forEach((ch, ci) => {
      const chunks = [[]];
      let size = 0;
      for (const b of ch.blocks) {
        const len = b.text ? b.text.length : 200;
        if (size + len > MAX_FILE_CHARS && chunks.at(-1).length) { chunks.push([]); size = 0; }
        chunks.at(-1).push(b); size += len;
      }
      chunks.forEach((blocks, k) => {
        const name = `text/c${String(ci + 1).padStart(3, "0")}${k ? "_" + k : ""}.xhtml`;
        const pictures = ch.blocks.every((x) => x.kind === "img"); // a cover: the picture alone on its screen
        const body = (k || pictures ? "" : `<h1>${esc(ch.title)}</h1>\n`) + blocks.map((b) =>
          b.kind === "img" ? `<div class="img"><img src="../images/p${String(b.page).padStart(4, "0")}.jpg" alt=""/></div>`
            : b.kind === "center" ? `<p class="c">${esc(b.text)}</p>` : `<p>${esc(b.text)}</p>`).join("\n");
        files.push([`OEBPS/${name}`, xhtml(ch.title, body)]);
        manifest.push(`<item id="c${ci}_${k}" href="${name}" media-type="application/xhtml+xml"/>`);
        spine.push(`<itemref idref="c${ci}_${k}"/>`);
        if (!k) nav.push([ch.title, name]);
      });
    });
    for (const [page, jpg] of images) {
      const name = `images/p${String(page).padStart(4, "0")}.jpg`;
      files.push([`OEBPS/${name}`, jpg, true]);
      manifest.push(`<item id="i${page}" href="${name}" media-type="image/jpeg"${page === cover ? ' properties="cover-image"' : ""}/>`);
    }
    const opf = `<?xml version="1.0" encoding="utf-8"?>
  <package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="th">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:identifier id="bookid">${id}</dc:identifier><dc:title>${esc(title)}</dc:title><dc:language>th</dc:language>
  ${author ? `<dc:creator>${esc(author)}</dc:creator>` : ""}<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</meta>
  ${cover != null ? `<meta name="cover" content="i${cover}"/>` : ""}
  </metadata>
  <manifest>
  <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
  <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  <item id="css" href="style.css" media-type="text/css"/>
  ${manifest.join("\n")}
  </manifest>
  <spine toc="ncx">
  ${spine.join("\n")}
  </spine>
  </package>`;
    const navX = `<?xml version="1.0" encoding="utf-8"?>
  <!DOCTYPE html>
  <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="th" lang="th">
  <head><meta charset="utf-8"/><title>สารบัญ</title></head>
  <body><nav epub:type="toc" id="toc"><h1>สารบัญ</h1><ol>
  ${nav.map(([t, h]) => `<li><a href="${h}">${esc(t)}</a></li>`).join("\n")}
  </ol></nav></body></html>`;
    const ncx = `<?xml version="1.0" encoding="utf-8"?>
  <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="th">
  <head><meta name="dtb:uid" content="${id}"/></head>
  <docTitle><text>${esc(title)}</text></docTitle>
  <navMap>
  ${nav.map(([t, h], i) => `<navPoint id="n${i + 1}" playOrder="${i + 1}"><navLabel><text>${esc(t)}</text></navLabel><content src="${h}"/></navPoint>`).join("\n")}
  </navMap>
  </ncx>`;
    return zip([
      ["mimetype", "application/epub+zip", true],
      ["META-INF/container.xml", `<?xml version="1.0" encoding="utf-8"?>
  <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
  </container>`],
      ["OEBPS/content.opf", opf], ["OEBPS/nav.xhtml", navX], ["OEBPS/toc.ncx", ncx], ["OEBPS/style.css", CSS],
      ...files,
    ]);
  }


  // ---------------------------------------------------------------- the PDF's own text

  // A clean text layer: enough text, Thai spelled validly, no legacy-encoding garbage (old Thai fonts map
  // their glyphs onto Latin-1 letters) and no replacement characters.
  function cleanText(t) {
    const s = t.replace(/\s/g, '');
    if (s.length < 40) return false;
    let latin1 = 0, bad = 0;
    for (const c of s) { if (c >= '\u0080' && c <= 'ÿ') latin1++; if (c === '�') bad++; }
    return latin1 < 0.05 * s.length && bad < 0.01 * s.length && invalidShare(t) < 0.03;
  }

  // Text items -> lines in the same shape as LineOCR's (boxes in pixels at `scale`), one row each.
  async function textLines(page, pdfjs, scale) {
    const vp = page.getViewport({ scale });
    const tc = await page.getTextContent();
    const items = [];
    for (const it of tc.items) {
      if (!it.str) continue;  // whitespace-only items are the spaces between words: kept
      const t = pdfjs.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(t[2], t[3]);
      if (!fh || Math.abs(t[1]) > 0.01 * Math.abs(t[0])) continue;  // rotated text: leave it to the picture
      items.push({ str: it.str, x0: t[4], x1: t[4] + it.width * scale, y: t[5], fh });
    }
    items.sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const groups = [];
    for (const it of items) {
      const g = groups.find((x) => Math.abs(x.y - it.y) < 0.5 * Math.min(x.fh, it.fh));
      if (g) g.items.push(it); else groups.push({ y: it.y, fh: it.fh, items: [it] });
    }
    groups.sort((a, b) => a.y - b.y);
    const lines = [];
    groups.forEach((g, row) => {
      g.items.sort((a, b) => a.x0 - b.x0);
      let text = '', end = -Infinity;
      for (const it of g.items) {
        if (text && it.x0 - end > 0.3 * g.fh && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
        text += it.str;
        end = Math.max(end, it.x1);
      }
      text = fixScripts(canonical(text));
      const ink = g.items.filter((i) => i.str.trim());
      if (!text || !ink.length) return;
      const fh = Math.max(...ink.map((i) => i.fh)), x0 = ink[0].x0;
      end = Math.max(...ink.map((i) => i.x1));
      const box = [[x0, g.y - fh], [end, g.y - fh], [end, g.y + 0.25 * fh], [x0, g.y + 0.25 * fh]];
      lines.push({ text, confidence: 1, row, box });
    });
    return { lines, text: lines.map((l) => l.text).join('\n'), w: Math.ceil(vp.width), h: Math.ceil(vp.height) };
  }

  // ---------------------------------------------------------------- convert

  // opts: text "auto" | "ocr" (auto = the PDF's own text where it is clean), title, author, onStatus(text).
  // onProgress(pdfPage, pdfPages, info {ocr, text}); shouldStop() aborts. Returns { name, blob, chapters }.
  async function convert(file, opts = {}, onProgress = null, shouldStop = null) {
    const o = { text: 'auto', dpi: 200, ...opts };
    if (!window.PdfXtc) throw new Error('pdf.js loader did not load (/js/pdfxtc.js)');
    const pdfjs = await window.PdfXtc.loadPdfjs({ onStatus: o.onStatus });
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const scale = o.dpi / 72;
    const pages = [], images = new Map(), count = { ocr: 0, text: 0 };
    let ocr = null;
    try {
      const n = pdf.numPages;
      for (let i = 1; i <= n; i++) {
        if (shouldStop && shouldStop()) throw new Error('Cancelled');
        const page = await pdf.getPage(i);
        let rec = null;
        if (o.text !== 'ocr') {
          const tl = await textLines(page, pdfjs, scale);
          if (tl.lines.length >= 3 && cleanText(tl.text)) {
            rec = { index: i, w: tl.w, h: tl.h, lines: tl.lines, dropped: [], picture: false };
            count.text++;
          }
        }
        if (!rec) {
          const cv = await renderPage(page, o.dpi);
          if (!ocr) ocr = await loadOcr({ onStatus: o.onStatus });
          const img = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height);
          const r = await ocr.read(img);
          rec = { index: i, w: cv.width, h: cv.height, lines: r.lines, dropped: r.dropped, picture: r.lines.length < 3 };
          if (!rec.picture) rec.mark = await markProbe(ocr, img, r.lines);
          else images.set(i, await pictureJpeg(cv));
          count.ocr++;
          cv.width = cv.height = 0;
        }
        pages.push(rec);
        page.cleanup();
        if (onProgress) onProgress(i, n, { ...count });
      }
    } finally {
      pdf.destroy();
    }
    const { chapters } = layout(pages);
    const cover = pages[0] && pages[0].picture ? pages[0].index : null;
    const stem = file.name.replace(/\.pdf$/i, '');
    const blob = await buildEpub({ title: o.title || stem, author: o.author, chapters, images, cover });
    return { name: stem + '.epub', blob, chapters: chapters.map((c) => c.title), pages: count };
  }

  window.PdfEpub = { convert, loadOcr, ORT_VERSION, MODEL_REV };
})();
