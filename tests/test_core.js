"use strict";
const assert = require("assert");
const core = require("../src/dodgeburn.js");
let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { console.log("  FAIL " + name + "\n       " + e.message); process.exitCode = 1; } }

function grayImage(w, h, fn) {
  const rgb = new Uint8Array(w * h * 3), lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.max(0, Math.min(1, fn(x, y))), q = Math.round(v * 255), o = (y * w + x) * 3;
    rgb[o] = rgb[o + 1] = rgb[o + 2] = q; lum[y * w + x] = q / 255;
  }
  return { rgb, lum };
}
// warm "skin" tone so the skin detector accepts it: scale a skin color by a luminance factor
function skinImage(w, h, fn) {
  const rgb = new Uint8Array(w * h * 3), lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = fn(x, y), o = (y * w + x) * 3;
    rgb[o] = Math.max(0, Math.min(255, Math.round(226 * k)));
    rgb[o + 1] = Math.max(0, Math.min(255, Math.round(180 * k)));
    rgb[o + 2] = Math.max(0, Math.min(255, Math.round(150 * k)));
    lum[y * w + x] = (0.299 * rgb[o] + 0.587 * rgb[o + 1] + 0.114 * rgb[o + 2]) / 255;
  }
  return { rgb, lum };
}
function applyMaps(res, lum) {
  const out = new Float32Array(lum.length);
  for (let i = 0; i < lum.length; i++) {
    let v = lum[i];
    v = core.softLightForward(v, Math.round(res.dodge[i] * 255) / 255);
    v = core.softLightForward(v, Math.round(res.burn[i] * 255) / 255);
    out[i] = v;
  }
  return out;
}
const rms = (a, b, m) => { let s = 0, c = 0; for (let i = 0; i < a.length; i++) if (!m || m[i]) { s += (a[i] - b[i]) ** 2; c++; } return Math.sqrt(s / c); };

console.log("core algorithm");

test("Soft Light inversion reproduces the wanted change", () => {
  let worst = 0;
  for (let b = 0.08; b < 0.93; b += 0.05) for (const d of [-0.04, -0.015, 0.015, 0.04]) {
    const g = core.grayForDelta(b, d), got = core.softLightForward(b, g) - b;
    worst = Math.max(worst, Math.abs(got - d));
  }
  assert(worst < 1e-9, "worst error " + worst);
});

test("flat image -> nothing to do", () => {
  const im = grayImage(120, 90, () => 0.5);
  const r = core.analyze(im.rgb, 120, 90, 3, { skin: false });
  assert(r.empty, "expected empty");
  assert(r.dodge.every(v => v === 0.5) && r.burn.every(v => v === 0.5));
});

test("smooth blobs are reduced, nothing else is invented", () => {
  const blobs = [[40, 40, 5, -0.06], [110, 80, 6, 0.05], [170, 40, 4, -0.07], [60, 130, 7, 0.04], [150, 140, 5, -0.05]];
  const im = skinImage(200, 180, (x, y) => { let v = 0.75; for (const [cx, cy, s, a] of blobs) v += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s)); return v; });
  const flat = skinImage(200, 180, () => 0.75);
  const r = core.analyze(im.rgb, 200, 180, 3, { strength: 100, volume: 60 });
  const after = applyMaps(r, im.lum);
  const before = rms(im.lum, flat.lum), now = rms(after, flat.lum);
  assert(now < before * 0.75, `error ${before.toFixed(4)} -> ${now.toFixed(4)}`);
});

test("uneven patches are reduced without flattening a broad tonal gradient", () => {
  const w = 220, h = 160;
  const baseline = skinImage(w, h, (x, y) => 0.58 + 0.20 * x / (w - 1) + 0.025 * Math.sin(y / 65));
  const uneven = skinImage(w, h, (x, y) => {
    const patch = 0.045 * Math.exp(-((x - 76) ** 2 + (y - 82) ** 2) / (2 * 10 * 10))
      - 0.035 * Math.exp(-((x - 158) ** 2 + (y - 72) ** 2) / (2 * 12 * 12));
    return 0.58 + 0.20 * x / (w - 1) + 0.025 * Math.sin(y / 65) + patch;
  });
  const r = core.analyze(uneven.rgb, w, h, 3, {
    strength: 100, volume: 60, protect: 45, skin: true
  });
  const after = applyMaps(r, uneven.lum);
  const beforeError = rms(uneven.lum, baseline.lum);
  const afterError = rms(after, baseline.lum);
  assert(afterError < beforeError * 0.8,
    `unevenness reduction ${beforeError.toFixed(4)} -> ${afterError.toFixed(4)}`);
  const gradientChange = rms(after, uneven.lum);
  assert(gradientChange < 0.025,
    `correction should not flatten the broad gradient; change ${gradientChange.toFixed(4)}`);
});

