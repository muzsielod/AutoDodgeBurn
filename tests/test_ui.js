"use strict";
// Smoke test for the panel wiring (index.html ids <-> index.js) with a tiny fake DOM.
const fs = require("fs"), path = require("path"), assert = require("assert"), Module = require("module");
const root = path.join(__dirname, "..", "AutoDodgeBurn");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const ids = [...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
const needed = ["strength", "dodge", "burn", "volume", "protect", "skinTolerance", "useSelection", "skin", "separateLayers", "go", "status"];
needed.forEach(id => assert(ids.includes(id), "index.html is missing #" + id));
assert(/<script src="index\.js">/.test(html), "index.html must load index.js");

const els = {}; const handlers = {};
function fake(id) {
  const initial = (html.match(new RegExp('id="' + id + '"[^>]*\\svalue="([^"]*)"')) || [])[1];
  const checked = new RegExp('id="' + id + '"[^>]*checked').test(html);
  return els[id] = { id, value: initial !== undefined ? initial : "", checked, disabled: false, textContent: "", className: "", addEventListener(t, f) { (handlers[id] = handlers[id] || {})[t] = f; } };
}
global.document = { getElementById: id => els[id] || fake(id) };
const store = {}; global.localStorage = { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } };
let setupArg = null, calls = [];
const generateStub = { UserError: class UserError extends Error {}, async generate(params, hooks) { calls.push(params); hooks.status("Reading the image..."); return { layers: 2, grouped: true, usedSelection: false, ms: 1234 }; } };
const orig = Module._load;
Module._load = function (req) {
  if (req === "uxp") return { entrypoints: { setup(a) { setupArg = a; } } };
  if (req === "./src/generate.js") return generateStub;
  return orig.apply(this, arguments);
};
require(path.join(root, "index.js"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
assert(setupArg.panels[manifest.entrypoints[0].id], "panel id in entrypoints.setup must match manifest");

(async () => {
  assert.strictEqual(els.skinTolerance.disabled, false);
  els.skin.checked = false; handlers.skin.change(); assert.strictEqual(els.skinTolerance.disabled, true);
  els.skin.checked = true; handlers.skin.change();
  document.getElementById("strength").value = "55";
  await handlers.go.click();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].strength, 55); assert.strictEqual(calls[0].dodge, 100); assert.strictEqual(calls[0].skin, true);
  assert(/Done in 1\.2 s: 2 layers in the Auto Dodge & Burn group\./.test(els.status.textContent), els.status.textContent);
  assert.strictEqual(els.go.disabled, false);
  assert(JSON.parse(store["autoDodgeBurn.settings.v1"]).strength === 55, "settings saved");
  // errors show in the panel
  generateStub.generate = async () => { throw new generateStub.UserError("Open a photo first."); };
  await handlers.go.click();
  assert.strictEqual(els.status.textContent, "Open a photo first."); assert.strictEqual(els.status.className, "error");
  generateStub.generate = async () => { throw new Error("kaput"); };
  await handlers.go.click();
  assert(/Something went wrong: kaput/.test(els.status.textContent));
  console.log("  ok   panel wiring: ids, settings, status, errors\n\n1 passed");
})().catch(e => { console.log("  FAIL " + e.message); process.exitCode = 1; });
