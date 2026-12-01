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
 *   4. express the corrections as 50%-gray Soft Light maps.
 * The maps are smooth, so fine skin texture is never touched.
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

/*
 * Edge-aware, separable smoothing for the final correction map.
 * Spatial weights soften the correction locally; range weights from the source luminance
 * prevent the smoothing pass from averaging corrections through a strong tonal boundary.
 * The two 1D passes keep the cost bounded and reuse the existing workspace buffer.
 */
function edgeAwareBlur(src, guide, dst, w, h, sigmaSpace, sigmaRange, ws) {
  if (sigmaSpace < 0.4) { if (src !== dst) dst.set(src); return; }

  const radius = Math.max(1, Math.min(18, Math.ceil(2 * sigmaSpace)));
  const spatial = new Float32Array(radius + 1);
  const invSpatial = 1 / Math.max(0.4, sigmaSpace);
  for (let d = 0; d <= radius; d++) {
    const q = d * invSpatial;
    spatial[d] = Math.exp(-0.5 * q * q);
  }

  const range = new Float32Array(1025);
  for (let i = 0; i < range.length; i++) {
    const q = i / 256;
    range[i] = Math.exp(-0.5 * q * q);
  }
  const invRange = 256 / Math.max(0.001, sigmaRange);

  // Horizontal pass: read src completely before the vertical pass can overwrite dst.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const center = guide[i];
      let sum = src[i], total = 1; // the center sample always has unit weight
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let xx = x0; xx <= x1; xx++) {
        if (xx === x) continue;
        const j = row + xx;
        const delta = Math.abs(guide[j] - center) * invRange;
        const ri = delta >= 1024 ? 1024 : delta | 0;
        const weight = spatial[Math.abs(xx - x)] * range[ri];
        sum += src[j] * weight;
        total += weight;
      }
      ws.tmp[i] = sum / total;
    }
  }

  // Vertical pass uses the same guide and workspace; normalize at image borders.
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const center = guide[i];
      let sum = ws.tmp[i], total = 1;
      for (let yy = y0; yy <= y1; yy++) {
        if (yy === y) continue;
        const j = yy * w + x;
        const delta = Math.abs(guide[j] - center) * invRange;
        const ri = delta >= 1024 ? 1024 : delta | 0;
        const weight = spatial[Math.abs(yy - y)] * range[ri];
        sum += ws.tmp[j] * weight;
        total += weight;
      }
      dst[i] = sum / total;
    }
  }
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

/*
 * Gaussian approximation whose 1D box passes stop at strong guide transitions.
 * The tone bins already provide range weighting; this adds a spatial barrier so
 * numerator/denominator samples cannot be averaged through a hard luminance edge.
 * Segment bounds and prefix sums keep each pass O(width*height), independent of radius.
 */
