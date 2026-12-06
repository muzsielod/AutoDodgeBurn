"use strict";
/*
 * Auto Dodge & Burn - core algorithm.
 *
 * Pure JavaScript with no Photoshop dependency, so the same file runs inside the
 * UXP plugin and under Node (that is how it is tested).
 *
 * What it automates (the manual technique with two gray Soft Light layers):
 *   1. take the luminance with pores/hair strands removed (a light blur),
 *   2. work out what the tone *should* be if the skin were even: the local average of the
 *      flat parts of the skin only (steep edges - eyes, lips, brows, hairline - are left out
 *      of the average, so they cannot cause halos),
 *   3. where the real tone is darker than that -> dodge (lighten), where brighter -> burn (darken);
 *      big deviations are treated as real features and left alone,
 *   4. return signed, low-frequency luminance corrections for native-resolution rendering.
 * The Photoshop writer reintroduces the source image's fine luminance detail when building layers.
 */

const DEFAULTS = Object.freeze({
  strength: 65,       // 0..100  how far to pull the tones toward the evened-out target
  dodge: 100,         // 0..100  scale of the lightening part
  burn: 100,          // 0..100  scale of the darkening part
  volume: 30,         // 0..100  size of the unevenness to fix, relative to the subject
  protect: 50,        // 0..100  higher = keeps more real structure (gentler)
  skin: true,         // limit the effect to skin-colored areas
  skinTolerance: 50   // 0..100  how permissive the skin detection is
});

const FINE_FRACTION = 0.0012;   // "texture" scale, as a fraction of the long side
const SMOOTH_FRACTION = 0.004;  // final softening of the correction map, fraction of the long side

/* ---------- small helpers ---------- */

function smoothstep(e0, e1, x) {
  if (e1 === e0) return x < e0 ? 0 : 1;
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

/* ---------- blurs (cost does not depend on the radius) ---------- */

function boxBlurH(src, dst, w, h, r) {
  if (r <= 0) { dst.set(src); return; }
  const inv = 1 / (2 * r + 1);
  const last = w - 1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    const first = src[o];
    const lastV = src[o + last];
    let acc = first * r;                        // indices -r..-1 replicate the first pixel
    for (let i = 0; i <= r; i++) acc += src[o + (i > last ? last : i)];
    for (let x = 0; x < w; x++) {
      dst[o + x] = acc * inv;
      const iOut = x - r;
      const iIn = x + r + 1;
      acc += (iIn > last ? lastV : src[o + iIn]) - (iOut < 0 ? first : src[o + iOut]);
    }
  }
}

function boxBlurV(src, dst, w, h, r, acc) {
  if (r <= 0) { dst.set(src); return; }
  const inv = 1 / (2 * r + 1);
  const last = h - 1;
  for (let x = 0; x < w; x++) acc[x] = src[x] * r;
  for (let i = 0; i <= r; i++) {
    const o = (i > last ? last : i) * w;
    for (let x = 0; x < w; x++) acc[x] += src[o + x];
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = acc[x] * inv;
    const iOut = y - r;
    const iIn = y + r + 1;
    const oOut = (iOut < 0 ? 0 : iOut) * w;
    const oIn = (iIn > last ? last : iIn) * w;
    for (let x = 0; x < w; x++) acc[x] += src[oIn + x] - src[oOut + x];
  }
}

/* ws = { tmp: Float32Array(w*h), acc: Float64Array(w) }; src may equal dst */
function boxBlur(src, dst, w, h, r, ws) {
  boxBlurH(src, ws.tmp, w, h, r);
  boxBlurV(ws.tmp, dst, w, h, r, ws.acc);
}

function boxRadiiForGauss(sigma, n) {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const radii = [];
  for (let i = 0; i < n; i++) radii.push(((i < m ? wl : wu) - 1) / 2);
  return radii;
}

/* Gaussian approximation by three box blurs; src may equal dst */
function gaussianBlur(src, dst, w, h, sigma, ws) {
  if (sigma < 0.4) { if (src !== dst) dst.set(src); return; }
  const radii = boxRadiiForGauss(sigma, 3);
  boxBlur(src, dst, w, h, radii[0], ws);
  boxBlur(dst, dst, w, h, radii[1], ws);
  boxBlur(dst, dst, w, h, radii[2], ws);
}

