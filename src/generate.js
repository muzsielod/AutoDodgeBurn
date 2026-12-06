"use strict";
/*
 * Photoshop side of Auto Dodge & Burn.
 * Reads the image, runs the core algorithm (dodgeburn.js), then writes full-resolution
 * texture-bearing luminosity layers. Everything that talks to Photoshop lives in this file.
 */
const photoshop = require("photoshop");
const algo = require("./dodgeburn.js");

const app = photoshop.app;
const core = photoshop.core;
const imaging = photoshop.imaging;
const constants = photoshop.constants || {};

const WORK_MAX = 1600;                    // long side of the analysis image (detection remains unchanged)
const RENDER_BYTES = 24 * 1024 * 1024;    // combined source/output buffers per full-resolution strip
const GROUP_NAME = "Auto Dodge & Burn";
const HISTORY_NAME = "Auto Dodge & Burn";

const BLEND_LUMINOSITY = (constants.BlendMode && constants.BlendMode.LUMINOSITY) || "luminosity";
const BLEND_PASSTHROUGH = (constants.BlendMode && constants.BlendMode.PASSTHROUGH) || "passThrough";

/* An error whose message is meant for the person using the panel. */
class UserError extends Error {}

function pause() { return new Promise(function (resolve) { setTimeout(resolve, 0); }); }

/* Dispose Photoshop-owned image data without masking the original operation error. */
function disposeImageData(imageData) {
  if (!imageData) return;
  try { imageData.dispose(); } catch (e) { console.warn("Auto Dodge & Burn: image-data cleanup failed.", e); }
}

function checkDocument(doc) {
  if (!/rgb/i.test(String(doc.mode))) {
    throw new UserError("This document is not in RGB mode. Use Image > Mode > RGB Color first.");
  }
  if (/32|thirtytwo/i.test(String(doc.bitsPerChannel))) {
    throw new UserError("32-bit documents are not supported. Switch to 8 or 16 bits per channel.");
  }
}

/* Top-level layers/groups left by an earlier run. */
function findPrevious(doc) {
  const found = [];
  try {
    const layers = doc.layers || [];
    for (let i = 0; i < layers.length; i++) {
      const name = layers[i].name;
      if (typeof name === "string" && name.indexOf(GROUP_NAME) === 0) found.push(layers[i]);
    }
  } catch (e) { /* ignore */ }
  return found;
}

function hasSelection(doc) {
  try { const sel = doc.selection; return !!(sel && sel.bounds); } catch (e) { return false; }
}

/* The active selection as a 0..1 map at the analysis size, or null if there is none / it cannot be read. */
async function readSelectionMask(doc, fw, fh, lw, lh) {
  let result = null;
  let disposed = false;
  try {
    result = await imaging.getSelection({
      documentID: doc.id,
      sourceBounds: { left: 0, top: 0, right: fw, bottom: fh },
      targetSize: { width: lw, height: lh }
    });
    const im = result.imageData;
    if (im.width !== lw || im.height !== lh) {
      throw new UserError("Photoshop returned a selection mask with unexpected dimensions. The image was not changed.");
    }
    const data = await im.getData({ chunky: true });
    const step = im.components || 1;
    const mask = new Float32Array(lw * lh);
    let sum = 0;
    for (let i = 0; i < mask.length; i++) { const v = data[i * step] / 255; mask[i] = v; sum += v; }
    im.dispose();
    disposed = true;
    if (sum <= 0) {
      throw new UserError("The active selection could not be read. The image was not changed.");
    }
    return mask;
  } catch (e) {
    if (!disposed && result && result.imageData) {
      try { result.imageData.dispose(); } catch (disposeError) { /* ignore cleanup errors */ }
    }
    if (e instanceof UserError) throw e;
    console.warn("Auto Dodge & Burn: could not read the active selection.", e);
    throw new UserError("Could not read the active selection, so no changes were made. Try reselecting the area and run again.");
  }
}

function hasDirectionalChange(deltaMap, direction) {
  for (let i = 0; i < deltaMap.length; i++) {
    const d = deltaMap[i];
    if (direction === "dodge" && d > 0.0005) return true;
    if (direction === "burn" && d < -0.0005) return true;
    if (direction === "both" && Math.abs(d) > 0.0005) return true;
  }
  return false;
}

/*
 * Write a native-resolution luminosity layer in bounded strips. The current composite is
 * sampled while previous results and all newly-created output layers are hidden, so the
 * layer contains the unmodified source luminance plus only its own correction.
 */
