'use strict'

// Headless checks on the real src/core.js. No Electron, no network, no API key.
// Run: npm run verify

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { PDFDocument } = require('pdf-lib')

const {
  toPoints, sizeToPoints, renderSizeFor, aspectFor, aspectStrain, ratioLabel, pngSize, drawRect, buildPdf,
  slugify, today, SIZE_PRESETS, dpiAdvice, classifyFailure, generateInstruction,
  watermarkTiles, watermarkSvg, pixelCanvas, EXPORT_FORMATS, CMYK_CAPABLE,
  upscalePlan, stickerLayout, stickerImageRect
} = require('../src/core')
const { codexVersionCheck, CODEX_TESTED, isNewerVersion, releaseHighlights, supportMessage, printPageSetup, isPrintCancel, settledFiles } = require('../src/core')
const cutline = require('../src/cutline')
const { PDFName, PDFDict } = require('pdf-lib')

const tests = []
const test = (name, fn) => tests.push({ name, fn })
const near = (actual, expected, tolerance = 0.01) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ~${expected}, got ${actual}`)

// --- Units -----------------------------------------------------------------
// A shop that works in inches must get the same fidelity as one working in mm.

test('every unit converts to points', () => {
  near(toPoints(210, 'mm', 300), 595.28)
  near(toPoints(21, 'cm', 300), 595.28)
  near(toPoints(8.5, 'in', 300), 612)
  near(toPoints(1200, 'px', 300), 288)
  near(toPoints(1200, 'px', 72), 1200) // px is DPI-relative, everything else is not
})

test('unknown units fail loudly rather than silently defaulting to mm', () => {
  assert.throws(() => toPoints(10, 'furlong', 300), /Unknown unit/)
})

test('page size is correct in every unit', () => {
  const cases = [
    [{ w: 210, h: 297, unit: 'mm' }, 595.28, 841.89],
    [{ w: 8.5, h: 11, unit: 'in' }, 612, 792],
    [{ w: 10, h: 15, unit: 'cm' }, 283.46, 425.2],
    [{ w: 1200, h: 1800, unit: 'px', dpi: 300 }, 288, 432]
  ]
  for (const [size, wPt, hPt] of cases) {
    const points = sizeToPoints(size)
    near(points.wPt, wPt, 0.02)
    near(points.hPt, hPt, 0.02)
  }
})

test('landscape swaps the two numbers instead of re-rounding them', () => {
  const portrait = sizeToPoints({ w: 210, h: 297, unit: 'mm' })
  const landscape = sizeToPoints({ w: 210, h: 297, unit: 'mm', landscape: true })
  assert.equal(landscape.wPt, portrait.hPt)
  assert.equal(landscape.hPt, portrait.wPt)
})

test('a zero or negative size is refused before it reaches the API', () => {
  assert.throws(() => sizeToPoints({ w: 0, h: 297, unit: 'mm' }), /greater than zero/)
  assert.throws(() => sizeToPoints({ w: -5, h: 297, unit: 'mm' }), /greater than zero/)
})

// --- Render size -----------------------------------------------------------
// Aspect-driven so custom sizes work without anyone maintaining a lookup table.

// The image tool has no size argument, so the brief asks for the page's own
// proportions. Rounding every job to one of three shapes is what used to tell a
// 10 × 2 ft banner operator the piece could not be rendered at all.
test('the render size carries the page aspect, whatever the unit', () => {
  const ratioOf = (size) => {
    const { wPt, hPt } = sizeToPoints(size)
    const [w, h] = renderSizeFor(wPt, hPt).split('x').map(Number)
    return { asked: w / h, page: wPt / hPt }
  }
  for (const size of [
    { w: 210, h: 297, unit: 'mm' },
    { w: 8.5, h: 11, unit: 'in', landscape: true },
    { w: 210, h: 210, unit: 'mm' },
    { w: 1200, h: 1800, unit: 'px', dpi: 300 },
    { w: 10, h: 2, unit: 'ft' }
  ]) {
    const { asked, page } = ratioOf(size)
    near(asked, page, page * 0.01)
  }
})

test('every preset asks for its own shape, including the long ones', () => {
  for (const preset of SIZE_PRESETS) {
    const { wPt, hPt } = sizeToPoints(preset)
    const [w, h] = renderSizeFor(wPt, hPt).split('x').map(Number)
    assert.ok(w > 0 && h > 0, preset.id)
    near(w / h, wPt / hPt, (wPt / hPt) * 0.01)
  }
})

test('a ratio reads as whole numbers where the page really is one', () => {
  assert.equal(ratioLabel(5), '5:1')
  assert.equal(ratioLabel(4), '4:1')
  assert.equal(ratioLabel(1.5), '3:2')
  assert.equal(ratioLabel(1), '1:1')
  // A4 is √2, and calling that "2:3" was a rounding the brief passed on to Codex.
  assert.equal(ratioLabel(210 / 297), '1:1.41')
})

test('a very thin page never reads as "0:1" in the brief', () => {
  // Rounding a ratio under 1:50 to a whole numerator gives 0, and "Aspect
  // ratio 0:1" is the one label Codex cannot act on.
  for (const ratio of [1 / 60, 1 / 200, 0.0199, 0.001]) {
    const label = ratioLabel(ratio)
    assert.ok(!label.startsWith('0:'), `${ratio} produced ${label}`)
    assert.match(label, /^1:\d/)
  }
  assert.equal(ratioLabel(1 / 60), '1:60.00')
})

// The picker opens a new optgroup every time `group` changes as it walks the
// list, so a group split across the array shows the same heading twice. This is
// the only thing keeping preset order honest as the catalogue grows.
test('preset groups stay contiguous so the picker cannot repeat a heading', () => {
  const seen = []
  let previous = null
  for (const preset of SIZE_PRESETS) {
    if (preset.group === previous) continue
    assert.ok(!seen.includes(preset.group), `${preset.group} appears in two separate runs`)
    seen.push(preset.group)
    previous = preset.group
  }
})

test('preset ids are unique, or settings restore the wrong page', () => {
  const ids = SIZE_PRESETS.map((p) => p.id)
  assert.equal(new Set(ids).size, ids.length)
})

// --- Shape strain ----------------------------------------------------------
// Asking for the page's shape is not the same as getting it — a 5:1 brief came
// back 2.5:1 in testing. So strain is measured against the image that actually
// landed, and says what fill will crop or fit will leave white. Judging it from
// the page alone is what produced a warning for shapes the model renders fine.

test('an image that matches the page costs nothing', () => {
  const { wPt, hPt } = sizeToPoints({ w: 10, h: 2, unit: 'ft' })
  assert.ok(!aspectStrain(wPt, hPt, 2804, 561).severe, 'a 5:1 image on a 5:1 page is exact')
})

test('an image the model shaped differently is flagged with what it costs', () => {
  const { wPt, hPt } = sizeToPoints({ w: 10, h: 2, unit: 'ft' })
  // The measured miss: a 5:1 brief came back 1983 × 793.
  const strain = aspectStrain(wPt, hPt, 1983, 793)
  assert.equal(strain.severe, true)
  assert.equal(strain.lossPct, 50, 'half a 5:1 page is lost to a 2.5:1 image')
})

test('strain refuses to judge without an image rather than clearing it', () => {
  const { wPt, hPt } = sizeToPoints({ w: 10, h: 2, unit: 'ft' })
  // The trap: NaN >= 1.3 is false, so a caller that forgot the image used to
  // get a confident "nothing wrong here" on a page the model may have missed.
  assert.equal(aspectStrain(wPt, hPt), null)
  assert.equal(aspectStrain(wPt, hPt, 0, 0), null)
  assert.equal(aspectStrain(wPt, hPt, 2804, undefined), null)
})

test('a small difference is not worth a banner', () => {
  const { wPt, hPt } = sizeToPoints({ w: 210, h: 297, unit: 'mm' })
  assert.ok(!aspectStrain(wPt, hPt, 1055, 1491).severe, 'the shape that was asked for')
  assert.ok(!aspectStrain(wPt, hPt, 1024, 1536).severe, 'close enough not to nag')
})

// --- The brief Codex is given ----------------------------------------------
// The instruction is the whole contract with the agent. Every line here exists
// because its absence cost a job: artwork drawn in matplotlib, a stray file in
// the folder counted as a variant, a reference image copied in beside the real
// output.

const A4 = aspectFor(595.28, 841.89)

test('without a reference the brief says nothing about one', () => {
  const brief = generateInstruction('a red mountain', A4, ['01.png', '02.png'])
  assert.match(brief, /Generate 2 DIFFERENT images/)
  assert.match(brief, /Subject: a red mountain/)
  assert.ok(!/reference/i.test(brief), 'a reference must not be implied when none was attached')
})

test('an attached reference is described, bounded, and kept out of the folder', () => {
  const brief = generateInstruction('a red mountain', A4, ['01.png'], true)
  assert.match(brief, /reference image is attached/i)
  // Without this the agent follows the reference's shape and the page crops.
  assert.match(brief, /aspect ratio above still win/i)
  // Every .png in the job folder is counted as a finished variant, so a copied
  // reference would be handed back to the operator as generated artwork.
  assert.match(brief, /Do not save, copy or reproduce the reference/i)
})

test('several references are counted, combined, and all kept out of the folder', () => {
  const brief = generateInstruction('a red mountain', A4, ['01.png'], 3)
  assert.match(brief, /3 reference images are attached/i)
  assert.match(brief, /Combine them/i)
  assert.match(brief, /aspect ratio above still win/i)
  assert.match(brief, /Do not save, copy or reproduce the reference files/i)
  // A count of one reads exactly like the single-reference brief.
  assert.equal(generateInstruction('x', A4, ['01.png'], 1), generateInstruction('x', A4, ['01.png'], true))
  assert.ok(!/reference/i.test(generateInstruction('x', A4, ['01.png'], 0)))
})

test('the brief forbids distorting content to fill the frame', () => {
  const { wPt, hPt } = sizeToPoints({ w: 10, h: 2, unit: 'ft' })
  const brief = generateInstruction('a menu banner', aspectFor(wPt, hPt), ['01.png'])
  // Told only the shape, the model stretched a 5:1 banner to fit: the QR code
  // came back 136 × 61 px — an oval — and the type twice its natural width.
  // These two lines are what made a measured circle land at 411 × 414.
  assert.match(brief, /circles perfectly circular/i)
  assert.match(brief, /Do NOT stretch, squash or distort/i)
  // Every page gets them; distortion is never wanted on something being printed.
  assert.match(generateInstruction('x', aspectFor(595.28, 841.89), ['01.png']), /circles perfectly circular/i)
})

test('the aspect ratio is stated whether or not a reference is attached', () => {
  for (const withRef of [false, true]) {
    assert.match(generateInstruction('x', A4, ['01.png'], withRef), /Aspect ratio 1:1\.41/)
  }
})

// --- Upscaling ----------------------------------------------------------------
// Real-ESRGAN takes ~90 s an image, so the plan decides whether to pay that at
// all, and how far: to the DPI the page wants, never past the model's 4×.

test('an A4 render is upscaled just far enough to reach 300 DPI', () => {
  const { wPt, hPt } = sizeToPoints({ w: 210, h: 297, unit: 'mm' })
  const plan = upscalePlan(1055, 1491, wPt, hPt)
  assert.equal(plan.needed, true)
  assert.equal(plan.dpi, 128)
  assert.equal(plan.reachedDpi, 300)
  assert.equal(plan.height, 3508)
})

test('a banner is capped at 4× even when that falls short', () => {
  const { wPt, hPt } = sizeToPoints({ w: 10, h: 2, unit: 'ft' })
  const plan = upscalePlan(2500, 500, wPt, hPt)
  assert.equal(plan.factor, 4)
  assert.deepEqual([plan.width, plan.height], [10000, 2000])
  assert.ok(plan.reachedDpi < plan.want)
})

test('an image that already meets the page is left alone', () => {
  const { wPt, hPt } = sizeToPoints({ w: 210, h: 297, unit: 'mm' })
  assert.equal(upscalePlan(4000, 5600, wPt, hPt).needed, false)
  // Within 5% is not worth a 90-second wait.
  assert.equal(upscalePlan(2420, 3420, wPt, hPt).needed, false)
})

// --- Failure classification ------------------------------------------------
// Generation runs for minutes, so a wrong verdict here is expensive: retrying a
// cause that cannot change makes the operator wait twice as long for the same
// message. This is the observed Windows failure — the sandbox refused the image
// tool's save while shell writes in the same run succeeded.

test('a sandbox refusal stops the run instead of retrying into the same wall', () => {
  const verdict = classifyFailure('Unable to save: the workspace is read-only.')
  assert.equal(verdict.fatal, true)
  assert.match(verdict.message, /OneDrive/, 'the message has to name where to move the folder')
})

test('causes that cannot change on a second attempt are all fatal', () => {
  for (const raw of [
    'stream error: 401 unauthorized',
    'You are not logged in. Run codex login.',
    'rate limit exceeded, try again later',
    'I cannot create that image — it violates the content policy',
    'EACCES: permission denied, open /jobs/01.png',
    'request to api.openai.com failed, reason: ENOTFOUND'
  ]) {
    assert.equal(classifyFailure(raw).fatal, true, raw)
  }
})

test('a Codex that rejects our flags is fatal and says to update Codex', () => {
  for (const raw of [
    "error: unexpected argument '--ignore-user-config' found",
    'error: Found argument \'--ephemeral\' which wasn\'t expected, or isn\'t valid in this context',
    'unknown option --sandbox'
  ]) {
    const verdict = classifyFailure(raw)
    assert.equal(verdict.fatal, true, raw)
    assert.match(verdict.message, /npm install -g @openai\/codex@latest/, raw)
  }
})

test('Codex older than the tested version warns; same or newer does not', () => {
  assert.equal(codexVersionCheck(`codex-cli ${CODEX_TESTED}`).status, 'ok')
  assert.equal(codexVersionCheck('codex-cli 0.166.9', '0.167.0').status, 'old')
  assert.match(codexVersionCheck('codex-cli 0.120.0', '0.167.0').message, /older than Printshop was tested with \(0\.167\.0\)/)
  assert.equal(codexVersionCheck('codex-cli 0.167.1', '0.167.0').status, 'newer')
  assert.equal(codexVersionCheck('codex-cli 1.0.0', '0.167.0').status, 'newer')
  assert.equal(codexVersionCheck('codex-cli 0.200.0', '0.167.0').message, '')
  assert.equal(codexVersionCheck('something else').status, 'unknown')
  assert.equal(codexVersionCheck('').status, 'unknown')
})

test('the new-version notice fires only for a strictly later release', () => {
  assert.equal(isNewerVersion('v1.2.0', '1.1.0'), true)
  assert.equal(isNewerVersion('v1.10.0', '1.9.3'), true, 'compared as numbers, not text')
  assert.equal(isNewerVersion('v1.1.0', '1.1.0'), false)
  assert.equal(isNewerVersion('v1.0.9', '1.1.0'), false)
  assert.equal(isNewerVersion('', '1.1.0'), false)
  assert.equal(isNewerVersion('latest', '1.1.0'), false)
})

test('a one-off slip is worth a second attempt', () => {
  // Codex drawing with matplotlib instead of the image model is the classic
  // deviation, and asking again usually lands on the image model.
  assert.equal(classifyFailure('I drew the poster with matplotlib and saved it').fatal, false)
  assert.equal(classifyFailure('').fatal, false, 'an unexplained failure has earned no verdict yet')
  assert.equal(classifyFailure('killed', { timedOut: true }).fatal, false)
})

test('a partly finished job says what was kept', () => {
  const { message } = classifyFailure('rate limit exceeded', { saved: 3, wanted: 4 })
  assert.match(message, /3 of 4 images was kept/)
  assert.doesNotMatch(classifyFailure('rate limit exceeded', { saved: 0, wanted: 4 }).message, /kept/)
})

test('shape strain reports how much artwork is actually lost', () => {
  const { wPt, hPt } = sizeToPoints(SIZE_PRESETS.find((p) => p.id === 'banner4x10'))
  // A 4 × 10 ft page is 2.5:1 and the brief asks for that. If Codex answers 3:2
  // anyway, the page is 1.67× longer than the image it has to be filled with.
  const { lossPct, stretch } = aspectStrain(wPt, hPt, 1536, 1024)
  near(stretch, 1.667, 0.01)
  assert.equal(lossPct, 40)
})

// --- Resolution advice -----------------------------------------------------
// A bunting read from across a room and a flyer in the hand cannot share one
// threshold, or the app either cries wolf on banners or stays quiet on flyers.

test('required DPI relaxes as the printed piece gets bigger', () => {
  const at = (id) => {
    const preset = SIZE_PRESETS.find((p) => p.id === id)
    const { wPt, hPt } = sizeToPoints(preset)
    return dpiAdvice(wPt, hPt, 0)
  }
  const a5 = at('a5').warn
  const a2 = at('a2').warn
  const bunting = at('bunting2x5').warn
  const banner = at('banner4x10').warn
  assert.ok(a5 > a2, `A5 (${a5}) should demand more than A2 (${a2})`)
  assert.ok(a2 > bunting, `A2 (${a2}) should demand more than a bunting (${bunting})`)
  assert.ok(bunting >= banner, `bunting (${bunting}) should not demand less than a banner (${banner})`)
})

test('a 1536 px render is judged fine on a banner and short on a flyer', () => {
  const verdict = (id) => {
    const preset = SIZE_PRESETS.find((p) => p.id === id)
    const { wPt, hPt } = sizeToPoints(preset)
    const { pxW, pxH } = aspectFor(wPt, hPt)
    const dpi = 72 / Math.max(wPt / pxW, hPt / pxH)
    return { dpi, ...dpiAdvice(wPt, hPt, dpi) }
  }
  const a6 = verdict('a6')
  assert.ok(a6.ok, `A6 at ${a6.dpi.toFixed(0)} DPI should pass`)
  assert.ok(!a6.good, 'but 247 DPI is still under the 300 an in-hand piece wants — do not claim otherwise')
  assert.ok(!verdict('a2').ok, 'A2 from a 1536 px render is genuinely too soft')
  const banner = verdict('banner4x10')
  assert.ok(!banner.ok, `a 4×10 ft banner at ${banner.dpi.toFixed(0)} DPI must still be flagged`)
})

test('feet convert like every other unit', () => {
  near(toPoints(1, 'ft', 300), 72 * 12)
  const { wPt, hPt } = sizeToPoints({ w: 2, h: 5, unit: 'ft' })
  near(wPt, 1728)
  near(hPt, 4320)
})

// --- Codex handoff ---------------------------------------------------------
// Codex is told an orientation and a ratio in words, so those words must match
// the geometry — a portrait page described as landscape produces a wrong crop.

test('the aspect handed to Codex agrees with the page it will be printed on', () => {
  const describe = (size) => {
    const { wPt, hPt } = sizeToPoints(size)
    return aspectFor(wPt, hPt)
  }
  const a4 = describe({ w: 210, h: 297, unit: 'mm' })
  assert.equal(a4.orientation, 'portrait')
  assert.equal(a4.ratio, '1:1.41', 'A4 is √2 — calling it 2:3 asked Codex for a shape the page is not')
  assert.ok(a4.pxW < a4.pxH, 'portrait must not hand over landscape pixels')

  // The case that started this: a 10 × 2 ft banner is a shape the model will
  // compose for, so the brief has to name it rather than round it to 3:2.
  const banner = describe({ w: 10, h: 2, unit: 'ft' })
  assert.equal(banner.orientation, 'landscape')
  assert.equal(banner.ratio, '5:1')
  near(banner.pxW / banner.pxH, 5, 0.05)

  const wide = describe({ w: 11, h: 8.5, unit: 'in' })
  assert.equal(wide.orientation, 'landscape')
  assert.ok(wide.pxW > wide.pxH)

  const square = describe({ w: 210, h: 210, unit: 'mm' })
  assert.equal(square.orientation, 'square')
  assert.equal(square.ratio, '1:1')
})

test('image dimensions are read from the file, never assumed', () => {
  const real = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  assert.deepEqual(pngSize(real), { width: 1024, height: 1024 })
  assert.equal(pngSize(Buffer.from('not a png')), null)
  assert.equal(pngSize(Buffer.alloc(0)), null)
})

// --- Placement -------------------------------------------------------------
// The point of the two modes: fit must never crop, fill must never leave white.

test('fit contains the image and touches exactly one pair of edges', () => {
  const r = drawRect(1024, 1536, 595.28, 841.89, 'fit')
  assert.ok(r.width <= 595.28 + 0.01 && r.height <= 841.89 + 0.01, 'fit must not overflow the page')
  const touchesWidth = Math.abs(r.width - 595.28) < 0.01
  const touchesHeight = Math.abs(r.height - 841.89) < 0.01
  assert.ok(touchesWidth || touchesHeight, 'fit must be as large as the page allows')
})

test('fill covers the page so no white edge is printed', () => {
  const r = drawRect(1024, 1536, 595.28, 841.89, 'fill')
  assert.ok(r.width >= 595.28 - 0.01 && r.height >= 841.89 - 0.01, 'fill must cover the page')
})

test('both modes centre the image and preserve its aspect ratio', () => {
  for (const mode of ['fit', 'fill']) {
    const r = drawRect(1024, 1536, 612, 792, mode)
    near(r.x + r.width / 2, 306, 0.01)
    near(r.y + r.height / 2, 396, 0.01)
    near(r.width / r.height, 1024 / 1536, 0.0001)
  }
})

test('fit and fill genuinely differ on a mismatched aspect', () => {
  const fit = drawRect(1024, 1536, 612, 792, 'fit')
  const fill = drawRect(1024, 1536, 612, 792, 'fill')
  assert.ok(Math.abs(fit.width - fill.width) > 1, 'the two modes produced the same placement')
})

// --- PDF -------------------------------------------------------------------

test('the written PDF really is the requested page size', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const cases = [
    [{ w: 210, h: 297, unit: 'mm' }, 595.28, 841.89],
    [{ w: 8.5, h: 11, unit: 'in' }, 612, 792],
    [{ w: 10, h: 15, unit: 'cm' }, 283.46, 425.2],
    [{ w: 1200, h: 1800, unit: 'px', dpi: 300 }, 288, 432]
  ]
  for (const [size, wPt, hPt] of cases) {
    const reloaded = await PDFDocument.load(await buildPdf(image, size, 'fill'))
    assert.equal(reloaded.getPageCount(), 1)
    const page = reloaded.getPage(0).getSize()
    near(page.width, wPt, 0.02)
    near(page.height, hPt, 0.02)
  }
})

// --- Watermark -------------------------------------------------------------
// A proof mark that misses part of the page, or that a crop removes, is no mark.

test('watermark tiles cover the whole page, not just the middle', () => {
  const w = 595.28
  const h = 841.89
  const tiles = watermarkTiles(w, h, 120, 40)
  assert.ok(tiles.length > 4, `expected a tiled mark, got ${tiles.length} tile(s)`)
  assert.ok(tiles.some((t) => t.y < h / 3), 'nothing near the bottom')
  assert.ok(tiles.some((t) => t.y > (h * 2) / 3), 'nothing near the top')
  assert.ok(tiles.some((t) => t.x > w / 2), 'nothing on the right half')
})

test('watermark tile count scales with the page, and stays bounded', () => {
  const small = watermarkTiles(283, 425, 60, 20).length
  const large = watermarkTiles(841, 1190, 60, 20).length
  assert.ok(large > small, 'a bigger page should take more tiles')
  assert.ok(large < 5000, `runaway tile count: ${large}`)
})

test('watermark text is XML-escaped so it cannot break the SVG', () => {
  const svg = watermarkSvg(400, 600, 'Bob & "Sons" <Ltd>')
  assert.ok(svg.includes('&amp;') && svg.includes('&quot;') && svg.includes('&lt;'))
  assert.ok(!/<text[^>]*>[^<]*<Ltd>/.test(svg), 'raw angle brackets leaked into markup')
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'))
})

// --- Export targets --------------------------------------------------------

test('raster exports are sized to the page at the chosen DPI', () => {
  const { wPt, hPt } = sizeToPoints({ w: 210, h: 297, unit: 'mm' })
  assert.deepEqual(pixelCanvas(wPt, hPt, 300), { width: 2480, height: 3508 }) // A4 @300
  assert.deepEqual(pixelCanvas(wPt, hPt, 150), { width: 1240, height: 1754 })
  const tiny = pixelCanvas(1, 1, 1)
  assert.ok(tiny.width >= 1 && tiny.height >= 1, 'must never produce a zero-pixel canvas')
})

test('CMYK is offered only where the format can actually hold it', () => {
  assert.ok(!CMYK_CAPABLE.includes('png'), 'PNG has no CMYK colour space')
  for (const format of CMYK_CAPABLE) assert.ok(EXPORT_FORMATS.includes(format))
})

test('a watermarked PDF stays one page at the requested size', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 210, h: 297, unit: 'mm' }
  const plain = await buildPdf(image, size, 'fill')
  const marked = await buildPdf(image, size, 'fill', { text: 'PROOF' })

  const reloaded = await PDFDocument.load(marked)
  assert.equal(reloaded.getPageCount(), 1)
  near(reloaded.getPage(0).getSize().width, 595.28, 0.02)
  assert.ok(marked.length > plain.length, 'the watermark added no content')
})

// --- Naming ----------------------------------------------------------------

test('slugs stay filesystem-safe and never end up empty', () => {
  assert.equal(slugify('A red mountain, at sunrise!'), 'a-red-mountain-at-sunrise')
  assert.equal(slugify('   '), 'artwork')
  assert.equal(slugify('日本語のみ'), 'artwork')
  assert.ok(slugify('x'.repeat(200)).length <= 32)
  assert.ok(!/[/\\:]/.test(slugify('a/b\\c:d')))
})

test('date folders sort chronologically', () => {
  assert.equal(today(new Date(2026, 7, 4)), '2026-08-04')
})


// --- Cut lines -------------------------------------------------------------
// A cutter keys on the spot colour's name, so the name, the geometry and the
// sheet maths are what a print shop would check before trusting a file.

// RGBA canvas: white, with filled discs drawn in black.
function canvasWithDiscs (w, h, discs) {
  const rgba = new Uint8Array(w * h * 4).fill(255)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (discs.some(([cx, cy, r]) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r)) {
        const o = (y * w + x) * 4
        rgba[o] = rgba[o + 1] = rgba[o + 2] = 0
      }
    }
  }
  return rgba
}

test('a contour cut sits the chosen border outside the artwork', () => {
  const w = 200
  const rgba = canvasWithDiscs(w, w, [[100, 100, 50]])
  const mask = cutline.subjectMask(rgba, w, w)
  // 200 px across 100 pt: 0.5 pt per px; a 2 mm border is ~11.3 px.
  const rect = { x: 0, y: 0, width: 100, height: 100 }
  const offset = 2 * cutline.MM
  const { path, pieces } = cutline.contourCutPath({ mask, width: w, height: w }, rect, offset)
  assert.equal(pieces, 1)
  const radii = path.filter((c) => c[0] !== 'Z').map(([, x, y]) => Math.hypot(x - 50, y - 50))
  const expected = 25 + offset // disc radius 50 px = 25 pt
  for (const r of radii) near(r, expected, 0.9)
})

test('white inside the artwork does not punch a hole in the cut', () => {
  const w = 120
  const rgba = canvasWithDiscs(w, w, [[60, 60, 40]])
  // A white eye in the middle of the black disc.
  for (let y = 50; y < 70; y++) for (let x = 50; x < 70; x++) rgba.fill(255, (y * w + x) * 4, (y * w + x) * 4 + 3)
  const mask = cutline.subjectMask(rgba, w, w)
  assert.equal(mask[60 * w + 60], 1, 'interior white was treated as background')
  const { path } = cutline.contourCutPath({ mask, width: w, height: w }, { x: 0, y: 0, width: 120, height: 120 }, 3)
  assert.equal(path.filter((c) => c[0] === 'Z').length, 1)
})

test('parts close together share one outline; specks are dropped', () => {
  const w = 300
  // Two discs 6 px apart, plus a 1 px speck far away.
  const rgba = canvasWithDiscs(w, w, [[90, 150, 50], [196, 150, 50], [290, 10, 1]])
  const mask = cutline.subjectMask(rgba, w, w)
  const out = cutline.contourCutPath({ mask, width: w, height: w }, { x: 0, y: 0, width: 150, height: 150 }, 2 * cutline.MM)
  assert.equal(out.pieces, 1)
  assert.equal(out.ignored, 1)
})

// Codex often answers "on plain white" with cream or a pale tint, and a
// generated sticker sheet has every design already drawn with its own border.
function tinted (rgba, [r, g, b]) {
  for (let o = 0; o < rgba.length; o += 4) {
    if (rgba[o] === 255) { rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b }
  }
  return rgba
}

test('a contour finds the artwork on a cream background, not only on white', () => {
  const w = 200
  const rgba = tinted(canvasWithDiscs(w, w, [[100, 100, 40]]), [254, 245, 225])
  assert.deepEqual(cutline.edgeColour(rgba, w, w), [254, 245, 225])
  const mask = cutline.subjectMask(rgba, w, w)
  let filled = 0
  for (const v of mask) filled += v
  // The disc, about π·40², and none of the cream around it.
  near(filled / (Math.PI * 40 * 40), 1, 0.05)
})

test('a sticker drawn a shade lighter than its cream paper stays one piece', () => {
  const w = 200
  // A cream page, a 50 px light sticker border ringed by a tan outline, and the
  // design inside it. The border differs from the paper by 15 in blue only.
  const rgba = new Uint8Array(w * w * 4)
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - 100, y - 100)
      const c = d <= 30 ? [40, 20, 10] : d <= 48 ? [254, 242, 210] : d <= 50 ? [221, 167, 103] : [254, 245, 225]
      rgba.set([...c, 255], (y * w + x) * 4)
    }
  }
  const mask = cutline.subjectMask(rgba, w, w)
  // The whole sticker, drawn border included, is subject.
  assert.equal(mask[100 * w + 100 + 40], 1)
  assert.equal(mask[100 * w + 100 + 60], 0)
})

test('designs on a generated sheet each get their own cut', () => {
  const w = 400
  // Four designs well apart on cream, as a 2 × 2 sticker sheet comes back.
  const rgba = tinted(canvasWithDiscs(w, w, [[100, 100, 60], [300, 100, 60], [100, 300, 60], [300, 300, 60]]), [254, 245, 225])
  const mask = cutline.subjectMask(rgba, w, w)
  const out = cutline.contourCutPath({ mask, width: w, height: w }, { x: 0, y: 0, width: 400, height: 400 }, 2 * cutline.MM)
  assert.equal(out.pieces, 4)
})

test('designs drawn closer than twice the border keep cuts apart instead of merging', () => {
  const w = 300
  // At 1 pt per px a 2 mm border is 5.67 px, and grown and closed it reaches
  // about 10 px out. A 15 px gap is wider than two borders (11 px), so these
  // are two designs, but their grown borders would overlap: the space
  // between them is split instead of the outlines merging.
  const rgba = canvasWithDiscs(w, w, [[80, 150, 50], [195, 150, 50]])
  const mask = cutline.subjectMask(rgba, w, w)
  const out = cutline.contourCutPath({ mask, width: w, height: w }, { x: 0, y: 0, width: 300, height: 300 }, 2 * cutline.MM)
  assert.equal(out.pieces, 2)
  // No point of the left cut crosses into the right one's half.
  const loops = []
  let current = []
  for (const c of out.path) {
    if (c[0] === 'Z') { loops.push(current); current = [] } else current.push(c[1])
  }
  const [left, right] = loops.sort((a, b) => Math.min(...a) - Math.min(...b))
  assert.ok(Math.max(...left) < Math.min(...right), 'the two cuts overlap')
})

test('a blank image refuses a contour cut instead of cutting nothing', () => {
  const w = 50
  const mask = cutline.subjectMask(new Uint8Array(w * w * 4).fill(255), w, w)
  assert.throws(() => cutline.contourCutPath({ mask, width: w, height: w }, { x: 0, y: 0, width: 50, height: 50 }, 3), /No artwork/)
})

test('shape cuts land on the trim edge', () => {
  const xs = (p) => p.filter((c) => c[0] !== 'Z').flatMap((c) => c.slice(1).filter((_, i) => i % 2 === 0))
  const rect = cutline.shapeCutPath('rect', 100, 60)
  assert.deepEqual([Math.min(...xs(rect)), Math.max(...xs(rect))], [0, 100])
  const circle = cutline.shapeCutPath('circle', 80, 80)
  near(Math.min(...xs(circle)), 0)
  near(Math.max(...xs(circle)), 80)
  assert.throws(() => cutline.shapeCutPath('contour', 10, 10), /Not a shape/)
})

test('heart, star and hexagon cuts fill the trim box and close', () => {
  for (const kind of ['heart', 'star', 'hexagon']) {
    const path = cutline.shapeCutPath(kind, 90, 60)
    const pts = path.filter((c) => c[0] !== 'Z')
    const xs = pts.map((c) => c[1])
    const ys = pts.map((c) => c[2])
    near(Math.min(...xs), 0); near(Math.max(...xs), 90)
    near(Math.min(...ys), 0); near(Math.max(...ys), 60)
    assert.equal(path[0][0], 'M')
    assert.equal(path[path.length - 1][0], 'Z')
    assert.ok(cutline.CUT_KINDS.includes(kind))
    assert.ok(cutline.cutBrief(kind).join(' ').includes(kind))
  }
})

test('sheets tile the most stickers and keep the margins', () => {
  const size = { w: 50, h: 50, unit: 'mm' }
  const cut = { bleedPt: cutline.BLEED_PT, sheet: 'a4' }
  const a4 = stickerLayout(size, cut)
  // 54 mm cells, 4 mm gap, 10 mm margins: 3 across 190 mm, 4 down 277 mm.
  assert.equal(a4.count, 12)
  for (const c of a4.cells) {
    assert.ok(c.x >= cutline.SHEET_MARGIN_PT - 0.01 && c.y >= cutline.SHEET_MARGIN_PT - 0.01)
    assert.ok(c.x + a4.cellW <= a4.pageW - cutline.SHEET_MARGIN_PT + 0.01)
  }
  assert.equal(stickerLayout(size, { ...cut, sheet: 'a3plus' }).count, 40)
  // A long sticker turns the sheet landscape if more fit that way.
  const bumper = stickerLayout({ w: 300, h: 75, unit: 'mm' }, { ...cut, sheet: 'a3' })
  assert.ok(bumper.pageW > bumper.pageH)
  assert.throws(() => stickerLayout({ w: 400, h: 400, unit: 'mm' }, cut), /too big/)
})

test('a sticker PDF carries the cut as a CutContour spot colour, with trim and bleed', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const cut = { kind: 'rounded', sheet: 'single', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('rounded', wPt, hPt) }
  const doc = await PDFDocument.load(await buildPdf(image, size, 'fill', null, 'rgb', cut))
  const page = doc.getPage(0)
  near(page.getSize().width, wPt + 2 * cutline.BLEED_PT, 0.02)
  near(page.getTrimBox().width, wPt, 0.02)
  near(page.getTrimBox().x, cutline.BLEED_PT, 0.02)
  const spaces = page.node.Resources().lookup(PDFName.of('ColorSpace'), PDFDict)
  const sep = doc.context.lookup(spaces.get(PDFName.of('CutContour'))).toString()
  assert.match(sep, /\/Separation \/CutContour \/DeviceCMYK/)

  const sheet = await PDFDocument.load(await buildPdf(image, size, 'fill', null, 'rgb', { ...cut, sheet: 'a3' }))
  near(sheet.getPage(0).getSize().width, 297 * cutline.MM, 0.05)
})

test('cutting marks match the CutterPro plugin rectangle for rectangle', () => {
  const MM = cutline.MM
  const mm = (r) => [r.x, r.y, r.w, r.h].map((v) => Math.round(v / MM * 1000) / 1000)
  // ThAddFourLMark2 with margin 10 on a 210 mm wide page, in mm, y up.
  const W = 210 * MM
  assert.deepEqual(cutline.sheetMarks(W, 297 * MM).map(mm), [
    [10, 10, 1, 20], [10, 10, 20, 1],
    [199, 10, 1, 20], [180, 10, 20, 1],
    [10, 200, 1, 20], [10, 210, 5, 1],
    [199, 200, 1, 20], [195, 210, 5, 1]
  ])
  // The upper bars sit by the fixed 280 mm gap, not the paper height.
  assert.deepEqual(cutline.sheetMarks(W, 420 * MM).map(mm)[4], [10, 200, 1, 20])
  // Margin 30: top of the bar at 280 - 50 - 30 = 200.
  assert.deepEqual(cutline.sheetMarks(W, 297 * MM, 30 * MM).map(mm).slice(0, 6), [
    [30, 30, 1, 20], [30, 30, 20, 1],
    [179, 30, 1, 20], [160, 30, 20, 1],
    [30, 180, 1, 20], [30, 190, 5, 1]
  ])
})

test('stickers keep clear of the marks and the header', () => {
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const base = { kind: 'circle', sheet: 'a3', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('circle', wPt, hPt) }
  const header = { name: 'SHOP', label: '', phone: '', logo: null, qr: null }
  const L = stickerLayout(size, { ...base, marks: true, header })
  const m = L.margins
  near(m.left, 20 * cutline.MM)
  near(m.right, 20 * cutline.MM)
  assert.ok(m.bottom >= 15 * cutline.MM)
  assert.ok(m.top >= 29 * cutline.MM - 0.01)
  for (const c of L.cells) {
    assert.ok(c.x >= m.left - 0.01 && c.x + L.cellW <= L.pageW - m.right + 0.01)
    assert.ok(c.y >= m.bottom - 0.01 && c.y + L.cellH <= L.header.y + 0.01)
  }
  assert.equal(L.marks.length, 8)
  // Off by default on a single sticker.
  assert.equal(stickerLayout(size, { ...base, sheet: 'single', marks: true }).marks.length, 0)
})

test('the mark distance from the edge moves the marks and the stickers with it', () => {
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const base = { kind: 'circle', sheet: 'a3', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('circle', wPt, hPt), marks: true }
  const near10 = stickerLayout(size, { ...base, markInsetPt: 10 * cutline.MM })
  const far = stickerLayout(size, { ...base, markInsetPt: 30 * cutline.MM })
  near(far.marks[0].x, 30 * cutline.MM)
  near(far.marks[0].y, 30 * cutline.MM)
  assert.ok(far.count < near10.count, `${far.count} should be fewer than ${near10.count}`)
  for (const c of far.cells) assert.ok(c.x >= far.margins.left - 0.01 && c.y >= far.margins.bottom - 0.01)
  // Out-of-range values are clamped, never trusted.
  near(cutline.clampInset(0), 3 * cutline.MM)
  near(cutline.clampInset(999 * cutline.MM), 40 * cutline.MM)
})

test('staggered rows fit more round stickers and never overlap', () => {
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const base = { kind: 'circle', sheet: 'a3', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('circle', wPt, hPt), marks: true }
  const grid = stickerLayout(size, base)
  const stag = stickerLayout(size, { ...base, pattern: 'staggered' })
  assert.equal(stag.pattern, 'staggered')
  assert.ok(stag.count > grid.count, `staggered ${stag.count} vs grid ${grid.count}`)
  // Bleed circles stay apart by at least the gap; nothing crosses the margins.
  const r = stag.cellW / 2
  for (let i = 0; i < stag.cells.length; i++) {
    const a = stag.cells[i]
    assert.ok(a.x >= stag.margins.left - 0.01 && a.x + stag.cellW <= stag.pageW - stag.margins.right + 0.01)
    assert.ok(a.y >= stag.margins.bottom - 0.01 && a.y + stag.cellH <= stag.pageH - stag.margins.top + 0.01)
    for (let j = i + 1; j < stag.cells.length; j++) {
      const b = stag.cells[j]
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 2 * r + cutline.SHEET_GAP_PT - 0.01)
    }
  }
  // Squares and rectangles ignore the request and stay on the grid.
  const rect = { kind: 'rounded', sheet: 'a3', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('rounded', wPt, hPt), pattern: 'staggered' }
  assert.equal(stickerLayout(size, rect).pattern, 'grid')
})

test('rectangle stickers tile without rotating and keep their shape', () => {
  const size = { w: 90, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const L = stickerLayout(size, { kind: 'rounded', sheet: 'a4', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('rounded', wPt, hPt), marks: true })
  near(L.cellW, wPt + 2 * cutline.BLEED_PT)
  near(L.cellH, hPt + 2 * cutline.BLEED_PT)
  assert.ok(L.count >= 4)
  assert.ok(SIZE_PRESETS.some((p) => p.id === 'stickerrect9050'))
})

test('a marked sheet PDF fills the marks in the plugin black and the header in process black', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const header = { name: 'ECO GLOBAL PRINTING', label: 'Untuk Tempahan:', phone: '013-712 9937', logo: image, qr: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] } }
  const cut = { kind: 'circle', sheet: 'a3', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('circle', wPt, hPt), marks: true, header }
  const doc = await PDFDocument.load(await buildPdf(image, size, 'fill', null, 'rgb', cut))
  const page = doc.getPage(0)
  const content = page.node.normalizedEntries().Contents
  const streams = (content.asArray ? content.asArray() : [content]).map((ref) => doc.context.lookup(ref))
  const { inflateSync } = require('node:zlib')
  const text = streams.map((st) => {
    const raw = Buffer.from(st.getContents())
    try { return inflateSync(raw).toString('latin1') } catch { return raw.toString('latin1') }
  }).join('\n')
  assert.match(text, /0\.05 0\.07 0\.09 1 k/)
  assert.match(text, /0 0 0 1 k/)

  await assert.rejects(
    buildPdf(image, size, 'fill', null, 'rgb', { ...cut, header: { ...header, name: '印刷店' } }),
    /characters the built-in fonts can't print/
  )
})

async function headerPdfText (header, sheet = 'a4') {
  const { buildHeaderProof } = require('../src/core')
  const doc = await PDFDocument.load(await buildHeaderProof(sheet, header))
  const page = doc.getPage(0)
  const content = page.node.normalizedEntries().Contents
  const streams = (content.asArray ? content.asArray() : [content]).map((ref) => doc.context.lookup(ref))
  const { inflateSync } = require('node:zlib')
  return streams.map((st) => {
    const raw = Buffer.from(st.getContents())
    try { return inflateSync(raw).toString('latin1') } catch { return raw.toString('latin1') }
  }).join('\n')
}

test('header height moves the stickers down and is clamped', () => {
  const tall = cutline.sheetMargins({ header: true, headerHeightPt: 25 * cutline.MM })
  const short = cutline.sheetMargins({ header: true, headerHeightPt: 10 * cutline.MM })
  near(tall.top - short.top, 15 * cutline.MM)
  near(cutline.clampHeaderHeight(100 * cutline.MM), 30 * cutline.MM)
  near(cutline.clampHeaderHeight(2 * cutline.MM), 10 * cutline.MM)
  const box = cutline.headerBox(595, 842, tall, 25 * cutline.MM)
  near(box.h, 25 * cutline.MM)
})

test('header layouts, colour and extra lines all reach the PDF', async () => {
  const base = { name: 'ECO GLOBAL', tagline: 'Siap 1 jam', label: 'Untuk Tempahan:', phone: '013-712 9937', extra: '@ecoglobal', logo: null, qr: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] }, heightPt: 18 * cutline.MM }
  for (const layout of ['brand-left', 'brand-right', 'brand-centre']) {
    const text = await headerPdfText({ ...base, layout })
    assert.match(text, /Tj/)
  }
  // Brand colour as RGB; black stays process black.
  const red = await headerPdfText({ ...base, color: '#cc0000' })
  assert.match(red, /0\.8 0 0 rg/)
  const black = await headerPdfText({ ...base, color: '#000000' })
  assert.match(black, /0 0 0 1 k/)
  // Times is a different built-in font from Helvetica.
  const { buildHeaderProof } = require('../src/core')
  const times = await PDFDocument.load(await buildHeaderProof('a4', { ...base, font: 'times' }))
  const fonts = times.getPage(0).node.Resources().lookup(PDFName.of('Font'), PDFDict)
  const names = fonts.values().map((ref) => times.context.lookup(ref).get(PDFName.of('BaseFont')).toString())
  assert.ok(names.some((n) => /Times/.test(n)), names.join(','))
})

test('the Settings header preview matches the printed layout', async () => {
  const { headerPreview } = require('../src/core')
  const base = { name: 'ECO GLOBAL', tagline: 'Siap 1 jam', label: 'Untuk Tempahan:', phone: '013-712 9937', extra: '@ecoglobal', logo: null, qr: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] }, heightPt: 18 * cutline.MM }
  for (const layout of ['brand-left', 'brand-right', 'brand-centre']) {
    const p = await headerPreview('a4', { ...base, layout })
    near(p.h, 18 * cutline.MM)
    assert.strictEqual(p.texts.length, 5)
    for (const t of p.texts) {
      assert.ok(t.x >= -0.01 && t.x + t.width <= p.w + 0.01, `${layout}: ${t.text} inside the strip`)
      assert.ok(t.y > 0 && t.y <= p.h + 0.01, `${layout}: ${t.text} baseline inside the strip`)
    }
    // QR is a square the strip's height, flush with the top.
    near(p.qr.size, p.h)
    near(p.qr.y, 0)
  }
  assert.strictEqual((await headerPreview('a4', { ...base, color: 'nope' })).color, '#000000')
})

test('a font file lets the header print non-Latin names', async () => {
  const candidates = ['/System/Library/Fonts/Supplemental/Arial Unicode.ttf', '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf']
  const file = candidates.find((f) => fs.existsSync(f))
  if (!file) return // no CJK font on this machine; covered on the dev Mac
  const { buildHeaderProof } = require('../src/core')
  const bytes = await buildHeaderProof('a4', { name: '环球印刷', phone: '013-712 9937', label: '', logo: null, qr: null, fontBytes: fs.readFileSync(file) })
  assert.ok(bytes.length > 1000)
})

test('the contour trace and the PDF place the image identically', () => {
  // Same numbers in, same rectangle out — the cut cannot drift off the art.
  const r = stickerImageRect(1024, 1536, 100, 150, 'fill', 5)
  const d = drawRect(1024, 1536, 110, 160, 'fill')
  near(r.x, d.x - 5)
  near(r.width, d.width)
})

test('the brief asks for plain white behind a contour sticker', () => {
  const aspect = aspectFor(142, 142)
  assert.match(generateInstruction('a cat', aspect, ['01.png'], 0, 'contour'), /pure white/)
  assert.match(generateInstruction('a cat', aspect, ['01.png'], 0, 'circle'), /circle/)
  assert.doesNotMatch(generateInstruction('a cat', aspect, ['01.png']), /sticker/)
})

test('artwork drawn to the edge is shrunk so its border still fits', () => {
  const w = 100
  // A disc touching every edge of the image.
  const mask = cutline.subjectMask(canvasWithDiscs(w, w, [[50, 50, 50]]), w, w)
  const rect = { x: 0, y: 0, width: 100, height: 100 }
  const { rect: placed, scale } = cutline.fitContourRect({ mask, width: w, height: w }, rect, 5, { w: 100, h: 100 })
  assert.ok(scale < 1)
  const { path } = cutline.contourCutPath({ mask, width: w, height: w }, placed, 5, { w: 100, h: 100 })
  const xs = path.filter((c) => c[0] !== 'Z').map((c) => c[1])
  assert.ok(Math.min(...xs) > -0.01 && Math.max(...xs) < 100.01)
  // Untouched when it already fits.
  const small = cutline.subjectMask(canvasWithDiscs(w, w, [[50, 50, 20]]), w, w)
  assert.equal(cutline.fitContourRect({ mask: small, width: w, height: w }, rect, 5, { w: 100, h: 100 }).scale, 1)
})

// --- Licence ---------------------------------------------------------------

const licence = require('../src/licence')
const nodeCrypto = require('node:crypto')
const testKeys = () => {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ed25519')
  return { privateKey, pub: publicKey.export({ format: 'jwk' }).x }
}

test('a signed licence key verifies offline and carries its tier', () => {
  const { privateKey, pub } = testKeys()
  const key = licence.signLicence({ email: 'kedai@example.com', tier: 'pro', name: 'Kedai Cetak', issued: '2026-11-23', id: 'abcd1234' }, privateKey)
  assert.match(key, /^PS1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  const got = licence.verifyLicence(key, pub)
  assert.equal(got.email, 'kedai@example.com')
  assert.equal(got.tier, 'pro')
  assert.equal(got.machines, 1)
  assert.equal(got.issued, '2026-11-23')
  assert.deepEqual(got.features, ['cut', 'sheets', 'upscale', 'cmyk'])
  // Pasted from WhatsApp: wrapped across lines, padded with spaces.
  const wrapped = `  ${key.slice(0, 40)}\n${key.slice(40, 90)} \r\n${key.slice(90)}  `
  assert.equal(licence.verifyLicence(wrapped, pub).id, 'abcd1234')
})

test('a forged, tampered or foreign licence key is refused', () => {
  const { privateKey, pub } = testKeys()
  const key = licence.signLicence({ email: 'a@b.co', tier: 'basic' }, privateKey)
  const [prefix, body, sig] = key.split('.')
  // Upgrading yourself to Pro by editing the payload breaks the signature.
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), tier: 'pro' })).toString('base64url')
  assert.throws(() => licence.verifyLicence(`${prefix}.${forged}.${sig}`, pub), /not valid/)
  // Signed by somebody else's private key.
  assert.throws(() => licence.verifyLicence(key, testKeys().pub), /not valid/)
  // Not a key at all.
  for (const junk of ['', 'hello', 'PS2.a.b', `${prefix}.${body}`]) assert.throws(() => licence.verifyLicence(junk, pub), /not a Printshop licence key/)
  assert.throws(() => licence.verifyLicence(`${prefix}.${body}.${sig.slice(0, -4)}`, pub), /not valid/)
  // A key for a tier this version does not know asks for an update.
  const future = Buffer.from(JSON.stringify({ v: 2, tier: 'enterprise', email: 'a@b.co' })).toString('base64url')
  const futureSig = nodeCrypto.sign(null, Buffer.from(`PS1.${future}`), privateKey).toString('base64url')
  assert.throws(() => licence.verifyLicence(`PS1.${future}.${futureSig}`, pub), /newer Printshop/)
  assert.throws(() => licence.signLicence({ email: 'a@b.co', tier: 'gold' }, privateKey), /Unknown tier/)
  assert.throws(() => licence.signLicence({ email: '', tier: 'pro' }, privateKey), /email/)
})

test('a revoked key id is refused even though its signature is good', () => {
  const { privateKey, pub } = testKeys()
  const key = licence.signLicence({ email: 'a@b.co', tier: 'pro', id: 'dead0001' }, privateKey)
  assert.equal(licence.verifyLicence(key, pub).id, 'dead0001')
  assert.throws(() => licence.verifyLicence(key, pub, new Set(['dead0001'])), /withdrawn/)
  assert.equal(licence.verifyLicence(key, pub, new Set(['other001'])).tier, 'pro')
  // Every shipped entry has the shape scripts/licence.js issues.
  for (const id of licence.REVOKED_IDS) assert.match(id, /^[0-9a-f]{8}$/)
})

test('Basic has no Pro features; Pro and Custom have all four', () => {
  assert.deepEqual(licence.TIERS.basic.features, [])
  for (const tier of ['pro', 'custom']) assert.deepEqual(licence.TIERS[tier].features, ['cut', 'sheets', 'upscale', 'cmyk'])
  // The key the app ships with is a real Ed25519 public key.
  assert.equal(Buffer.from(licence.PUBLIC_KEY, 'base64url').length, 32)
  assert.ok(nodeCrypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: licence.PUBLIC_KEY }, format: 'jwk' }))
})

test('each export asks for exactly the Pro features it uses', () => {
  const f = licence.featuresForExport
  assert.deepEqual(f({ format: 'pdf', colour: 'rgb' }), [])
  assert.deepEqual(f({ format: 'png', colour: 'rgb', watermark: { text: 'PROOF' } }), [])
  assert.deepEqual(f({ format: 'pdf', colour: 'rgb', cut: { kind: 'circle', sheet: 'single' } }), ['cut'])
  assert.deepEqual(f({ format: 'pdf', colour: 'rgb', cut: { kind: 'contour', sheet: 'a4' } }), ['cut', 'sheets'])
  assert.deepEqual(f({ format: 'pdf', colour: 'rgb', cut: { kind: 'none', sheet: 'a4' } }), [])
  assert.deepEqual(f({ format: 'pdf', colour: 'rgb', upscale: true }), ['upscale'])
  assert.deepEqual(f({ format: 'pdf', colour: 'cmyk' }), ['cmyk'])
  assert.deepEqual(f({ format: 'tiff', colour: 'rgb' }), ['cmyk'])

  const basic = { features: [] }
  const pro = { features: licence.PRO_FEATURES }
  assert.throws(() => licence.assertAllowed(null), /not activated/)
  assert.doesNotThrow(() => licence.assertAllowed(basic, []))
  assert.throws(() => licence.assertAllowed(basic, ['cut']), /Cut lines is a Pro feature\. Upgrade for RM 30/)
  assert.throws(() => licence.assertAllowed(basic, f({ format: 'tiff' })), /CMYK and TIFF export is a Pro feature/)
  assert.doesNotThrow(() => licence.assertAllowed(pro, f({ format: 'pdf', colour: 'cmyk', upscale: true, cut: { kind: 'circle', sheet: 'a3' } })))
})

// --- Renderer path guards ---------------------------------------------------
// The renderer is untrusted; these decide which of its paths main will touch.

const guard = require('../src/guard')

test('only a .png directly in a job folder made this session is a variant', () => {
  const job = path.resolve('/out/2026-11-25/cat-ab12')
  const jobs = new Set([job])
  assert.equal(guard.isJobVariant(jobs, path.join(job, '01.png')), true)
  assert.equal(guard.isJobVariant(jobs, path.join(job, '01.PNG')), true)
  assert.equal(guard.isJobVariant(jobs, path.join(job, '..', 'other', '01.png')), false)
  assert.equal(guard.isJobVariant(jobs, path.join(job, 'upscaled', '01.png')), false)
  assert.equal(guard.isJobVariant(jobs, path.join(job, 'export.pdf')), false)
  assert.equal(guard.isJobVariant(jobs, path.resolve('/etc/hosts.png')), false)
  assert.equal(guard.isJobVariant(jobs, ''), false)
  assert.equal(guard.isJobVariant(jobs, null), false)
  assert.equal(guard.isJobVariant(new Set(), path.join(job, '01.png')), false)
})

test('the Codex path field accepts only the codex program itself', () => {
  const abs = (...parts) => path.resolve('/', ...parts)
  assert.equal(guard.isCodexPath(abs('opt', 'homebrew', 'bin', 'codex')), true)
  assert.equal(guard.isCodexPath(abs('npm', 'codex.cmd')), true)
  assert.equal(guard.isCodexPath(abs('bin', 'codex.exe')), true)
  assert.equal(guard.isCodexPath('codex'), false) // relative: resolved against who knows what
  assert.equal(guard.isCodexPath(abs('bin', 'sh')), false)
  assert.equal(guard.isCodexPath(abs('Applications', 'Calculator.app')), false)
  assert.equal(guard.isCodexPath(abs('tmp', 'codex-evil')), false)
  assert.equal(guard.isCodexPath(''), false)
  assert.equal(guard.isCodexPath(undefined), false)
})

// A fake disk for checkCodexBinary: path → { mode, uid, link?, dir? }.
function fakeFs (entries) {
  const get = (p) => {
    const e = entries[p]
    if (!e) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
    return e
  }
  const resolve = (p) => (entries[p] && entries[p].link ? resolve(entries[p].link) : p)
  const asStat = (e) => ({ mode: e.mode, uid: e.uid, isFile: () => !e.dir && !e.link, isSymbolicLink: () => Boolean(e.link) })
  return {
    realpath: async (p) => resolve(get(p) && p),
    stat: async (p) => asStat(get(resolve(p))),
    lstat: async (p) => asStat(get(p))
  }
}

test('a Codex binary is run only from a folder no other account can change', async () => {
  const me = 501
  const disk = fakeFs({
    // Homebrew: a link in bin to a script in node_modules, all the user's own.
    '/opt/homebrew/bin': { dir: true, mode: 0o40755, uid: me },
    '/opt/homebrew/bin/codex': { link: '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js', mode: 0o120777, uid: me },
    '/opt/homebrew/lib/node_modules/@openai/codex/bin': { dir: true, mode: 0o40755, uid: me },
    '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js': { mode: 0o100755, uid: me },
    // System install, owned by root.
    '/usr/local/bin': { dir: true, mode: 0o40755, uid: 0 },
    '/usr/local/bin/codex': { mode: 0o100755, uid: 0 },
    // Planted in the shared temp folder.
    '/tmp': { dir: true, mode: 0o41777, uid: 0 },
    '/tmp/codex': { mode: 0o100755, uid: 502 },
    // A safe-looking link that points at something anyone can rewrite.
    '/Users/me/bin': { dir: true, mode: 0o40755, uid: me },
    '/Users/me/bin/codex': { link: '/tmp/payload', mode: 0o120755, uid: me },
    '/tmp/payload': { mode: 0o100777, uid: 502 },
    // Another account's home.
    '/Users/other/bin': { dir: true, mode: 0o40755, uid: 502 },
    '/Users/other/bin/codex': { mode: 0o100755, uid: 502 },
    // Exists but is a folder.
    '/Users/me/codex': { dir: true, mode: 0o40755, uid: me },
    '/Users': { dir: true, mode: 0o40755, uid: 0 }
  })
  const check = (value) => guard.checkCodexBinary(value, { platform: 'darwin', uid: me, ...disk })

  assert.equal(await check('/opt/homebrew/bin/codex'), '/opt/homebrew/bin/codex') // typed path, not the script
  assert.equal(await check('/usr/local/bin/codex'), '/usr/local/bin/codex')
  await assert.rejects(check('/tmp/codex'), /any account on this computer can change it/)
  await assert.rejects(check('/Users/me/bin/codex'), /\/tmp/)
  await assert.rejects(check('/Users/other/bin/codex'), /belongs to another account/)
  await assert.rejects(check('/Users/me/codex'), /not a program file/)
  await assert.rejects(check('/Users/me/nothing/codex'), /There is no program/)
  await assert.rejects(check('/bin/sh'), /full path to the codex program/)
})

test('on Windows a Codex binary must live under the user profile or Program Files', async () => {
  const file = { mode: 0o100666, uid: 0 }
  const disk = fakeFs({
    'C:\\Users\\shop\\AppData\\Roaming\\npm\\codex.cmd': file,
    'C:\\Program Files\\codex\\codex.exe': file,
    'D:\\Shared\\codex.exe': file,
    'C:\\Users\\Public\\Programs-evil\\codex.exe': file
  })
  const check = (value) => guard.checkCodexBinary(value, {
    platform: 'win32',
    uid: null,
    home: 'C:\\Users\\shop',
    env: { APPDATA: 'C:\\Users\\shop\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files' },
    ...disk
  })
  assert.equal(await check('C:\\Users\\shop\\AppData\\Roaming\\npm\\codex.cmd'), 'C:\\Users\\shop\\AppData\\Roaming\\npm\\codex.cmd')
  assert.equal(await check('C:\\Program Files\\codex\\codex.exe'), 'C:\\Program Files\\codex\\codex.exe')
  await assert.rejects(check('D:\\Shared\\codex.exe'), /user folder or Program Files/)
  await assert.rejects(check('C:\\Users\\Public\\Programs-evil\\codex.exe'), /user folder or Program Files/)
})

// --- Sizes the renderer cannot be trusted with ------------------------------
// The size arrives over IPC; a typo or a tampered renderer must get a clear
// refusal, not a page or a pixel canvas that hangs the app.

test('a size must be a finite number with a known unit', () => {
  assert.throws(() => sizeToPoints({ w: Infinity, h: 10, unit: 'mm' }), /number greater than zero/)
  assert.throws(() => sizeToPoints({ w: 'ten', h: 10, unit: 'mm' }), /number greater than zero/)
  assert.throws(() => sizeToPoints({ w: 10, h: 10, unit: 'constructor' }), /Unknown unit/)
  assert.throws(() => sizeToPoints({ w: 10, h: 10, unit: 'px', dpi: Infinity }), /DPI/)
})

test('a size past 50 m on a side is refused as a typo', () => {
  assert.throws(() => sizeToPoints({ w: 600, h: 4, unit: 'ft' }), /at most 50 m/)
  assert.doesNotThrow(() => sizeToPoints({ w: 10, h: 4, unit: 'ft' }))
})

test('every preset still exports as a picture at 300 DPI; a runaway canvas does not', () => {
  for (const preset of SIZE_PRESETS) {
    const { wPt, hPt } = sizeToPoints(preset)
    assert.doesNotThrow(() => pixelCanvas(wPt, hPt, 300), preset.id)
  }
  const { wPt, hPt } = sizeToPoints({ w: 40, h: 40, unit: 'ft' })
  assert.throws(() => pixelCanvas(wPt, hPt, 300), /Lower the DPI, or export PDF/)
})

test('printing a single sticker trims the bleed so the page is the sticker size', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 210, h: 297, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const cut = { kind: 'rounded', sheet: 'single', bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('rounded', wPt, hPt) }
  const forCutter = (await PDFDocument.load(await buildPdf(image, size, 'fill', null, 'rgb', cut))).getPage(0)
  const forPrinter = (await PDFDocument.load(await buildPdf(image, size, 'fill', null, 'rgb', cut, { cutLine: false, trimToSize: true }))).getPage(0)
  // The cutter file keeps its 2 mm bleed all round.
  near(forCutter.getMediaBox().width, wPt + 2 * cutline.BLEED_PT, 0.01)
  const box = forPrinter.getMediaBox()
  near(box.width, 210 * cutline.MM, 0.05)
  near(box.height, 297 * cutline.MM, 0.05)
  near(forPrinter.getCropBox().width, 210 * cutline.MM, 0.05)
})

// --- Generated sticker sheets ---------------------------------------------
// Codex often draws a whole sheet of different stickers in one image. Printed
// as one A4 "sticker" it cannot fit inside the cutting marks; laid out design
// by design it can.

// A sheet of `n` square designs, `side` pt each, drawn on a page in rows of 2.
function drawnSheet (n, side) {
  const parts = []
  for (let i = 0; i < n; i++) {
    const x = (i % 2) * (side + 10)
    const y = 1000 - Math.floor(i / 2) * (side + 10) - side
    parts.push({ path: cutline.roundedRectPath(x, y, side, side, 5), box: { x, y, w: side, h: side } })
  }
  return parts
}

test('designs on a generated sheet are read top row first, left to right', () => {
  const parts = drawnSheet(4, 100)
  const shuffled = [parts[3], parts[0], parts[2], parts[1]]
  assert.deepEqual(cutline.readingOrder(shuffled).map((p) => parts.indexOf(p)), [0, 1, 2, 3])
})

test('a generated sheet lays every design inside the cutting marks, none overlapping', () => {
  const margins = cutline.sheetMargins({ marks: true, header: true })
  const L = cutline.designLayout(drawnSheet(6, 280), 'a4', { margins })
  assert.equal(L.placements.length, 6)
  // 2 × 280 pt does not fit across the free width of A4, so all shrink alike.
  assert.ok(L.scale < 1 && L.scale > 0.3, `scale ${L.scale}`)
  for (const p of L.placements) {
    assert.ok(p.x >= margins.left - 0.01 && p.x + p.w <= L.pageW - margins.right + 0.01, 'outside the side margins')
    assert.ok(p.y >= margins.bottom - 0.01 && p.y + p.h <= L.pageH - margins.top + 0.01, 'outside the top or bottom margin')
  }
  for (const a of L.placements) {
    for (const b of L.placements) {
      if (a === b) continue
      const apart = a.x + a.w <= b.x + 0.01 || b.x + b.w <= a.x + 0.01 || a.y + a.h <= b.y + 0.01 || b.y + b.h <= a.y + 0.01
      assert.ok(apart, `designs ${a.part} and ${b.part} overlap`)
    }
  }
  // Reading order survives: the first design sits top left.
  const first = L.placements.find((p) => p.part === 0)
  assert.ok(L.placements.every((p) => p.y <= first.y + 0.01))
})

test('small designs keep their drawn size on the sheet', () => {
  const L = cutline.designLayout(drawnSheet(4, 100), 'a4', { margins: cutline.sheetMargins({ marks: true }) })
  assert.equal(L.scale, 1)
})

test('a generated A4 sticker sheet becomes a printable A4 with marks and one cut per design', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 210, h: 297, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  // As traced off a full A4 image, before laying out: too big to tile.
  const parts = drawnSheet(6, 270).map((p) => ({ ...p, path: cutline.roundedRectPath(p.box.x, p.box.y - 150, 270, 270, 5), box: { ...p.box, y: p.box.y - 150 } }))
  const cut = {
    kind: 'contour',
    sheet: 'a4',
    marks: true,
    bleedPt: cutline.BLEED_PT,
    imageRect: { x: 0, y: 0, width: wPt, height: hPt },
    path: parts.flatMap((p) => p.path),
    parts
  }
  const L = stickerLayout(size, cut)
  assert.equal(L.count, 6)
  assert.equal(L.marks.length > 0, true)
  const bytes = await buildPdf(image, size, 'fill', null, 'rgb', cut)
  const page = (await PDFDocument.load(bytes)).getPage(0)
  near(page.getSize().width, 210 * cutline.MM, 0.05)
  near(page.getSize().height, 297 * cutline.MM, 0.05)
  const spaces = page.node.Resources().lookup(PDFName.of('ColorSpace'))
  assert.ok(spaces && spaces.get(PDFName.of('CutContour')), 'no CutContour line')
  // Without the designs the same job cannot fit inside the marks at all.
  assert.throws(() => stickerLayout(size, { ...cut, parts: undefined }), /too big/)
})

// --- Print -----------------------------------------------------------------
// Print sends the export PDF to an ordinary printer: true size, no cut stroke.

test('a print sheet keeps marks and stickers but leaves the CutContour line off', async () => {
  const image = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'))
  const size = { w: 50, h: 50, unit: 'mm' }
  const { wPt, hPt } = sizeToPoints(size)
  const cut = { kind: 'circle', sheet: 'a4', marks: true, bleedPt: cutline.BLEED_PT, path: cutline.shapeCutPath('circle', wPt, hPt) }
  const hasCutInk = async (bytes) => {
    const page = (await PDFDocument.load(bytes)).getPage(0)
    const spaces = page.node.Resources().lookup(PDFName.of('ColorSpace'))
    return Boolean(spaces && spaces.get(PDFName.of('CutContour')))
  }
  const forCutter = await buildPdf(image, size, 'fill', null, 'rgb', cut)
  const forPrinter = await buildPdf(image, size, 'fill', null, 'rgb', cut, { cutLine: false })
  assert.equal(await hasCutInk(forCutter), true)
  assert.equal(await hasCutInk(forPrinter), false)
  const page = (await PDFDocument.load(forPrinter)).getPage(0)
  near(page.getSize().width, 210 * cutline.MM, 0.05)
  near(page.getSize().height, 297 * cutline.MM, 0.05)
})

test('print page size is in microns, portrait order, with the orientation', () => {
  const a4 = printPageSetup(210 * cutline.MM, 297 * cutline.MM)
  assert.deepEqual(a4, { pageSize: { width: 210000, height: 297000 }, landscape: false })
  const banner = printPageSetup(sizeToPoints({ w: 10, h: 2, unit: 'ft' }).wPt, sizeToPoints({ w: 10, h: 2, unit: 'ft' }).hPt)
  assert.deepEqual(banner, { pageSize: { width: 609600, height: 3048000 }, landscape: true })
})

test('closing the print dialog is not reported as a failure', () => {
  assert.equal(isPrintCancel('Print job canceled'), true)
  assert.equal(isPrintCancel('cancelled'), true)
  assert.equal(isPrintCancel('Print job failed'), false)
  assert.equal(isPrintCancel(undefined), false)
})

// --- Live images ------------------------------------------------------------

test('a variant shows during generation only once its file stops growing', () => {
  const first = settledFiles(new Map(), [{ name: '01.png', size: 4000 }])
  assert.deepEqual(first, [], 'first sighting may be half written')
  const prev = new Map([['01.png', 4000], ['02.png', 100]])
  const now = [{ name: '02.png', size: 900 }, { name: '01.png', size: 4000 }, { name: '03.png', size: 0 }]
  assert.deepEqual(settledFiles(prev, now), ['01.png'])
  assert.deepEqual(settledFiles(new Map([['02.png', 900], ['01.png', 4000]]), now), ['01.png', '02.png'], 'sorted, so tiles keep their order')
})

// --- Runner ----------------------------------------------------------------

;(async () => {
  let failed = 0
  for (const { name, fn } of tests) {
    try {
      await fn()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed++
      console.log(`  FAIL ${name}\n       ${error.message}`)
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`)
  process.exit(failed ? 1 : 0)
})()

test('the update notice shows only the What\'s new bullets of a release', () => {
  const body = "## What's new\n\n- Heart **cuts**\n* Simpler size\n\n## Install\n- Open Anyway"
  assert.deepEqual(releaseHighlights(body), ['Heart cuts', 'Simpler size'])
  assert.deepEqual(releaseHighlights('- no heading, nothing shown'), [])
  assert.deepEqual(releaseHighlights(null), [])
  assert.equal(releaseHighlights("## What's new\n" + '- x\n'.repeat(10)).length, 4)
})

test('a support message carries the diagnostics and stays link-sized', () => {
  const bug = supportMessage('bug', 'Printshop 1.2.0')
  assert.ok(bug.includes('masalah') && bug.endsWith('Printshop 1.2.0'))
  assert.ok(supportMessage('request', 'd').includes('cadangan'))
  assert.ok(supportMessage('bug', 'x'.repeat(5000)).length < 1700)
})
