"use strict";
// Tests the Photoshop glue (src/generate.js) against a mock of the Photoshop UXP API,
// built from the documented behaviour. It checks the plugin's logic and its use of the API,
// not Photoshop itself.
const assert = require("assert");
const Module = require("module");

let passed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { console.log("  FAIL " + name + "\n       " + (e.stack || e.message).split("\n").slice(0, 4).join("\n       ")); process.exitCode = 1; } }

/* ---------- mock Photoshop ---------- */
let world;
function newWorld(over) {
  world = Object.assign({
    doc: null, events: [], puts: [], layerCount: 0, getPixelsCalls: [], selection: null,
    failGetPixels: false, failSourceReads: false, failGetSelection: false, image: null, sourceImage: null, sourceComponents: 3, captureBuffers: true
  }, over || {});
  return world;
}
function makeDoc(w, h, opts) {
  const doc = Object.assign({
    id: 7, width: w, height: h, mode: "RGBColorMode", bitsPerChannel: "bitDepth8",
    layers: [], selection: { bounds: null },
    async createPixelLayer(o) {
      const layer = { id: 100 + (++world.layerCount), name: o.name, opacity: o.opacity, blendMode: o.blendMode, fillNeutral: o.fillNeutral, visible: true };
      world.events.push(["createPixelLayer", o.name, o.blendMode, o.fillNeutral]);
      doc.layers.unshift(layer);
      return layer;
    },
    async createLayerGroup(o) {
      const group = { id: 900 + (++world.layerCount), name: o.name, blendMode: o.blendMode || "normal", visible: true, kids: o.fromLayers };
      world.events.push(["createLayerGroup", o.name, o.fromLayers.map(l => l.name), o.blendMode]);
      doc.layers = doc.layers.filter(l => !o.fromLayers.includes(l)); doc.layers.unshift(group);
      return group;
    }
  }, opts || {});
  return doc;
}
function skinPixels(w, h, blotchy) {
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let k = 0.8;
    if (blotchy) k += 0.07 * Math.exp(-((x - w * 0.3) ** 2 + (y - h * 0.4) ** 2) / (2 * (w * 0.05) ** 2)) - 0.07 * Math.exp(-((x - w * 0.65) ** 2 + (y - h * 0.6) ** 2) / (2 * (w * 0.06) ** 2));
    const o = (y * w + x) * 3;
    data[o] = Math.min(255, Math.round(226 * k)); data[o + 1] = Math.min(255, Math.round(180 * k)); data[o + 2] = Math.min(255, Math.round(150 * k));
  }
  return data;
}
function withAlpha(rgb) {
  const rgba = new Uint8Array(rgb.length / 3 * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2];
    rgba[j + 3] = 50 + ((j / 4) % 206);
  }
  return rgba;
}
const mockPhotoshop = {
  get app() { return { get activeDocument() { return world.doc; } }; },
  constants: { BlendMode: { LUMINOSITY: "luminosity", PASSTHROUGH: "passThrough" } },
  core: {
    async executeAsModal(fn, opts) {
      world.events.push(["executeAsModal", opts.commandName]);
      const ctx = {
        isCancelled: false,
        reportProgress() {},
        hostControl: {
          async suspendHistory(o) { world.events.push(["suspendHistory", o.documentID, o.name]); return { id: 1 }; },
          async resumeHistory(s, commit) { world.events.push(["resumeHistory", commit]); }
        }
      };
      return fn(ctx);
    }
  },
  imaging: {
    async getPixels(o) {
      const entry = { opts: o, prevVisible: world.doc.layers.map(l => l.visible) };
      world.getPixelsCalls.push(entry);
      if (world.failGetPixels || (o.sourceBounds && world.failSourceReads)) throw new Error("boom");
      assert.strictEqual(o.colorSpace, "RGB"); assert.strictEqual(o.componentSize, 8);
      let w, h, data, components;
      if (o.sourceBounds) {
        assert(!o.targetSize, "full-resolution strip reads must not request scaling");
        w = o.sourceBounds.right - o.sourceBounds.left;
        h = o.sourceBounds.bottom - o.sourceBounds.top;
        const rgb = world.sourceImage
          ? world.sourceImage(w, h, o.sourceBounds.top)
          : new Uint8Array(w * h * 3).fill(160);
        components = world.sourceComponents || 3;
        data = components === 4 ? withAlpha(rgb) : rgb;
      } else {
        assert(o.targetSize && o.targetSize.width > 0 && o.targetSize.height > 0, "analysis targetSize");
        w = o.targetSize.width; h = o.targetSize.height;
        data = world.image ? world.image(w, h) : skinPixels(w, h, true);
        components = 3; // analysis is explicitly matted to RGB
      }
      entry.data = world.captureBuffers ? data : null; entry.width = w; entry.height = h; entry.components = components;
      return { imageData: { width: w, height: h, components, colorProfile: "sRGB IEC61966-2.1", async getData() { return data; }, dispose() { world.events.push(["dispose"]); } }, sourceBounds: o.sourceBounds || { left: 0, top: 0, right: w, bottom: h }, level: 0 };
    },
    async getSelection(o) {
      if (world.failGetSelection) throw new Error("selection read failed");
      const w = o.targetSize.width, h = o.targetSize.height;
      const d = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w / 2; x++) d[y * w + x] = 255;
      return { imageData: { width: w, height: h, components: 1, async getData() { return d; }, dispose() {} } };
    },
    async createImageDataFromBuffer(buf, o) {
      assert(buf instanceof Uint8Array);
      assert.strictEqual(buf.length, o.width * o.height * o.components, "buffer size must be width*height*components");
      assert.strictEqual(o.colorSpace, "RGB"); assert(o.components === 3 || o.components === 4); assert.strictEqual(o.chunky, true);
      return { buf, o, dispose() {} };
    },
    async putPixels(o) {
      assert(o.layerID >= 100, "layerID");
      assert(o.imageData && o.imageData.buf, "imageData");
      world.puts.push({ layerID: o.layerID, replace: o.replace, top: o.targetBounds.top, left: o.targetBounds.left, rows: o.imageData.o.height, width: o.imageData.o.width, components: o.imageData.o.components, bytes: o.imageData.buf.length, buf: world.captureBuffers ? o.imageData.buf : null });
    }
  }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === "photoshop" ? mockPhotoshop : origLoad.apply(this, arguments); };
