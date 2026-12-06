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
  assert(r.delta instanceof Float32Array, "renderer needs the original signed correction map");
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

test("a sharp edge is left alone (no halo)", () => {
  const im = skinImage(200, 120, x => (x < 100 ? 0.55 : 0.95));
  const r = core.analyze(im.rgb, 200, 120, 3, { strength: 100, debug: true });
  let worst = 0; for (let i = 0; i < r.debug.delta.length; i++) worst = Math.max(worst, Math.abs(r.debug.delta[i]));
  assert(worst < 0.003, "max correction at/near edge " + worst);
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

test("Luminosity output retains fine luminance texture, separates Dodge/Burn, and preserves alpha", () => {
  const source = new Uint8Array([
    182, 121, 94, 255,
    188, 126, 99, 210,
    176, 116, 91, 160,
    194, 131, 105, 80
  ]);
  const fw = 4, fh = 1, lw = 2, lh = 1;
  const ax = core.makeAxis(lw, fw), ay = core.makeAxis(lh, fh);
  const positive = new Float32Array([0.06, 0.06]);
  const dodged = new Uint8Array(source.length);
  core.upsampleLuminanceStrip(positive, source, 4, lw, ax, ay, fw, 0, 1, "dodge", dodged);
  for (let i = 0; i < fw; i++) {
    const si = i * 4, oi = i * 4;
    const originalLum = 0.30 * source[si] + 0.59 * source[si + 1] + 0.11 * source[si + 2];
    const expected = Math.min(255, Math.round(originalLum + 0.06 * 255));
    assert(dodged[oi] === expected && dodged[oi + 1] === expected && dodged[oi + 2] === expected,
      "Dodge target luminance " + i);
    assert.strictEqual(dodged[oi + 3], source[si + 3], "alpha must be preserved");
  }
  const baseStep = (0.30 * source[4] + 0.59 * source[5] + 0.11 * source[6])
    - (0.30 * source[0] + 0.59 * source[1] + 0.11 * source[2]);
  const outputStep = dodged[4] - dodged[0];
  assert(Math.abs(baseStep - outputStep) <= 1, "fine luminance detail must survive a uniform dodge");

  const burnOnly = new Uint8Array(source.length);
  core.upsampleLuminanceStrip(positive, source, 4, lw, ax, ay, fw, 0, 1, "burn", burnOnly);
  for (let i = 0; i < fw; i++) {
    const si = i * 4, expected = Math.round(0.30 * source[si] + 0.59 * source[si + 1] + 0.11 * source[si + 2]);
    assert.strictEqual(burnOnly[si], expected, "positive corrections must not enter the Burn layer");
    assert.strictEqual(burnOnly[si + 3], 0, "inactive Burn pixels must be transparent");
  }

  const negative = new Float32Array([-0.04, -0.04]);
  const burned = new Uint8Array(source.length);
  core.upsampleLuminanceStrip(negative, source, 4, lw, ax, ay, fw, 0, 1, "burn", burned);
  for (let i = 0; i < fw; i++) {
    const si = i * 4, expected = Math.max(0, Math.round(0.30 * source[si] + 0.59 * source[si + 1] + 0.11 * source[si + 2] - 0.04 * 255));
    assert.strictEqual(burned[si], expected, "Burn target luminance " + i);
    assert.strictEqual(burned[si + 3], source[si + 3], "active Burn pixels must retain source alpha");
  }

  const dodgeOnly = new Uint8Array(source.length);
  core.upsampleLuminanceStrip(negative, source, 4, lw, ax, ay, fw, 0, 1, "dodge", dodgeOnly);
  for (let i = 0; i < fw; i++) assert.strictEqual(dodgeOnly[i * 4 + 3], 0, "inactive Dodge pixels must be transparent");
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