/* ---------- skin likelihood (soft window in YCbCr chroma) ---------- */

function trapezoid(x, lo, hi, margin) {
  if (x >= lo && x <= hi) return 1;
  if (x < lo) return smoothstep(lo - margin, lo, x);
  return 1 - smoothstep(hi, hi + margin, x);
}

function skinLikelihood(r, g, b, lum, margin) {
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  const wc = trapezoid(cb, 85, 127, margin) * trapezoid(cr, 136, 175, margin);
  const wl = smoothstep(0.06, 0.16, lum) * (1 - smoothstep(0.97, 1.0, lum));
  return wc * wl;
}

/* ---------- Soft Light inversion ---------- */
/* Soft Light (PDF / W3C formula) of a base value b with gray g:
     g <= .5 : b - (1-2g) * b * (1-b)
     g  > .5 : b + (2g-1) * (D(b) - b),  D(b) = ((16b-12)b+4)b for b<=.25, else sqrt(b)
   grayForDelta() returns the gray g that changes base b by the wanted amount d. */
function softLightForward(b, g) {
  if (g <= 0.5) return b - (1 - 2 * g) * b * (1 - b);
  const D = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
  return b + (2 * g - 1) * (D - b);
}

function grayForDelta(b, d) {
  if (d > 0) {
    const D = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
    const room = D - b;
    if (room < 1e-4) return 0.5;
    const t = d / room;
    return 0.5 + 0.5 * (t > 1 ? 1 : t);
  }
  if (d < 0) {
    const room = b * (1 - b);
    if (room < 1e-4) return 0.5;
    const t = -d / room;
    return 0.5 - 0.5 * (t > 1 ? 1 : t);
  }
  return 0.5;
}

/* ---------- evened-out target: tone-aware local average ---------- */
/*
 * For every pixel: the average tone of nearby flat pixels that have a *similar* tone (a bilateral
 * average, done by range bins so its cost does not depend on the radius). A bright region therefore
 * cannot pull on a dark neighbour across an edge, which is what avoids halos.
 *   flatW  : Float32Array, how much each pixel may take part (0 on steep edges)
 *   outT   : the target tone;  outDen: how much similar flat material was found (0..1)
 */