async function writeLuminanceMap(doc, layer, deltaMap, direction, lw, lh, fw, fh, profile) {
  const axisX = algo.makeAxis(lw, fw);
  const axisY = algo.makeAxis(lh, fh);
  // Source and destination are both RGB(A); budget for two 4-component buffers per strip.
  const rows = Math.max(1, Math.min(fh, Math.floor(RENDER_BYTES / (fw * 8))));
  for (let y0 = 0, strip = 0; y0 < fh; y0 += rows, strip++) {
    const y1 = Math.min(fh, y0 + rows);
    const sourceResult = await imaging.getPixels({
      documentID: doc.id,
      sourceBounds: { left: 0, top: y0, right: fw, bottom: y1 },
      colorSpace: "RGB",
      componentSize: 8,
      applyAlpha: false
    });
    const sourceImage = sourceResult.imageData;
    try {
      if (!sourceImage || sourceImage.width !== fw || sourceImage.height !== y1 - y0) {
        throw new UserError("Photoshop returned an unexpected full-resolution pixel strip. No result was applied.");
      }
      const stride = sourceImage.components;
      if (stride !== 3 && stride !== 4) {
        throw new UserError("Photoshop returned an unsupported pixel layout. No result was applied.");
      }
      const sourceData = await sourceImage.getData({ chunky: true });
      const expected = fw * (y1 - y0) * stride;
      if (sourceData.length !== expected) {
        throw new UserError("Photoshop returned incomplete full-resolution pixels. No result was applied.");
      }
      const buffer = new Uint8Array(fw * (y1 - y0) * 4);
      algo.upsampleLuminanceStrip(
        deltaMap, sourceData, stride, lw, axisX, axisY, fw, y0, y1, direction, buffer
      );
      const options = {
        width: fw,
        height: y1 - y0,
        components: 4,
        colorSpace: "RGB",
        chunky: true
      };
      const sourceProfile = String(sourceImage.colorProfile || profile || "")
        .replace(/\s*\((?:linear)[^)]*\)\s*$/i, "");
      if (sourceProfile) options.colorProfile = sourceProfile;
      const imageData = await imaging.createImageDataFromBuffer(buffer, options);
      try {
        await imaging.putPixels({
          documentID: doc.id,
          layerID: layer.id,
          imageData: imageData,
          replace: strip === 0,
          targetBounds: { left: 0, top: y0 },
          commandName: HISTORY_NAME
        });
      } finally {
        imageData.dispose();
      }
    } finally {
      disposeImageData(sourceImage);
    }
    await pause();
  }
}