test("edge-aware smoothing keeps correction values on their tonal side of an edge", () => {
  const w = 80, h = 48, n = w * h;
  const correction = new Float32Array(n);
  const guide = new Float32Array(n);
  const output = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    guide[i] = x < 40 ? 0.35 : 0.78;
    if (x < 40) {
      correction[i] = 0.12 * Math.exp(-((x - 37) ** 2 + (y - 24) ** 2) / (2 * 4 * 4));
    }
  }
  const ws = { tmp: new Float32Array(n), acc: new Float64Array(w) };
  core.edgeAwareBlur(correction, guide, output, w, h, 4, 0.06, ws);
  let retained = 0, leaked = 0;
  for (let y = 12; y <= 36; y++) for (let x = 34; x <= 47; x++) {
    const v = output[y * w + x];
    if (x < 40) retained = Math.max(retained, v);
    else leaked = Math.max(leaked, v);
  }
  assert(retained > 0.07, "correction should remain supported on the original tonal side, got " + retained);
  assert(leaked < 0.0001, "correction must not blur through the tonal edge, got " + leaked);
});

test("edge-aware smoothing respects an angled tonal boundary", () => {
  const w = 120, h = 80, n = w * h;
  const correction = new Float32Array(n);
  const guide = new Float32Array(n);
  const output = new Float32Array(n);
  const isLeft = (x, y) => x < 55 + 0.45 * (y - 40);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const left = isLeft(x, y);
    guide[i] = left ? 0.35 : 0.78;
    if (left) {
      correction[i] = 0.12 * Math.exp(-((x - 52) ** 2 + (y - 40) ** 2) / (2 * 5 * 5));
    }
  }
  const ws = { tmp: new Float32Array(n), acc: new Float64Array(w) };
  core.edgeAwareBlur(correction, guide, output, w, h, 4, 0.06, ws);
  let retained = 0, leaked = 0;
  for (let y = 15; y < 65; y++) for (let x = 40; x < 85; x++) {
    const v = output[y * w + x];
    if (isLeft(x, y)) retained = Math.max(retained, v);
    else leaked = Math.max(leaked, v);
  }
  assert(retained > 0.08, "correction should remain supported on the original side, got " + retained);
  assert(leaked < 0.0002, "correction must not blur through an angled tonal edge, got " + leaked);
});

test("correction smoothing does not bleed across a strong tonal boundary", () => {
  const w = 240, h = 160;
  const im = skinImage(w, h, (x, y) => {
    if (x >= 120) return 0.90;
    const patch = -0.075 * Math.exp(-((x - 102) ** 2 + (y - 80) ** 2) / (2 * 14 * 14));
    return 0.72 + patch;
  });
  const r = core.analyze(im.rgb, w, h, 3, {
    strength: 100, volume: 100, protect: 70, skin: true, debug: true
  });
  let patchCorrection = 0, farSideCorrection = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.abs(r.debug.delta[y * w + x]);
    if (x >= 88 && x <= 114 && y >= 64 && y <= 96) patchCorrection = Math.max(patchCorrection, d);
    if (x >= 120) farSideCorrection = Math.max(farSideCorrection, d);
  }
  assert(patchCorrection > 0.001, "fixture must produce a correction near the boundary");
  assert(farSideCorrection < 0.003,
    "correction must remain negligible across the strong tonal boundary, got " + farSideCorrection);
});

test("a sharp edge is left alone (no halo)", () => {
  const im = skinImage(200, 120, x => (x < 100 ? 0.55 : 0.95));
  const r = core.analyze(im.rgb, 200, 120, 3, { strength: 100, debug: true });
  let worst = 0; for (let i = 0; i < r.debug.delta.length; i++) worst = Math.max(worst, Math.abs(r.debug.delta[i]));
  assert(worst < 0.003, "max correction at/near edge " + worst);
});