function edgeAwareGaussianBlur(src, dst, guide, w, h, sigma, edgeThreshold) {
  if (sigma < 0.4) { if (src !== dst) dst.set(src); return; }
  const n = w * h;
  const tmp = new Float32Array(n);
  const prefix = new Float64Array(Math.max(w, h) + 1);
  const starts = new Int32Array(Math.max(w, h));
  const ends = new Int32Array(Math.max(w, h));
  const radii = boxRadiiForGauss(sigma, 3);

  for (let pass = 0; pass < 3; pass++) {
    const r = radii[pass];
    // Horizontal bounded box pass.
    for (let y = 0; y < h; y++) {
      const o = y * w;
      prefix[0] = 0;
      for (let x = 0; x < w; x++) {
        prefix[x + 1] = prefix[x] + src[o + x];
        starts[x] = x > 0 && Math.abs(guide[o + x] - guide[o + x - 1]) > edgeThreshold
          ? x : (x > 0 ? starts[x - 1] : 0);
      }
      let end = w - 1;
      for (let x = w - 1; x >= 0; x--) {
        if (x < w - 1 && Math.abs(guide[o + x + 1] - guide[o + x]) > edgeThreshold) end = x;
        ends[x] = end;
      }
      for (let x = 0; x < w; x++) {
        const a = Math.max(starts[x], x - r);
        const b = Math.min(ends[x], x + r);
        const leftPad = Math.max(0, r - (x - starts[x]));
        const rightPad = Math.max(0, r - (ends[x] - x));
        const sum = prefix[b + 1] - prefix[a]
          + leftPad * src[o + starts[x]] + rightPad * src[o + ends[x]];
        tmp[o + x] = sum / (2 * r + 1);
      }
    }

    // Vertical bounded box pass.
    for (let x = 0; x < w; x++) {
      prefix[0] = 0;
      for (let y = 0; y < h; y++) {
        const i = y * w + x;
        prefix[y + 1] = prefix[y] + tmp[i];
        starts[y] = y > 0 && Math.abs(guide[i] - guide[i - w]) > edgeThreshold
          ? y : (y > 0 ? starts[y - 1] : 0);
      }
      let end = h - 1;
      for (let y = h - 1; y >= 0; y--) {
        const i = y * w + x;
        if (y < h - 1 && Math.abs(guide[i + w] - guide[i]) > edgeThreshold) end = y;
        ends[y] = end;
      }
      for (let y = 0; y < h; y++) {
        const a = Math.max(starts[y], y - r);
        const b = Math.min(ends[y], y + r);
        const topPad = Math.max(0, r - (y - starts[y]));
        const bottomPad = Math.max(0, r - (ends[y] - y));
        const sum = prefix[b + 1] - prefix[a]
          + topPad * tmp[starts[y] * w + x] + bottomPad * tmp[ends[y] * w + x];
        dst[y * w + x] = sum / (2 * r + 1);
      }
    }
  }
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
    // Stop each spatial pass at a strong luminance transition. The existing
    // tone-bin weights still select similar tones within each connected region.
    const edgeThreshold = Math.max(0.012, sigmaRange * 0.5);
    edgeAwareGaussianBlur(num, num, Lm, w, h, sigmaSpace, edgeThreshold);
    edgeAwareGaussianBlur(den, den, Lm, w, h, sigmaSpace, edgeThreshold);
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
 * returns: { width, height, dodge, burn, empty }
 *          dodge / burn are Float32Array gray maps (0.5 = no change); `empty` is true when nothing changes.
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

  // Estimate local high-frequency luminance energy. The correction is calculated from
  // Lm (so pores are not directly retouched), but broad correction fields can still
  // reduce the apparent contrast of fine detail. This local RMS estimate gently reduces
  // correction strength where genuine high-frequency texture is present.
  const textureEnergy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const residual = lum[i] - Lm[i];
    textureEnergy[i] = residual * residual;
  }
  gaussianBlur(textureEnergy, textureEnergy, w, h, Math.max(1, 2.5 * fineSigma), ws);
  const textureProtect = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const textureRms = Math.sqrt(Math.max(0, textureEnergy[i]));
    // Below 0.0025 luminance RMS the signal is treated as negligible; by 0.009,
    // correction is reduced to 30% of its unprotected value.
    textureProtect[i] = 1 - 0.7 * smoothstep(0.0025, 0.009, textureRms);
  }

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
  // Build an edge veto from the original, unblurred luminance. Spread it over the
  // analysis/final-smoothing footprint: otherwise the first pixel on the far side
  // can look locally flat even though Lm still contains a mixture of both tones.
  const rawEdges = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const i = o + x;
      const gxRaw = (lum[o + (x < w - 1 ? x + 1 : x)]
        - lum[o + (x > 0 ? x - 1 : x)]) * 0.5;
      const gyRaw = (lum[(y < h - 1 ? y + 1 : y) * w + x]
        - lum[(y > 0 ? y - 1 : y) * w + x]) * 0.5;
      rawEdges[i] = Math.sqrt(gxRaw * gxRaw + gyRaw * gyRaw) * long;
    }
  }
  // Dilate detected raw edges by the finite support of the analysis and final
  // smoothing filters. A soft blur of the edge response alone leaves a weak tail,
  // which can still generate a measurable correction on the opposite side.
  const edgeRadius = Math.max(1, Math.ceil(2 * fineSigma + Math.max(1, SMOOTH_FRACTION * long)));
  const edgeH = new Uint8Array(n);
  const edgeGuard = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let found = 0;
      const x0 = Math.max(0, x - edgeRadius), x1 = Math.min(w - 1, x + edgeRadius);
      for (let xx = x0; xx <= x1; xx++) {
        if (rawEdges[o + xx] >= g0) { found = 1; break; }
      }
      edgeH[o + x] = found;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - edgeRadius), y1 = Math.min(h - 1, y + edgeRadius);
    for (let x = 0; x < w; x++) {
      let found = 0;
      for (let yy = y0; yy <= y1; yy++) {
        if (edgeH[yy * w + x]) { found = 1; break; }
      }
      edgeGuard[y * w + x] = found;
    }
  }

  const flatW = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    flatW[i] = edgeGuard[i] ? 0 : soft[i] * soft[i];
  }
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
    d *= Math.sqrt(textureProtect[i]);
    if (weight) d *= weight[i];
    dmap[i] = d * (d > 0 ? dodgeScale : burnScale);
  }
  // Guide the final smoothing with full-resolution luminance. Lm is intentionally
  // low-pass filtered for tone estimation; using it here can blur a real boundary enough
  // to let correction leak onto the opposite side.
  edgeAwareBlur(dmap, lum, dmap, w, h,
    Math.max(1, SMOOTH_FRACTION * long), tau, ws);   // soften locally without crossing tonal boundaries
  // Reapply the local flatness gate as well: the blur must not carry a correction back onto
  // a protected edge or structured feature after the per-pixel correction stage.
  for (let i = 0; i < n; i++) dmap[i] *= flatW[i] * Math.sqrt(textureProtect[i]);
  // Smoothing can carry corrections across the skin and selection boundaries. Reapply the
  // original per-pixel gates after smoothing: skin likelihood stays feathered, while a selection
  // remains exact so pixels outside it stay neutral.
  if (skin) for (let i = 0; i < n; i++) dmap[i] *= skin[i];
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
  const result = { width: w, height: h, dodge: dodge, burn: burn, empty: !any };
  if (p.debug) result.debug = { lum: lum, Lm: Lm, skin: weight, delta: dmap, textureProtect: textureProtect, textureEnergy: textureEnergy, R: R, S: S, fineSigma: fineSigma, tau: tau, g0: g0 };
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

/* ---------- exports (CommonJS: works in UXP and Node) ---------- */

module.exports = {
  DEFAULTS: DEFAULTS,
  analyze: analyze,
  makeAxis: makeAxis,
  upsampleStripRGB: upsampleStripRGB,
  softLightForward: softLightForward,   // exposed for tests
  grayForDelta: grayForDelta,
  gaussianBlur: gaussianBlur,
  edgeAwareBlur: edgeAwareBlur   // exposed for focused regression tests
};
