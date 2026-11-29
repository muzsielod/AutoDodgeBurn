"use strict";

const uxp = require("uxp");
const generator = require("./src/generate.js");

const SLIDERS = ["strength", "dodge", "burn", "volume", "protect", "skinTolerance"];
const CHECKS = ["useSelection", "skin", "separateLayers"];
const DEFAULTS = {
  strength: 80, dodge: 100, burn: 100, volume: 30, protect: 50, skinTolerance: 50,
  useSelection: true, skin: true, separateLayers: true
};
const STORE_KEY = "autoDodgeBurn.settings.v1";

let busy = false;

function el(id) { return document.getElementById(id); }

function readParams() {
  const params = {};
  SLIDERS.forEach(function (id) { params[id] = Number(el(id).value); });
  CHECKS.forEach(function (id) { params[id] = !!el(id).checked; });
  return params;
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(readParams())); } catch (e) { /* storage is optional */ }
}

function resetSettings() {
  SLIDERS.forEach(function (id) { el(id).value = DEFAULTS[id]; });
  CHECKS.forEach(function (id) { el(id).checked = DEFAULTS[id]; });
  syncSkinControls();
  saveSettings();
  setStatus("Settings restored to defaults.");
}

function restoreSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (!saved) return;
    SLIDERS.forEach(function (id) { if (typeof saved[id] === "number") el(id).value = saved[id]; });
    CHECKS.forEach(function (id) { if (typeof saved[id] === "boolean") el(id).checked = saved[id]; });
  } catch (e) { /* ignore */ }
}

function setStatus(text, kind) {
  const box = el("status");
  box.textContent = text;
  box.className = kind || "";
}

function syncSkinControls() {
  el("skinTolerance").disabled = !el("skin").checked;
}

function describe(result) {
  if (result.empty) {
    return "Nothing needed correcting with these settings. Try a higher strength, a larger volume size, "
      + (result.usedSelection ? "or a bigger selection." : "or turn off the skin-tone limit.");
  }
  const secs = (result.ms / 1000).toFixed(1);
  let text = "Done in " + secs + " s: " + result.layers + (result.layers === 1 ? " layer" : " layers")
    + (result.grouped ? " in the Auto Dodge & Burn group." : ".");
  if (result.usedSelection) text += " Limited to your selection.";
  if (result.hidPrevious) text += " The previous result is hidden.";
  return text;
}

async function onGenerate() {
  if (busy) return;
  busy = true;
  el("go").disabled = true;
  setStatus("Working...");
  saveSettings();
  try {
    const result = await generator.generate(readParams(), { status: function (t) { setStatus(t); } });
    setStatus(describe(result));
  } catch (e) {
    console.error(e);
    if (e instanceof generator.UserError) setStatus(e.message, "error");
    else setStatus("Something went wrong: " + (e && e.message ? e.message : e) + " (details are in the UXP Developer Tool log)", "error");
  } finally {
    busy = false;
    el("go").disabled = false;
  }
}

el("go").addEventListener("click", onGenerate);
el("reset").addEventListener("click", resetSettings);
el("skin").addEventListener("change", syncSkinControls);
restoreSettings();
syncSkinControls();

uxp.entrypoints.setup({
  panels: {
    autoDodgeBurnPanel: {
      show: function () { /* nothing to refresh */ }
    }
  }
});