test("adaptive texture protection preserves pores while correcting an equally sized smooth patch", () => {
  const w = 240, h = 160;
  const im = skinImage(w, h, (x, y) => {
    const smoothPatch = -0.055 * Math.exp(-((x - 65) ** 2 + (y - 80) ** 2) / (2 * 13 * 13));
    const texturedPatch = -0.055 * Math.exp(-((x - 175) ** 2 + (y - 80) ** 2) / (2 * 13 * 13));
    const envelope = Math.exp(-((x - 175) ** 2 + (y - 80) ** 2) / (2 * 19 * 19));
    const pores = 0.018 * envelope * Math.sin(x * 2.1) * Math.sin(y * 1.7);
    return 0.75 + smoothPatch + texturedPatch + pores;
  });
  const r = core.analyze(im.rgb, w, h, 3, {
    strength: 100, volume: 60, protect: 45, skin: true, debug: true
  });
  let smoothCorrection = 0, texturedCorrection = 0;
  for (let y = 72; y <= 88; y++) for (let x = 57; x <= 73; x++) {
    smoothCorrection = Math.max(smoothCorrection, Math.abs(r.debug.delta[y * w + x]));
  }
  for (let y = 72; y <= 88; y++) for (let x = 167; x <= 183; x++) {
    texturedCorrection = Math.max(texturedCorrection, Math.abs(r.debug.delta[y * w + x]));
  }
  assert(smoothCorrection > 0.003, "smooth tonal patch should still be corrected");
  assert(texturedCorrection < smoothCorrection * 0.8,
    `texture-rich patch should receive gentler correction: smooth ${smoothCorrection}, textured ${texturedCorrection}, protection ${r.debug.textureProtect[80 * w + 175]}`);
  assert(r.debug.textureProtect, "debug output should expose the adaptive texture-protection map");
  let minProtection = 1;
  for (let y = 72; y <= 88; y++) for (let x = 167; x <= 183; x++) {
    minProtection = Math.min(minProtection, r.debug.textureProtect[y * w + x]);
  }
  assert(minProtection < 0.9, "texture-rich area should activate adaptive protection");
});

test("fine texture survives", () => {
  let seed = 5; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const noise = new Float32Array(200 * 180).map(() => (rnd() - 0.5) * 0.06);
  const im = skinImage(200, 180, (x, y) => 0.75 + 0.06 * Math.exp(-((x - 100) ** 2 + (y - 90) ** 2) / (2 * 14 * 14)) + noise[y * 200 + x]);
  const r = core.analyze(im.rgb, 200, 180, 3, { strength: 100, volume: 60 });
  const after = applyMaps(r, im.lum);
  const hp = a => { const b = new Float32Array(a.length); core.gaussianBlur(a, b, 200, 180, 1.5, { tmp: new Float32Array(a.length), acc: new Float64Array(200) }); let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s / a.length); };
  const ratio = hp(after) / hp(im.lum);
  assert(ratio > 0.93 && ratio < 1.07, "high-pass energy ratio " + ratio.toFixed(3));
});

test("selection mask confines the effect", () => {
  const im = skinImage(200, 120, (x, y) => 0.75 + 0.07 * Math.exp(-((x - 50) ** 2 + (y - 60) ** 2) / (2 * 8 * 8)) - 0.07 * Math.exp(-((x - 150) ** 2 + (y - 60) ** 2) / (2 * 8 * 8)));
  const mask = new Float32Array(200 * 120); for (let y = 0; y < 120; y++) for (let x = 0; x < 100; x++) mask[y * 200 + x] = 1;
  const r = core.analyze(im.rgb, 200, 120, 3, { strength: 100, volume: 60, mask, debug: true });
  let inside = 0, outside = 0;
  for (let y = 0; y < 120; y++) for (let x = 0; x < 200; x++) { const v = Math.abs(r.debug.delta[y * 200 + x]); if (x < 80) inside = Math.max(inside, v); if (x >= 100) outside = Math.max(outside, v); }
  assert(inside > 0.01, "inside " + inside);
  assert(outside < 1e-7, "outside selection must be neutral, got " + outside);
});