const { generate, UserError, GROUP_NAME } = require("../src/generate.js");
const P = { strength: 100, dodge: 100, burn: 100, volume: 40, protect: 50, skin: true, skinTolerance: 50, useSelection: true, separateLayers: true };
const names = () => world.events.filter(e => e[0] === "createPixelLayer").map(e => e[1]);

(async () => {
  console.log("Photoshop glue (against a mock of the UXP API)");

  await test("default run: Dodge + Burn Luminosity layers, grouped, one history step", async () => {
    newWorld(); world.doc = makeDoc(1200, 800);
    const r = await generate(P, {});
    assert.deepStrictEqual(names(), ["Dodge", "Burn"]);
    world.events.filter(e => e[0] === "createPixelLayer").forEach(e => { assert.strictEqual(e[2], "luminosity"); assert.strictEqual(e[3], true); });
    const grp = world.events.find(e => e[0] === "createLayerGroup");
    assert.deepStrictEqual(grp.slice(1), [GROUP_NAME, ["Dodge", "Burn"], "passThrough"]);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", true]]);
    assert.strictEqual(world.events[1][0], "suspendHistory");
    assert.strictEqual(world.puts.length, 2);
    world.puts.forEach(p => { assert.strictEqual(p.replace, true); assert.strictEqual(p.top, 0); assert.strictEqual(p.width, 1200); assert.strictEqual(p.rows, 800); });
    assert.strictEqual(r.layers, 2); assert(r.grouped);
    assert.strictEqual(world.getPixelsCalls.filter(c => c.opts.sourceBounds).length, 2);
    assert(world.events.some(e => e[0] === "dispose"), "source and layer image data must be disposed");
  });

  await test("Dodge raises luminance only; Burn lowers luminance only", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    await generate(P, {});
    const source = world.getPixelsCalls.find(c => c.opts.sourceBounds).data;
    const dodge = world.puts[0].buf, burn = world.puts[1].buf;
    let raised = 0, lowered = 0;
    for (let i = 0, p = 0; i < source.length; i += 3, p += 4) {
      const base = 0.30 * source[i] + 0.59 * source[i + 1] + 0.11 * source[i + 2];
      const dv = dodge[p] - base, bv = burn[p] - base;
      assert(dv >= -1, "Dodge must not darken");
      assert(bv <= 1, "Burn must not brighten");
      if (dv > 1) raised++;
      if (bv < -1) lowered++;
      assert(dodge[p] === dodge[p + 1] && dodge[p + 1] === dodge[p + 2], "Dodge layer must encode luminance only");
      assert(burn[p] === burn[p + 1] && burn[p + 1] === burn[p + 2], "Burn layer must encode luminance only");
      assert(!(dodge[p + 3] > 0 && burn[p + 3] > 0), "Dodge and Burn alpha coverage must not overlap");
    }
    assert(raised > 50, "Dodge should contain visible positive corrections");
    assert(lowered > 50, "Burn should contain visible negative corrections");
  });

  await test("single-layer mode makes one 'Dodge & Burn' layer", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    await generate(Object.assign({}, P, { separateLayers: false }), {});
    assert.deepStrictEqual(names(), ["Dodge & Burn"]);
    assert.strictEqual(world.puts.length, 1);
  });

  await test("large document: analysed at 1600 px, written in contiguous chunks (replace only on the first)", async () => {
    newWorld({ captureBuffers: false }); world.doc = makeDoc(12000, 9000);
    await generate(Object.assign({}, P, { separateLayers: false }), {});
    const ts = world.getPixelsCalls[0].opts.targetSize;
    assert.deepStrictEqual([ts.width, ts.height], [1600, 1200]);
    assert(world.puts.length > 1, "expected several chunks, got " + world.puts.length);
    let row = 0; world.puts.forEach((p, i) => { assert.strictEqual(p.top, row); assert.strictEqual(p.replace, i === 0); assert(p.bytes <= 24 * 1024 * 1024); row += p.rows; });
    assert.strictEqual(row, 9000);
    const strips = world.getPixelsCalls.filter(c => c.opts.sourceBounds);
    assert.strictEqual(strips.length, world.puts.length);
    strips.forEach(c => { assert(!c.opts.targetSize); assert.strictEqual(c.width, 12000); assert.strictEqual(c.opts.sourceBounds.top < c.opts.sourceBounds.bottom, true); });
  });

  await test("earlier result is hidden while sampling, and stays hidden after a new one is made", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    const old = { id: 50, name: GROUP_NAME, visible: true }; const other = { id: 51, name: "Background", visible: true };
    world.doc.layers = [old, other];
    const r = await generate(P, {});
    assert.deepStrictEqual(world.getPixelsCalls[0].prevVisible, [false, true]);
    const sourceReads = world.getPixelsCalls.filter(c => c.opts.sourceBounds);
    assert(sourceReads.length > 0);
    sourceReads.forEach(c => { assert.strictEqual(c.prevVisible[0], false); assert.strictEqual(c.prevVisible[1], false); });
    assert.strictEqual(old.visible, false); assert.strictEqual(other.visible, true);
    assert.strictEqual(r.hidPrevious, 1);
  });

  await test("nothing to correct: no layers, earlier result stays visible", async () => {
    newWorld(); world.doc = makeDoc(600, 400); world.image = (w, h) => { const d = new Uint8Array(w * h * 3); for (let i = 0; i < d.length; i += 3) { d[i] = 226 * 0.8; d[i + 1] = 180 * 0.8; d[i + 2] = 150 * 0.8; } return d; };
    const old = { id: 50, name: GROUP_NAME, visible: true }; world.doc.layers = [old];
    const r = await generate(P, {});
    assert(r.empty); assert.strictEqual(names().length, 0); assert.strictEqual(world.puts.length, 0); assert.strictEqual(old.visible, true);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", true]]);
  });

  await test("failure: history is rolled back, earlier result is made visible again, error surfaces", async () => {
    newWorld(); world.doc = makeDoc(600, 400); world.failGetPixels = true;
    const old = { id: 50, name: GROUP_NAME, visible: true }; world.doc.layers = [old];
    await assert.rejects(() => generate(P, {}), /boom/);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", false]]);
    assert.strictEqual(old.visible, true);
  });

  await test("invalid pixel buffer is disposed before the error is propagated", async () => {
    newWorld(); world.doc = makeDoc(600, 400); world.image = () => new Uint8Array(1);
    const old = { id: 50, name: GROUP_NAME, visible: true }; world.doc.layers = [old];
    await assert.rejects(() => generate(P, {}), /unexpected size/i);
    assert(world.events.some(e => e[0] === "dispose"), "pixel image data must be disposed");
    assert.strictEqual(old.visible, true);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", false]]);
  });

  await test("pixel buffer is disposed when the selection cannot be read", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    world.failGetSelection = true;
    await assert.rejects(() => generate(P, {}), e => e instanceof UserError && /no changes were made/i.test(e.message));
    assert(world.events.some(e => e[0] === "dispose"), "source pixel image data must be disposed after selection failure");
  });

  await test("pixel buffer is disposed when core analysis throws", async () => {
    newWorld(); world.doc = makeDoc(600, 400);
    const algo = require("../src/dodgeburn.js");
    const originalAnalyze = algo.analyze;
    algo.analyze = () => { throw new Error("synthetic analysis failure"); };
    try {
      await assert.rejects(() => generate(P, {}), /synthetic analysis failure/);
    } finally {
      algo.analyze = originalAnalyze;
    }
    assert(world.events.some(e => e[0] === "dispose"), "source pixel image data must be disposed after analysis failure");
  });

  await test("non-RGB and 32-bit documents are refused politely, before Photoshop is touched", async () => {
    newWorld(); world.doc = makeDoc(600, 400, { mode: "CMYKColorMode" });
    await assert.rejects(() => generate(P, {}), e => e instanceof UserError && /RGB/.test(e.message));
    world.doc = makeDoc(600, 400, { bitsPerChannel: "bitDepth32" });
    await assert.rejects(() => generate(P, {}), e => e instanceof UserError && /32-bit/.test(e.message));
    assert(!world.events.some(e => e[0] === "executeAsModal"));
    world.doc = null;
    await assert.rejects(() => generate(P, {}), e => e instanceof UserError);
  });

  await test("selection limits tonal changes while untouched pixels retain source luminance", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    const r = await generate(Object.assign({}, P, { skin: false }), {});
    assert(r.usedSelection);
    const source = world.getPixelsCalls.find(c => c.opts.sourceBounds).data;
    let leftChanged = 0, rightChanged = 0;
    for (const p of world.puts) {
      const step = p.components;
      for (let y = 0; y < p.rows; y += 7) for (let x = 0; x < p.width; x += 3) {
        const i = (y * p.width + x) * step;
        const s = (y * p.width + x) * 3;
        const base = Math.round(0.30 * source[s] + 0.59 * source[s + 1] + 0.11 * source[s + 2]);
        if (x < 380 && Math.abs(p.buf[i] - base) > 1) leftChanged++;
        else if (x > 420 && Math.abs(p.buf[i] - base) > 1) rightChanged++;
      }
    }
    assert(leftChanged > 20, "left " + leftChanged); assert.strictEqual(rightChanged, 0, "right " + rightChanged);
  });

  await test("selection read failure aborts instead of applying changes to the whole image", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    world.failGetSelection = true;
    const old = { id: 50, name: GROUP_NAME, visible: true }; world.doc.layers = [old];
    await assert.rejects(() => generate(P, {}), e => e instanceof UserError && /no changes were made/i.test(e.message));
    assert.strictEqual(names().length, 0);
    assert.strictEqual(world.puts.length, 0);
    assert.strictEqual(old.visible, true);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", false]]);
  });

  await test("RGBA document strips preserve the original alpha channel", async () => {
    newWorld({ sourceComponents: 4 }); world.doc = makeDoc(600, 400);
    await generate(Object.assign({}, P, { separateLayers: false }), {});
    const source = world.getPixelsCalls.find(c => c.opts.sourceBounds).data;
    assert(world.puts.length >= 1);
    world.puts.forEach(p => {
      assert.strictEqual(p.components, 4);
      for (let i = 0; i < source.length; i += 4) assert.strictEqual(p.buf[i + 3], source[i + 3]);
    });
  });

  await test("source-strip failure restores the earlier result and rolls back history", async () => {
    newWorld(); world.doc = makeDoc(600, 400); world.failSourceReads = true;
    const old = { id: 50, name: GROUP_NAME, visible: true }; world.doc.layers = [old];
    await assert.rejects(() => generate(P, {}), /boom/);
    assert.strictEqual(old.visible, true);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", false]]);
  });

  await test("selection is ignored when the option is off", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    const r = await generate(Object.assign({}, P, { useSelection: false }), {});
    assert.strictEqual(r.usedSelection, false);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