async function run(doc, params, ctx, say) {
  const started = Date.now();
  const progress = function (value, label) {
    try { ctx.reportProgress({ value: value, commandName: label }); } catch (e) { /* optional */ }
  };
  const alive = function () { if (ctx.isCancelled) throw new UserError("Cancelled."); };

  const fw = Math.round(doc.width);
  const fh = Math.round(doc.height);
  const scale = Math.min(1, WORK_MAX / Math.max(fw, fh));
  const tw = Math.max(8, Math.round(fw * scale));
  const th = Math.max(8, Math.round(fh * scale));

  // Look at the image without the result of an earlier run, so runs do not stack up.
  const previous = findPrevious(doc);
  const wasVisible = previous.map(function (l) { return l.visible; });
  previous.forEach(function (l) { l.visible = false; });

  say("Reading the image...");
  progress(0.05, "Reading the image");
  let img = null;
  let selectionMask = null;
  let data = null;
  let readSucceeded = false;
  try {
    const res = await imaging.getPixels({
      documentID: doc.id,
      targetSize: { width: tw, height: th },
      colorSpace: "RGB",
      componentSize: 8,
      applyAlpha: true
    });
    img = res.imageData;
    data = await img.getData({ chunky: true });
    if (img.width * img.height * img.components !== data.length) {
      throw new Error("Photoshop returned pixel data of an unexpected size.");
    }
    if (params.useSelection !== false && hasSelection(doc)) {
      selectionMask = await readSelectionMask(doc, fw, fh, img.width, img.height);
    }
    readSucceeded = true;
  } finally {
    let visibilityRestored = false;
    try {
      previous.forEach(function (l, i) { l.visible = wasVisible[i]; });
      visibilityRestored = true;
    } finally {
      if (!readSucceeded || !visibilityRestored) {
        disposeImageData(img);
        img = null;
        data = null;
      }
    }
  }

  const lw = img.width;
  const lh = img.height;
  const stride = img.components;
  const profile = String(img.colorProfile || "").replace(/\s*\((?:linear)[^)]*\)\s*$/i, "");

  let maps;
  try {
    alive();
    say("Finding uneven tones...");
    progress(0.15, "Finding uneven tones");
    await pause();
    alive();
    maps = algo.analyze(data, lw, lh, stride, Object.assign({}, params, { mask: selectionMask }));
  } finally {
    // Photoshop image data is host-owned and can be large. Release it even when
    // analysis throws or the operation is cancelled before analysis starts.
    disposeImageData(img);
    img = null;
    data = null;
  }
  alive();

  if (maps.empty) {
    return { layers: 0, empty: true, usedSelection: !!selectionMask, ms: Date.now() - started };
  }

  // Keep the accepted detection/correction map intact; only the Photoshop rendering changes.
  const jobs = [];
  if (params.separateLayers === false) {
    jobs.push({ name: "Dodge & Burn", direction: "both" });
  } else {
    if (hasDirectionalChange(maps.delta, "dodge")) jobs.push({ name: "Dodge", direction: "dodge" });
    if (hasDirectionalChange(maps.delta, "burn")) jobs.push({ name: "Burn", direction: "burn" });
  }

  const made = [];
  let keepPreviousHidden = false;
  try {
    // The full-resolution strips must come from the original composite, not a prior result.
    previous.forEach(function (l) { l.visible = false; });
    for (let j = 0; j < jobs.length; j++) {
      alive();
      say("Writing the " + jobs[j].name + " layer...");
      progress(0.35 + 0.55 * (j / jobs.length), "Writing the " + jobs[j].name + " layer");
      const layer = await doc.createPixelLayer({
        name: jobs[j].name,
        opacity: 100,
        fillNeutral: true,
        blendMode: BLEND_LUMINOSITY
      });
      // Keep every generated layer hidden until both maps are complete. Otherwise a
      // later source strip could sample an already-written Dodge layer.
      layer.visible = false;
      await writeLuminanceMap(doc, layer, maps.delta, jobs[j].direction, lw, lh, fw, fh, profile);
      made.push(layer);
    }

    made.forEach(function (l) { l.visible = true; });

    // Tidy up: one pass-through group, and hide what an earlier run left behind.
    let grouped = false;
    try {
      const group = await doc.createLayerGroup({ name: GROUP_NAME, fromLayers: made, blendMode: BLEND_PASSTHROUGH });
      if (String(group.blendMode).toLowerCase() !== "passthrough") group.blendMode = BLEND_PASSTHROUGH;
      grouped = true;
    } catch (e) {
      console.warn("Auto Dodge & Burn: could not group the layers.", e);
      made.forEach(function (l) { try { l.name = GROUP_NAME + " - " + l.name; } catch (err) { /* ignore */ } });
    }
    previous.forEach(function (l) { l.visible = false; });
    keepPreviousHidden = true;

    progress(1, "Done");
    return {
      layers: made.length,
      grouped: grouped,
      hidPrevious: previous.length,
      usedSelection: !!selectionMask,
      workSize: [lw, lh],
      ms: Date.now() - started
    };
  } finally {
    if (!keepPreviousHidden) {
      previous.forEach(function (l, i) { l.visible = wasVisible[i]; });
    }
  }

}

/*
 * Generate the dodge & burn layers for the active document.
 * params: see dodgeburn.DEFAULTS plus { useSelection, separateLayers }
 * hooks : { status(text) }
 */
async function generate(params, hooks) {
  const say = (hooks && hooks.status) || function () {};
  const doc = app.activeDocument;
  if (!doc) throw new UserError("Open a photo first.");
  checkDocument(doc);

  let summary = null;
  await core.executeAsModal(async function (ctx) {
    const host = ctx.hostControl;
    const suspension = await host.suspendHistory({ documentID: doc.id, name: HISTORY_NAME });
    let ok = false;
    try {
      summary = await run(doc, params, ctx, say);
      ok = true;
    } finally {
      await host.resumeHistory(suspension, ok);   // one history step; rolled back if anything failed
    }
  }, { commandName: HISTORY_NAME });
  return summary;
}

module.exports = { generate: generate, UserError: UserError, GROUP_NAME: GROUP_NAME };