function toneAwareTarget(Lm, flatW, w, h, sigmaSpace, sigmaRange, ws, outT, outDen) {
  const n = w * h;
  let lo = 1, hi = 0;
  for (let i = 0; i < n; i++) {
    if (flatW[i] > 0.05) { const v = Lm[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  }
  if (hi <= lo) { outT.set(Lm); outDen.fill(0); return; }

  const K = Math.max(2, Math.ceil((hi - lo) / (0.9 * sigmaRange)) + 1);
  const step = (hi - lo) / (K - 1);
  const lut = new Float32Array(1025);                      // exp(-0.5 x^2) for x = 0..4
  for (let i = 0; i < lut.length; i++) { const x = i / 256; lut[i] = Math.exp(-0.5 * x * x); }
  const invSigma = 256 / sigmaRange;

  const num = new Float32Array(n);
  const den = new Float32Array(n);
  let prevT = new Float32Array(n), prevD = new Float32Array(n);
  let curT = new Float32Array(n), curD = new Float32Array(n);
  for (let k = 0; k < K; k++) {
    const mu = lo + k * step;
    for (let i = 0; i < n; i++) {
      const f = flatW[i];
      if (f <= 0) { num[i] = 0; den[i] = 0; continue; }
      let idx = Math.abs(Lm[i] - mu) * invSigma;
      const wq = idx >= 1024 ? 0 : f * lut[idx | 0];
      num[i] = wq * Lm[i];
      den[i] = wq;
    }
    gaussianBlur(num, num, w, h, sigmaSpace, ws);
    gaussianBlur(den, den, w, h, sigmaSpace, ws);
    for (let i = 0; i < n; i++) {
      const d = den[i];
      curD[i] = d;
      curT[i] = d > 1e-6 ? num[i] / d : mu;
    }
    if (k > 0) {
      const muPrev = mu - step;
      for (let i = 0; i < n; i++) {
        let v = Lm[i];
        v = v < lo ? lo : v > hi ? hi : v;
        if (v >= muPrev && (v < mu || k === K - 1)) {
          const t = (v - muPrev) / step;
          outT[i] = prevT[i] + (curT[i] - prevT[i]) * t;
          outDen[i] = prevD[i] + (curD[i] - prevD[i]) * t;
        }
      }
    }
    let tmp = prevT; prevT = curT; curT = tmp;
    tmp = prevD; prevD = curD; curD = tmp;
  }
}

/* ---------- main analysis ---------- */
/*
 * rgb    : Uint8Array / Uint8ClampedArray, chunky, `stride` components per pixel (3 or 4)
 * params : see DEFAULTS; optional `mask` (Float32Array, w*h, 0..1) limits the effect, e.g. a selection
 * returns: { width, height, dodge, burn, delta, empty }
 *          delta is a signed Float32Array of luminance corrections; dodge / burn remain as
 *          equivalent Soft Light maps for regression analysis and compatibility.
 *          With params.debug a `debug` object carries the intermediate maps.
 */
function analyze(rgb, w, h, stride, params, onProgress) {
  const p = Object.assign({}, DEFAULTS, params || {});
  const n = w * h;
  const long = Math.max(w, h);
  const tick = typeof onProgress === "function" ? onProgress : function () {};
  const ws = { tmp: new Float32Array(n), acc: new Float64Array(w) };
  const ext = p.mask && p.mask.length === n ? p.mask : null;

  // luminance + raw skin likelihood
  tick("Reading tones", 0.05);
  const lum = new Float32Array(n);
  let skin = null;
  let skinCount = 0;
  if (p.skin) {
    skin = new Float32Array(n);
    const margin = 4 + 6 * (p.skinTolerance / 100);
    for (let i = 0, j = 0; i < n; i++, j += stride) {
      const r = rgb[j], g = rgb[j + 1], b = rgb[j + 2];
      const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      lum[i] = y;
      const sk = skinLikelihood(r, g, b, y, margin);
      skin[i] = sk;
      if (sk > 0.5) skinCount++;
    }
  } else {
    for (let i = 0, j = 0; i < n; i++, j += stride) {
      lum[i] = (0.299 * rgb[j] + 0.587 * rgb[j + 1] + 0.114 * rgb[j + 2]) / 255;
    }
  }
  let maskCount = 0;
  if (ext) for (let i = 0; i < n; i++) if (ext[i] > 0.5) maskCount++;

  // Scales. "Volume size" is relative to the subject: the equivalent diameter of the selection or
  // of the skin area (so a tight headshot and a half-length shot behave alike); otherwise the frame.
  let S = 0.5 * long;
  if (ext && maskCount > 0.002 * n) S = Math.min(0.9 * long, Math.max(0.05 * long, Math.sqrt(maskCount)));
  else if (skin && skinCount > 0.004 * n) S = Math.min(0.8 * long, Math.max(0.1 * long, Math.sqrt(skinCount)));
  const volFrac = 0.02 + 0.12 * (p.volume / 100);
  const R = Math.max(2, Math.round(volFrac * S));
  const fineSigma = Math.max(0.6, FINE_FRACTION * long);
  const tau = p.tau !== undefined ? p.tau : 0.12 - 0.09 * (p.protect / 100);   // deviations bigger than this are "structure"
  const g0 = p.g0 !== undefined ? p.g0 : 4 + 12 * (1 - p.protect / 100);        // steepness (per image width) that counts as an edge

  // weight = skin likelihood x selection, feathered so the effect has no hard border
  let weight = null;
  if (skin || ext) {
    weight = new Float32Array(n);
    for (let i = 0; i < n; i++) weight[i] = (skin ? skin[i] : 1) * (ext ? ext[i] : 1);
    gaussianBlur(weight, weight, w, h, Math.max(1, R / 3), ws);
  }

  // 1. remove texture
  tick("Finding uneven tones", 0.25);
  const Lm = new Float32Array(n);
  gaussianBlur(lum, Lm, w, h, fineSigma, ws);

  // 2. "flatness": 1 on smooth skin, 0 on steep edges (steepness is measured per image width,
  //    so it does not depend on the working resolution)
  const flat = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const i = o + x;
      const gx = (Lm[x < w - 1 ? i + 1 : i] - Lm[x > 0 ? i - 1 : i]) * 0.5;
      const gy = (Lm[y < h - 1 ? i + w : i] - Lm[y > 0 ? i - w : i]) * 0.5;
      flat[i] = 1 - smoothstep(g0, 2 * g0, Math.sqrt(gx * gx + gy * gy) * long);
    }
  }
  const soft = new Float32Array(n);
  gaussianBlur(flat, soft, w, h, Math.max(1, 2 * fineSigma), ws);

  // 3. evened-out target = average of similar-toned flat pixels nearby
  const flatW = new Float32Array(n);
  for (let i = 0; i < n; i++) flatW[i] = soft[i] * soft[i];
  const T = new Float32Array(n);
  const den = new Float32Array(n);
  toneAwareTarget(Lm, flatW, w, h, Math.max(1, 0.7 * R), tau, ws, T, den);

  // 4. correction per pixel
  tick("Building dodge & burn maps", 0.7);
  const strength = p.strength / 100;
  const dodgeScale = p.dodge / 100;
  const burnScale = p.burn / 100;
  const dmap = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const dn = den[i];
    if (dn <= 1e-4) continue;
    const c = T[i] - Lm[i];                                   // + : too dark, - : too bright
    const q = c / tau;
    let d = c / (1 + q * q * q * q);                          // small deviations fixed; big ones (real features) left alone
    d *= strength * flatW[i] * smoothstep(0.05, 0.3, dn);     // never on steep edges / without similar flat neighbours
    if (weight) d *= weight[i];
    dmap[i] = d * (d > 0 ? dodgeScale : burnScale);
  }
  gaussianBlur(dmap, dmap, w, h, Math.max(1, SMOOTH_FRACTION * long), ws);   // no seams where the gating switches
  // Smoothing the correction map can carry values across a hard selection boundary.
  // Reapply the original mask after smoothing so pixels outside the selection remain neutral.
  if (ext) for (let i = 0; i < n; i++) dmap[i] *= Math.max(0, Math.min(1, ext[i]));

  // 5. express as Soft Light grays
  const dodge = new Float32Array(n);
  const burn = new Float32Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const d = dmap[i];
    if (d > 0.0005) { dodge[i] = grayForDelta(Lm[i], d); burn[i] = 0.5; any = true; }
    else if (d < -0.0005) { dodge[i] = 0.5; burn[i] = grayForDelta(Lm[i], d); any = true; }
    else { dodge[i] = 0.5; burn[i] = 0.5; }
  }

  tick("Done", 1);
  const result = { width: w, height: h, dodge: dodge, burn: burn, delta: dmap, empty: !any };
  if (p.debug) result.debug = { lum: lum, Lm: Lm, skin: weight, delta: dmap, R: R, S: S, fineSigma: fineSigma, tau: tau, g0: g0 };
  return result;
}

