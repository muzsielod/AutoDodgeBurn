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
    failGetPixels: false, failGetSelection: false, image: null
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
const mockPhotoshop = {
  get app() { return { get activeDocument() { return world.doc; } }; },
  constants: { BlendMode: { SOFTLIGHT: "softLight", PASSTHROUGH: "passThrough" } },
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
      world.getPixelsCalls.push({ opts: o, prevVisible: world.doc.layers.map(l => l.visible) });
      if (world.failGetPixels) throw new Error("boom");
      assert(o.targetSize && o.targetSize.width > 0 && o.targetSize.height > 0, "targetSize");
      assert.strictEqual(o.colorSpace, "RGB"); assert.strictEqual(o.componentSize, 8);
      const w = o.targetSize.width, h = o.targetSize.height;
      const data = world.image ? world.image(w, h) : skinPixels(w, h, true);
      return { imageData: { width: w, height: h, components: 3, colorProfile: "sRGB IEC61966-2.1", async getData() { return data; }, dispose() { world.events.push(["dispose"]); } }, sourceBounds: { left: 0, top: 0, right: w, bottom: h }, level: 0 };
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
      assert.strictEqual(o.colorSpace, "RGB"); assert.strictEqual(o.components, 3); assert.strictEqual(o.chunky, true);
      return { buf, o, dispose() {} };
    },
    async putPixels(o) {
      assert(o.layerID >= 100, "layerID");
      assert(o.imageData && o.imageData.buf, "imageData");
      world.puts.push({ layerID: o.layerID, replace: o.replace, top: o.targetBounds.top, left: o.targetBounds.left, rows: o.imageData.o.height, width: o.imageData.o.width, buf: o.imageData.buf });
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

  await test("default run: Dodge + Burn Soft Light layers, grouped, one history step", async () => {
    newWorld(); world.doc = makeDoc(1200, 800);
    const r = await generate(P, {});
    assert.deepStrictEqual(names(), ["Dodge", "Burn"]);
    world.events.filter(e => e[0] === "createPixelLayer").forEach(e => { assert.strictEqual(e[2], "softLight"); assert.strictEqual(e[3], true); });
    const grp = world.events.find(e => e[0] === "createLayerGroup");
    assert.deepStrictEqual(grp.slice(1), [GROUP_NAME, ["Dodge", "Burn"], "passThrough"]);
    assert.deepStrictEqual(world.events.filter(e => e[0] === "resumeHistory"), [["resumeHistory", true]]);
    assert.strictEqual(world.events[1][0], "suspendHistory");
    assert.strictEqual(world.puts.length, 2);
    world.puts.forEach(p => { assert.strictEqual(p.replace, true); assert.strictEqual(p.top, 0); assert.strictEqual(p.width, 1200); assert.strictEqual(p.rows, 800); });
    assert.strictEqual(r.layers, 2); assert(r.grouped);
    assert(world.events.some(e => e[0] === "dispose"), "image data must be disposed");
  });

  await test("Dodge layer only lightens, Burn layer only darkens, both stay near neutral elsewhere", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    await generate(P, {});
    const dodge = world.puts[0].buf, burn = world.puts[1].buf;
    let dMax = 0, dMin = 255, bMax = 0, bMin = 255;
    for (let i = 0; i < dodge.length; i += 3) { dMax = Math.max(dMax, dodge[i]); dMin = Math.min(dMin, dodge[i]); bMax = Math.max(bMax, burn[i]); bMin = Math.min(bMin, burn[i]); }
    assert(dMin >= 128 && dMax > 130, `dodge range ${dMin}..${dMax}`);
    assert(bMax <= 128 && bMin < 126, `burn range ${bMin}..${bMax}`);
    assert(dodge[0] === dodge[1] && dodge[1] === dodge[2], "gray");
  });

  await test("single-layer mode makes one 'Dodge & Burn' layer", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    await generate(Object.assign({}, P, { separateLayers: false }), {});
    assert.deepStrictEqual(names(), ["Dodge & Burn"]);
    assert.strictEqual(world.puts.length, 1);
  });

  await test("large document: analysed at 1600 px, written in contiguous chunks (replace only on the first)", async () => {
    newWorld(); world.doc = makeDoc(12000, 9000);
    await generate(Object.assign({}, P, { separateLayers: false }), {});
    const ts = world.getPixelsCalls[0].opts.targetSize;
    assert.deepStrictEqual([ts.width, ts.height], [1600, 1200]);
    assert(world.puts.length > 1, "expected several chunks, got " + world.puts.length);
    let row = 0; world.puts.forEach((p, i) => { assert.strictEqual(p.top, row); assert.strictEqual(p.replace, i === 0); assert(p.buf.length <= 48 * 1024 * 1024); row += p.rows; });
    assert.strictEqual(row, 9000);
  });

  await test("earlier result is hidden while sampling, and stays hidden after a new one is made", async () => {
    newWorld(); world.doc = makeDoc(900, 600);
    const old = { id: 50, name: GROUP_NAME, visible: true }; const other = { id: 51, name: "Background", visible: true };
    world.doc.layers = [old, other];
    const r = await generate(P, {});
    assert.deepStrictEqual(world.getPixelsCalls[0].prevVisible, [false, true]);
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

  await test("selection confines the correction to the selected half", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    const r = await generate(Object.assign({}, P, { skin: false }), {});
    assert(r.usedSelection);
    let leftChanged = 0, rightChanged = 0;
    for (const p of world.puts) for (let y = 0; y < p.rows; y += 7) for (let x = 0; x < p.width; x += 3) {
      const v = p.buf[(y * p.width + x) * 3]; if (v !== 128) { if (x < 380) leftChanged++; else if (x > 420) rightChanged++; }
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

  await test("selection is ignored when the option is off", async () => {
    newWorld(); world.doc = makeDoc(800, 400, { selection: { bounds: { left: 0, top: 0, right: 400, bottom: 400 } } });
    const r = await generate(Object.assign({}, P, { useSelection: false }), {});
    assert.strictEqual(r.usedSelection, false);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