test("skin mask is re-applied after correction smoothing", () => {
  const w = 240, h = 160, rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = 0.72 + 0.06 * Math.sin((x + y * 0.3) / 17) + 0.03 * Math.cos(y / 11);
    const skin = x < w / 2;
    const o = (y * w + x) * 3;
    // Similar luminance on both sides, but clearly different chroma: warm skin vs cool background.
    rgb[o] = Math.round((skin ? 226 : 190) * k);
    rgb[o + 1] = Math.round((skin ? 180 : 195) * k);
    rgb[o + 2] = Math.round((skin ? 150 : 220) * k);
  }
  const r = core.analyze(rgb, w, h, 3, {
    strength: 100, volume: 100, protect: 70, skin: true, skinTolerance: 100, debug: true
  });
  let inside = 0, outside = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.abs(r.debug.delta[y * w + x]);
    if (x < w / 2 - 12) inside = Math.max(inside, d);
    if (x >= w / 2) outside = Math.max(outside, d);
  }
  assert(inside > 0.001, "fixture must produce a correction inside the skin area, got " + inside);
  assert(outside < 1e-8, "corrections must not spill onto non-skin pixels, got " + outside);
});

test("RGBA input (stride 4) gives the same result as RGB", () => {
  const im = skinImage(80, 60, (x, y) => 0.75 + 0.05 * Math.sin(x / 9) * Math.cos(y / 7));
  const rgba = new Uint8Array(80 * 60 * 4); for (let i = 0; i < 80 * 60; i++) { rgba[i * 4] = im.rgb[i * 3]; rgba[i * 4 + 1] = im.rgb[i * 3 + 1]; rgba[i * 4 + 2] = im.rgb[i * 3 + 2]; rgba[i * 4 + 3] = 255; }
  const a = core.analyze(im.rgb, 80, 60, 3, {}), b = core.analyze(rgba, 80, 60, 4, {});
  for (let i = 0; i < a.dodge.length; i++) assert(a.dodge[i] === b.dodge[i] && a.burn[i] === b.burn[i]);
});

test("upsampling: constant map stays constant, identity scale is exact", () => {
  const lw = 7, lh = 5, map = new Float32Array(lw * lh).fill(0.75);
  const out = new Uint8Array(23 * 17 * 3);
  core.upsampleStripRGB(map, lw, core.makeAxis(lw, 23), core.makeAxis(lh, 17), 23, 0, 17, out);
  assert(out.every(v => v === 191), "values " + [...new Set(out)]);
  const m2 = Float32Array.from({ length: lw * lh }, (_, i) => i / (lw * lh - 1));
  const o2 = new Uint8Array(lw * lh * 3);
  core.upsampleStripRGB(m2, lw, core.makeAxis(lw, lw), core.makeAxis(lh, lh), lw, 0, lh, o2);
  for (let i = 0; i < lw * lh; i++) assert(o2[i * 3] === Math.round(m2[i] * 255) && o2[i * 3 + 1] === o2[i * 3], "pixel " + i);
});

test("strips of the full image equal the one-shot result", () => {
  const lw = 9, lh = 6, map = Float32Array.from({ length: lw * lh }, (_, i) => 0.3 + 0.4 * ((i * 37) % 11) / 10);
  const fw = 31, fh = 22, ax = core.makeAxis(lw, fw), ay = core.makeAxis(lh, fh);
  const whole = new Uint8Array(fw * fh * 3); core.upsampleStripRGB(map, lw, ax, ay, fw, 0, fh, whole);
  const parts = new Uint8Array(fw * fh * 3);
  for (let y0 = 0; y0 < fh; y0 += 8) { const y1 = Math.min(fh, y0 + 8), b = new Uint8Array((y1 - y0) * fw * 3); core.upsampleStripRGB(map, lw, ax, ay, fw, y0, y1, b); parts.set(b, y0 * fw * 3); }
  assert.deepStrictEqual(parts, whole);
});

test("performance at the plugin's working size (1600 x 1067) and a 24 MP write", () => {
  const w = 1600, h = 1067, rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { rgb[i * 3] = 215 + (i % 13); rgb[i * 3 + 1] = 170 + (i % 7); rgb[i * 3 + 2] = 140 + (i % 5); }
  let t = Date.now(); const r = core.analyze(rgb, w, h, 3, {}); const tA = Date.now() - t;
  const fw = 6000, fh = 4000, ax = core.makeAxis(w, fw), ay = core.makeAxis(h, fh), buf = new Uint8Array(fw * 2000 * 3);
  t = Date.now(); core.upsampleStripRGB(r.dodge, w, ax, ay, fw, 0, 2000, buf); const tU = Date.now() - t;
  console.log(`       analyze ${tA} ms; one 6000x2000 strip ${tU} ms (a 24 MP layer = 2 strips, two layers = 4)`);
  assert(tA < 6000 && tU < 6000);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
