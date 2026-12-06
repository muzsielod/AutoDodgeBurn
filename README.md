# Auto Dodge & Burn (Photoshop plugin)

A one-click, non-destructive dodge & burn for portraits, in the spirit of Retouch4me's Dodge & Burn.
It looks at the skin, finds tones that are darker or brighter than their surroundings (under-eye
shadows, uneven patches, shiny spots, bumps) and writes two full-resolution **Luminosity** layers
(Dodge and Burn) inside a group. Each layer carries the source photo's fine luminance detail under
the correction, while Photoshop's Luminosity blend mode keeps the base photo's hue and saturation.
You can lower their opacity, paint on their masks or delete them.

Requires desktop Photoshop 24.2 (2023) or newer on Windows or macOS. UXP plugins do not run in
Photoshop on the iPad or in the web version.

## Install

**Option A - UXP Developer Tool (most reliable)**
1. Install the "UXP Developer Tool" from the Creative Cloud app, start Photoshop, then start the tool.
2. Click *Add Plugin* and choose `manifest.json` from this folder.
3. Click the "..." menu on the plugin row and choose *Load*.
   (Loaded this way, it stays until Photoshop closes. To keep it, choose *Package* in the same menu
   and double-click the `.ccx` it creates.)

**Option B - a packaged `.ccx` file**
There is currently no prebuilt `AutoDodgeBurn.ccx` in this repository. To create one, use the UXP Developer Tool:
choose *Package* from the plugin row's `...` menu, then double-click the generated `.ccx` file to install it.

Then open **Plugins > Auto Dodge & Burn**.

## Use

1. Open an RGB photo (8 or 16 bits per channel).
2. For the best result, select the skin first (Select Subject, Quick Selection, or
   Select > Color Range > Skin Tones). Without a selection the plugin finds skin tones by color.
3. Click **Generate dodge & burn**.
4. Compare with the group's eye icon. Lower the group's opacity if it is too strong.

Running it again hides the previous result and makes a new one. Each run is a single undo step.

## Settings

| Setting | What it does |
|---|---|
| Strength | How far tones are pulled toward an even look. |
| Dodge / Burn | Scale the lightening and the darkening separately (for example, dodge only to lift shadows). |
| Volume size | Size of the unevenness to fix, relative to the subject. Lower for small faces and group shots. |
| Protect detail | Higher keeps more of the natural shading and form; lower evens out more. |
| Use the selection | Limits the effect to the active selection (feathered a little). |
| Limit to skin tones | Ignores hair, clothes and background that are not skin-colored. Tolerance widens or narrows it. |
| Separate layers | Dodge and Burn on two layers, or one combined "Dodge & Burn" layer. |

## How it works (and how it differs from Retouch4me)

Retouch4me's plugin uses a trained neural network that recognises faces and knows what a retoucher
would do. This plugin has no such model; it uses a classical image-processing recipe:

1. Blur the luminance lightly to drop pores and hair strands.
2. Estimate what each pixel "should" be if the skin were even: an average over nearby flat pixels of
   similar tone. Steep edges (eyes, lips, brows, hairline) are kept out of the average, so they get no halos.
3. Dodge where the real tone is darker than that, burn where it is brighter. Large deviations are
   treated as real features and left alone.
4. Keep the signed correction map separate from the source image. During layer rendering, read the
   original composite in full-resolution strips, add the low-frequency correction to its native
   luminance detail, and write the result into grayscale layers using Photoshop's Luminosity blend
   mode. The photo's fine luminance texture is therefore carried into the layers instead of being
   replaced by a smooth gray surface; the base image supplies the original hue and saturation.

The analysis remains reduced to 1600 px on the long side. Only the final layer-rendering pass reads
the original pixels at full resolution, in bounded strips to control memory use.

Expect something more modest and less "semantic" than the AI version: it cannot tell an under-eye bag
from a cheek, only that a patch is darker than its surroundings.

## Limits

- RGB, 8 or 16 bits per channel. CMYK, Lab, grayscale and 32-bit documents are refused.
- It analyses the merged view of all visible layers.
- Skin detection by color can pick up hair or warm backgrounds; use a selection when that happens.

## Status

The repository includes synthetic tests for tonal correction, fine-detail retention in the rendered
layer buffer, selection boundaries, Soft Light math, full-resolution strip processing, alpha handling,
Photoshop API glue, and panel wiring. The Photoshop-facing tests use a mock of the UXP API; they do not
replace testing inside Photoshop. The new Luminosity rendering path still requires visual validation
inside Photoshop on real portraits before it can be considered accepted.

Tests (Node 20 recommended; run from the repository root):
```powershell
node tests/test_core.js
node tests/test_glue.js
node tests/test_ui.js
```
A GitHub Actions workflow runs the same commands on Windows and Ubuntu.

## Files

- `manifest.json`, `index.html`, `index.js` - the panel
- `src/generate.js` - everything that talks to Photoshop
- `src/dodgeburn.js` - the algorithm (plain JavaScript, no Photoshop dependency)

## Disclaimer

**Development status and validation.** Auto Dodge & Burn is experimental software under active development. Its tonal analysis, skin-colour heuristics, layer generation, and Photoshop UXP integration are not comprehensively validated on real-world portraits, all supported Photoshop versions, or all Windows and macOS configurations. The current mock-based tests do not substitute for testing inside the exact Photoshop installation you use.

**Image safety.** The plugin can produce unwanted, misleading, or visibly poor retouching results. It does not understand anatomy or photographic intent and may interpret natural shadows, highlights, or skin variation incorrectly. Work on a duplicate image, preserve an untouched original, inspect the generated layers and masks at full resolution, and do not rely on the output for commercial, evidentiary, identity, or other consequential purposes without independent review.

**No warranty or liability.** This software is provided “AS IS”, without warranties or guarantees of any kind. To the fullest extent permitted by applicable law, the author and contributors disclaim responsibility and liability for loss or damage arising from its installation, use, misuse, failure, or inability to operate, including damage to computers, Photoshop installations, documents, image files, data, or other products. Nothing in this notice excludes liability that cannot lawfully be excluded.

**Reuse and licensing.** Reuse, modification, and redistribution must comply with the repository's `LICENSE` and all applicable third-party licenses and notices. Preserve required copyright and attribution notices; public availability does not waive license obligations.

## License

Original project-authored source code and materials are licensed under **GNU GPL-2.0-or-later**; see `LICENSE`. Third-party dependencies and files carrying their own license or attribution notices remain under their respective terms.