/* ---------- resampling the maps back to full size ---------- */

function makeAxis(srcN, dstN) {
  const i0 = new Int32Array(dstN);
  const i1 = new Int32Array(dstN);
  const f = new Float32Array(dstN);
  const scale = srcN / dstN;
  for (let i = 0; i < dstN; i++) {
    let s = (i + 0.5) * scale - 0.5;
    if (s < 0) s = 0;
    let a = Math.floor(s);
    if (a > srcN - 1) a = srcN - 1;
    let b = a + 1;
    if (b > srcN - 1) b = srcN - 1;
    i0[i] = a; i1[i] = b; f[i] = s - a;
  }
  return { i0: i0, i1: i1, f: f };
}

/* Bilinear-upsample the gray map `map` (lw wide) to rows y0..y1-1 of the full-size image and write
   it as opaque 8-bit RGB (the same gray in all three channels) into `out`. */
function upsampleStripRGB(map, lw, axisX, axisY, fw, y0, y1, out) {
  let o = 0;
  for (let y = y0; y < y1; y++) {
    const ra = axisY.i0[y] * lw;
    const rb = axisY.i1[y] * lw;
    const fy = axisY.f[y];
    for (let x = 0; x < fw; x++) {
      const xa = axisX.i0[x];
      const xb = axisX.i1[x];
      const fx = axisX.f[x];
      const top = map[ra + xa] + (map[ra + xb] - map[ra + xa]) * fx;
      const bot = map[rb + xa] + (map[rb + xb] - map[rb + xa]) * fx;
      let v = (top + (bot - top) * fy) * 255 + 0.5;
      v = v < 0 ? 0 : v > 255 ? 255 : v;
      const q = v | 0;
      out[o++] = q; out[o++] = q; out[o++] = q;
    }
  }
}

/*
 * Build a full-resolution grayscale layer for Photoshop's Luminosity blend mode.
 * The source luminance is retained pixel-for-pixel, while only the low-frequency
 * correction map is added. This carries the photograph's original texture into
 * the layer and lets Photoshop keep the base image's hue and saturation.
 *
 * direction: "dodge" applies positive deltas, "burn" negative deltas, "both" all.
 * sourceStride is 3 (RGB) or 4 (RGBA); output is RGBA with a directional alpha mask.
 */
function upsampleLuminanceStrip(deltaMap, sourceData, sourceStride, lw, axisX, axisY,
  fw, y0, y1, direction, out) {
  if (sourceStride !== 3 && sourceStride !== 4) throw new Error("Source pixels must be RGB or RGBA.");
  if (direction !== "dodge" && direction !== "burn" && direction !== "both") {
    throw new Error("Unknown correction direction: " + direction);
  }
  const pixels = fw * (y1 - y0);
  if (sourceData.length !== pixels * sourceStride || out.length !== pixels * 4) {
    throw new Error("Luminosity strip buffer has an unexpected size.");
  }

  let sourceOffset = 0;
  let outputOffset = 0;
  for (let y = y0; y < y1; y++) {
    const rowA = axisY.i0[y] * lw;
    const rowB = axisY.i1[y] * lw;
    const fy = axisY.f[y];
    for (let x = 0; x < fw; x++) {
      const xa = axisX.i0[x];
      const xb = axisX.i1[x];
      const fx = axisX.f[x];
      const top = deltaMap[rowA + xa] + (deltaMap[rowA + xb] - deltaMap[rowA + xa]) * fx;
      const bottom = deltaMap[rowB + xa] + (deltaMap[rowB + xb] - deltaMap[rowB + xa]) * fx;
      const delta = top + (bottom - top) * fy;
      let appliedDelta = delta;
      let coverage = 1;
      if (direction === "dodge") {
        coverage = smoothstep(0.00001, 0.0005, delta);
        if (delta <= 0) appliedDelta = 0;
      } else if (direction === "burn") {
        coverage = smoothstep(0.00001, 0.0005, -delta);
        if (delta >= 0) appliedDelta = 0;
      }

      const r = sourceData[sourceOffset];
      const g = sourceData[sourceOffset + 1];
      const b = sourceData[sourceOffset + 2];
      // Photoshop's standard luminosity weighting; keep original high-frequency luminance.
      const sourceLum = 0.30 * r + 0.59 * g + 0.11 * b;
      let value = Math.round(sourceLum + appliedDelta * 255);
      value = value < 0 ? 0 : value > 255 ? 255 : value;
      const sourceAlpha = sourceStride === 4 ? sourceData[sourceOffset + 3] : 255;
      const alpha = Math.round(sourceAlpha * coverage);
      out[outputOffset++] = value;
      out[outputOffset++] = value;
      out[outputOffset++] = value;
      out[outputOffset++] = alpha;
      sourceOffset += sourceStride;
    }
  }
}

/* ---------- exports (CommonJS: works in UXP and Node) ---------- */

module.exports = {
  DEFAULTS: DEFAULTS,
  analyze: analyze,
  makeAxis: makeAxis,
  upsampleStripRGB: upsampleStripRGB,
  softLightForward: softLightForward,   // exposed for tests
  grayForDelta: grayForDelta,
  gaussianBlur: gaussianBlur,
  upsampleLuminanceStrip: upsampleLuminanceStrip
};
