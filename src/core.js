'use strict'

// Everything here is pure and Electron-free so it can be exercised headlessly
// by test/verify.js. Anything privileged (fs, net, keys, IPC) lives in main.js.

const {
  PDFDocument, StandardFonts, degrees, rgb, cmyk,
  PDFName, PDFDict, PDFNumber, PDFOperator, PDFOperatorNames,
  pushGraphicsState, popGraphicsState, rectangle, clip: clipPath, endPath,
  moveTo, lineTo, appendBezierCurve, closePath, stroke, setLineWidth, setGraphicsState,
  setStrokingColor, setFillingColor, fill
} = require('pdf-lib')
const { sheetLayout, designLayout, placePath, sheetMargins, sheetMarks, headerBox, shapeCutPath, MARK_INSET_PT, MM, cutBrief } = require('./cutline')

const EXPORT_FORMATS = ['pdf', 'png', 'jpeg', 'tiff']
const COLOUR_SPACES = ['rgb', 'cmyk']
// PNG has no CMYK in the spec — this is a format limit, not a missing feature.
const CMYK_CAPABLE = ['pdf', 'jpeg', 'tiff']

// ---------------------------------------------------------------------------
// Units. No unit is privileged — everything reduces to PDF points.
// ---------------------------------------------------------------------------

const PT_PER_UNIT = { mm: 2.834645669, cm: 28.34645669, in: 72, ft: 864 }
const UNITS = ['mm', 'cm', 'in', 'ft', 'px']

function toPoints (value, unit, dpi) {
  if (unit === 'px') return (value * 72) / dpi
  if (!Object.hasOwn(PT_PER_UNIT, unit)) throw new Error(`Unknown unit: ${unit}`)
  return value * PT_PER_UNIT[unit]
}

// Presets stay in their native unit — never pre-converted to mm. Order matters:
// the picker opens a new optgroup whenever `group` changes, so every group's
// entries have to stay contiguous or the same heading appears twice.
// Kept short on purpose: the sizes a shop counter sells every day. Landscape
// is a checkbox, so no size is listed twice turned on its side, and anything
// else (envelopes, tents, backdrops) is a Custom size away.
const SIZE_PRESETS = [
  { id: 'a6', group: 'Paper', label: 'A6 postcard', w: 105, h: 148, unit: 'mm' },
  { id: 'a5', group: 'Paper', label: 'A5 flyer', w: 148, h: 210, unit: 'mm' },
  { id: 'a4', group: 'Paper', label: 'A4', w: 210, h: 297, unit: 'mm' },
  { id: 'a3', group: 'Paper', label: 'A3', w: 297, h: 420, unit: 'mm' },
  { id: 'dl', group: 'Paper', label: 'DL flyer 99 × 210 mm', w: 99, h: 210, unit: 'mm' },
  { id: 'card90x55', group: 'Paper', label: 'Business card 90 × 55 mm', w: 90, h: 55, unit: 'mm' },
  { id: 'photo4x6', group: 'Paper', label: 'Photo 4R (4 × 6 in)', w: 4, h: 6, unit: 'in' },
  { id: 'sticker50', group: 'Stickers', label: 'Square sticker 50 × 50 mm', w: 50, h: 50, unit: 'mm' },
  // A round sticker is cut from a square — artwork is generated to the bounding box.
  { id: 'stickerround50', group: 'Stickers', label: 'Round sticker ⌀ 50 mm', w: 50, h: 50, unit: 'mm' },
  { id: 'stickerrect9050', group: 'Stickers', label: 'Rectangle sticker 90 × 50 mm', w: 90, h: 50, unit: 'mm' },
  { id: 'a2', group: 'Posters & banners', label: 'A2 poster', w: 420, h: 594, unit: 'mm' },
  { id: 'a1', group: 'Posters & banners', label: 'A1 poster', w: 594, h: 841, unit: 'mm' },
  { id: 'a0', group: 'Posters & banners', label: 'A0 poster', w: 841, h: 1189, unit: 'mm' },
  { id: 'rollup85', group: 'Posters & banners', label: 'Roll-up banner 85 × 200 cm', w: 85, h: 200, unit: 'cm' },
  { id: 'bunting2x5', group: 'Posters & banners', label: 'Bunting 2 × 5 ft', w: 2, h: 5, unit: 'ft' },
  { id: 'bunting3x6', group: 'Posters & banners', label: 'Bunting 3 × 6 ft', w: 3, h: 6, unit: 'ft' },
  { id: 'banner4x10', group: 'Posters & banners', label: 'Banner 4 × 10 ft', w: 10, h: 4, unit: 'ft' }
]

// How much resolution a job actually needs depends on how far away it is read.
// A 5 ft bunting at 60 DPI is normal trade practice; an A5 flyer at 60 is not.
// Thresholds are keyed on the printed area, which stands in for viewing distance.
const DPI_TIERS = [
  { maxArea: 0.15, want: 300, warn: 150, note: 'read in the hand' }, // up to A3
  { maxArea: 0.50, want: 200, warn: 100, note: 'wall poster' }, //       A2–A1
  { maxArea: 1.50, want: 150, warn: 75, note: 'seen from a few steps back' }, // A0, bunting
  { maxArea: 4.00, want: 100, warn: 50, note: 'seen from across a room' }, //    banner
  { maxArea: Infinity, want: 72, warn: 36, note: 'seen from far off' }
]

function dpiAdvice (wPt, hPt, actualDpi) {
  const areaM2 = ((wPt / 72) * 0.0254) * ((hPt / 72) * 0.0254)
  const tier = DPI_TIERS.find((t) => areaM2 <= t.maxArea)
  return {
    areaM2,
    want: tier.want,
    warn: tier.warn,
    note: tier.note,
    ok: actualDpi >= tier.warn,
    good: actualDpi >= tier.want
  }
}

// The image tool takes no width, height or aspect argument — the shape comes
// out of the wording of the brief and the model picks the pixels. Measured on
// codex-cli 0.153.4: a 10:1 brief came back 2170 × 217 (the shape asked for, at
// 0.47 MP); a 5:1 brief came back 1983 × 793, which is 2.5:1 at 1.57 MP. So ask
// for the page's own proportions instead of rounding every job to one of three
// shapes. The budget below is the figure one of those two renders spent and the
// other did not — a target for the brief, never a size the model is bound to.
const RENDER_PIXELS = 1024 * 1536

// Aspect-driven, so any unit and any custom size works without a lookup table.
function renderSizeFor (wPt, hPt) {
  const ratio = wPt / hPt
  return `${Math.round(Math.sqrt(RENDER_PIXELS * ratio))}x${Math.round(Math.sqrt(RENDER_PIXELS / ratio))}`
}

// 3:2 reads better in a brief than 1.5:1, but only where the page really is a
// tidy ratio — A4 is √2 and saying "2:3" about it was always a rounding.
function ratioLabel (ratio) {
  for (let d = 1; d <= 12; d++) {
    const n = ratio * d
    // Math.round(n) >= 1, or a page thinner than 1:50 rounds to "0:1".
    if (Math.round(n) >= 1 && Math.abs(n - Math.round(n)) < 0.02) return `${Math.round(n)}:${d}`
  }
  return ratio >= 1 ? `${ratio.toFixed(2)}:1` : `1:${(1 / ratio).toFixed(2)}`
}

// What the render size means in words — Codex is told a ratio, not a pixel pair.
function aspectFor (wPt, hPt) {
  const renderSize = renderSizeFor(wPt, hPt)
  const [pxW, pxH] = renderSize.split('x').map(Number)
  const ratio = wPt / hPt
  const orientation = Math.abs(ratio - 1) < 0.02 ? 'square' : ratio < 1 ? 'portrait' : 'landscape'
  return { renderSize, pxW, pxH, orientation, ratio: ratioLabel(ratio) }
}

// Asking for the page's proportions is not the same as getting them: a 5:1
// brief came back 2.5:1 in testing. Only the finished image settles it, so this
// compares what landed against the page — `fill` crops the difference, `fit`
// leaves that much of the page white. Measured after generating, never guessed
// before it.
function aspectStrain (wPt, hPt, imgW, imgH) {
  // Without an image there is nothing to compare. Returning a verdict here
  // would be a silent "all clear" — NaN >= 1.3 is false.
  if (!(imgW > 0) || !(imgH > 0)) return null
  const page = wPt / hPt
  const image = imgW / imgH
  const stretch = Math.max(page / image, image / page)
  return {
    stretch,
    lossPct: Math.round((1 - 1 / stretch) * 100),
    severe: stretch >= 1.3
  }
}

// The whole brief Codex is given for one attempt. Pure, so test/verify.js can
// hold it to its word without an Electron process.
//
// Named files rather than a count, because a retry must fill only the gaps —
// asking again for "4 images" would overwrite the ones that already succeeded.
function generateInstruction (prompt, aspect, names, references = 0, cut = 'none') {
  const many = names.length > 1
  // Older callers passed a boolean; true still means one reference.
  const refCount = references === true ? 1 : Math.max(0, Number(references) || 0)
  const refs = refCount > 1
  return [
    `Generate ${names.length} DIFFERENT image${many ? 's' : ''} using your built-in image model.`,
    `Orientation: ${aspect.orientation}. Aspect ratio ${aspect.ratio}. Target ${aspect.pxW} × ${aspect.pxH} pixels, or the largest the model allows at that ratio.`,
    // Asked only for a shape, the model fills it by stretching what it drew:
    // a 5:1 banner came back with an oval QR code and 2:1 letterforms. Measured
    // — a 5:1 render with these two lines put a circle at 411 × 414 px and a
    // square at 396 × 396.
    'Geometry must be true: circles perfectly circular, squares perfectly square, faces and objects in natural proportion, and lettering at normal letter width.',
    'Do NOT stretch, squash or distort anything to fill the frame. Compose across it instead — more elements, or more space between them.',
    'Use the image model. Do NOT draw the image with code, matplotlib, SVG or any other library.',
    // The attachments arrive through `codex exec -i`, so the agent sees them but
    // has no copy on disk — and must not make one, because every .png in the
    // job folder is counted as a finished variant.
    ...(refCount
      ? [
          refs
            ? `${refCount} reference images are attached to this message. Combine them: take subject, style, colour and composition from across all of them.`
            : 'A reference image is attached to this message. Take subject, style, colour and composition from it.',
          `The orientation and aspect ratio above still win, even where the reference${refs ? 's disagree' : ' disagrees'}.`,
          `Do not save, copy or reproduce the reference file${refs ? 's' : ''} into the folder.`
        ]
      : []),
    // A cut line only works if the artwork was drawn for it — a contour needs
    // the subject on plain white, a shape cut needs art to the edges.
    ...cutBrief(cut),
    `Save the result${many ? 's' : ''} in the current working directory as ${names.join(', ')}.`,
    'Overwrite nothing else in that folder. Create no other files. Reply with only the word DONE.',
    '',
    `Subject: ${prompt}`
  ].join('\n')
}

const clip = (text, max = 140) => {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

// Codex writes for a developer reading a terminal. An operator needs to know
// which of the few real causes they hit and what to do about it, so the raw
// text is only ever the fallback — never the whole message.
//
// `fatal` decides whether a second attempt is worth the operator's time. A
// signed-out CLI, a refused prompt, a spent quota or a sandbox that will not
// grant write all fail identically on the retry: the only thing retrying buys
// is the same error twice as late. Those stop the run and report at once.
// Codex CLI is a moving dependency: it ships often and has renamed flags
// before. CODEX_TESTED is the oldest version every job type was run against.
// Older ones get a warning (flags this app passes may not exist yet); newer
// ones are only noted in diagnostics, because Codex releases weekly and a
// warning on every update would teach shops to ignore it. Raise this after
// testing a release, never lower it.
const CODEX_TESTED = '0.167.0'
const CODEX_UPDATE = 'npm install -g @openai/codex@latest'

function parseVersion (text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''))
  return m ? m.slice(1, 4).map(Number) : null
}

function compareVersions (a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  return 0
}

// { status: 'ok' | 'old' | 'newer' | 'unknown', version, message }
function codexVersionCheck (versionText, tested = CODEX_TESTED) {
  const version = parseVersion(versionText)
  if (!version) {
    return { status: 'unknown', version: null, message: `Could not read the Codex version ("${clip(versionText, 60)}"). If jobs fail, update Codex: ${CODEX_UPDATE}` }
  }
  const shown = version.join('.')
  const order = compareVersions(version, parseVersion(tested))
  if (order < 0) {
    return { status: 'old', version: shown, message: `Codex ${shown} is older than Printshop was tested with (${tested}). Update it before generating: ${CODEX_UPDATE}` }
  }
  return { status: order > 0 ? 'newer' : 'ok', version: shown, message: '' }
}

// True when a release tag such as `v1.3.0` is a later version than the
// running app. Anything unparseable is not newer, so a malformed answer from
// GitHub never shows a notice.
function isNewerVersion (tag, current) {
  const a = parseVersion(tag)
  const b = parseVersion(current)
  return Boolean(a && b && compareVersions(a, b) > 0)
}

// The "What's new" bullets from a release body, for the update notice. Only
// lines under a "What's new" heading count, so the install instructions the
// workflow appends never show up as a change. Plain text only, and capped:
// the renderer sets it as textContent, never HTML.
function releaseHighlights (body, max = 4) {
  const lines = String(body || '').split(/\r?\n/)
  const out = []
  let inside = false
  for (const line of lines) {
    if (/^#+\s/.test(line)) { inside = /what'?s new|apa yang baru/i.test(line); continue }
    if (!inside) continue
    const bullet = line.match(/^\s*[-*]\s+(.+)/)
    if (bullet) out.push(bullet[1].replace(/[*_`]/g, '').trim().slice(0, 140))
    if (out.length >= max) break
  }
  return out
}

// The WhatsApp message a shop sends from Report a problem or Request a
// feature. A bug carries the diagnostics so nobody has to ask for them; a
// request only needs to say who is asking. Kept short enough for a wa.me link.
function supportMessage (kind, diagnostics) {
  const details = String(diagnostics || '').slice(0, 1500)
  if (kind === 'request') {
    return `Salam, saya ada cadangan untuk Printshop:\n\n(tulis di sini)\n\n---\n${details}`
  }
  return `Salam, ada masalah dengan Printshop:\n\n(apa yang berlaku, dan apa yang anda tekan sebelum itu)\n\n---\n${details}`
}

function classifyFailure (raw, { saved = 0, wanted = 0, timedOut = false } = {}) {
  const text = String(raw || '').toLowerCase()
  const partly = saved > 0 ? ` ${saved} of ${wanted} image${saved === 1 ? '' : 's'} was kept.` : ''

  if (timedOut) {
    return { fatal: false, message: `Codex ran out of time and was stopped.${partly} Generating fewer images at once is the reliable fix — each one is a separate round trip to OpenAI.` }
  }
  // clap's wording when Codex no longer (or does not yet) take a flag we pass.
  if (/unexpected argument|unrecognized (option|argument)|unknown (option|flag|argument)|found argument .* which wasn'?t expected/.test(text)) {
    return { fatal: true, message: `This Codex version does not accept the options Printshop sends.${partly} Update Codex (${CODEX_UPDATE}), then try again. If it still fails, Copy diagnostics and send it to us on WhatsApp.` }
  }
  if (/not logged in|logged out|unauthor|401|invalid.*(token|credential)/.test(text)) {
    return { fatal: true, message: 'Codex is signed out. Open Settings and use Sign in to Codex, then try again.' }
  }
  if (/rate.?limit|429|quota|usage limit|too many requests/.test(text)) {
    return { fatal: true, message: `Your ChatGPT plan has hit its usage limit for now.${partly} This clears on its own — wait, or generate fewer images per run.` }
  }
  if (/policy|safety|refus|rejected|cannot (create|generate)|can.?t (create|generate)|not able to (create|generate)/.test(text)) {
    return { fatal: true, message: `OpenAI declined this prompt on content grounds.${partly} Reword the brief — naming real people, brands or logos is the usual cause.` }
  }
  if (/workspace is read-only|read-only workspace|sandbox|seatbelt|landlock|permission denied|eacces|eperm/.test(text)) {
    return { fatal: true, message: `Codex's sandbox refused to write into the job folder.${partly} Pick an output folder under your own user folder — outside OneDrive, Program Files and any network drive — then try again.` }
  }
  if (/enotfound|etimedout|econnreset|econnrefused|network|proxy|tls|certificate/.test(text)) {
    return { fatal: true, message: `Could not reach OpenAI.${partly} Check the connection — a corporate proxy or VPN blocking api.openai.com will do this.` }
  }
  if (/matplotlib|svg|pillow|python|drew|drawing code/.test(text)) {
    return { fatal: false, message: `Codex tried to draw the artwork with code instead of its image model.${partly} Retrying usually lands on the image model.` }
  }
  if (!saved) {
    return { fatal: false, message: `Codex finished without saving any image.${partly || ' '}${clip(raw, 200)}`.trim() }
  }
  return { fatal: false, message: clip(raw, 240) || 'Codex failed without saying why.' }
}

// Codex picks its own output dimensions, so the real DPI can only be known by
// reading the file. IHDR is the first chunk, always at a fixed offset.
function pngSize (buffer) {
  if (buffer.length < 24 || buffer[0] !== 0x89 || buffer[1] !== 0x50) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

// The largest side any job may have: 50 m, past every banner and backdrop a
// shop prints. Anything beyond is a typo, and taken literally it would ask
// for a page or a pixel canvas no computer here can hold.
const MAX_SIDE_PT = 50000 * 2.834645669
const MAX_SIDE_LABEL = '50 m'

function sizeToPoints (size) {
  const dpi = Number(size.dpi) || 300
  if (!Number.isFinite(dpi) || dpi <= 0) throw new Error('DPI must be a number greater than zero.')
  const w = toPoints(Number(size.w), size.unit, dpi)
  const h = toPoints(Number(size.h), size.unit, dpi)
  if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) throw new Error('Size must be a number greater than zero.')
  if (w > MAX_SIDE_PT || h > MAX_SIDE_PT) throw new Error(`That size is too large: the longest side can be at most ${MAX_SIDE_LABEL}.`)
  return size.landscape ? { wPt: h, hPt: w } : { wPt: w, hPt: h }
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

// fill covers the page and lets the overflow fall outside the MediaBox, which
// viewers and RIPs clip; fit contains the image and leaves white margin.
// Either way the image stays centred and keeps its aspect ratio.
function drawRect (imgW, imgH, wPt, hPt, fitMode) {
  const scale = fitMode === 'fit'
    ? Math.min(wPt / imgW, hPt / imgH)
    : Math.max(wPt / imgW, hPt / imgH)
  const width = imgW * scale
  const height = imgH * scale
  return { x: (wPt - width) / 2, y: (hPt - height) / 2, width, height }
}

// ---------------------------------------------------------------------------
// Watermark. Tiled diagonal text — the proof-copy convention, and harder to
// crop out than a single mark in one corner.
// ---------------------------------------------------------------------------

function watermarkTiles (pageW, pageH, textWidth, fontSize) {
  const stepX = Math.max(textWidth * 1.6, fontSize * 6)
  const stepY = Math.max(fontSize * 5, 32)
  const tiles = []
  for (let y = stepY / 2; y < pageH; y += stepY) {
    for (let x = -textWidth / 2; x < pageW; x += stepX) tiles.push({ x, y })
  }
  return tiles
}

function escapeXml (text) {
  return text.replace(/[<>&'"]/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]
  ))
}

// Raster watermark. SVG y grows downward, PDF y grows upward — hence the flip.
function watermarkSvg (width, height, text, opacity = 0.25) {
  const fontSize = Math.max(14, Math.min(width, height) / 16)
  const textWidth = text.length * fontSize * 0.58
  const nodes = watermarkTiles(width, height, textWidth, fontSize).map(({ x, y }) => {
    const sy = (height - y).toFixed(1)
    const sx = x.toFixed(1)
    return `<text x="${sx}" y="${sy}" transform="rotate(-45 ${sx} ${sy})">${escapeXml(text)}</text>`
  }).join('')

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(width)}" height="${Math.round(height)}">` +
    `<g font-family="Helvetica, Arial, sans-serif" font-size="${fontSize.toFixed(1)}" font-weight="bold" ` +
    `fill="#808080" fill-opacity="${opacity}">${nodes}</g></svg>`
}

function drawWatermark (page, font, watermark, colour, pageW, pageH) {
  const fontSize = Math.max(10, Math.min(pageW, pageH) / 16)
  const textWidth = font.widthOfTextAtSize(watermark.text, fontSize)
  // Keep the mark in the page's own colour space so the RIP has nothing to convert.
  const ink = colour === 'cmyk' ? cmyk(0, 0, 0, 0.5) : rgb(0.5, 0.5, 0.5)

  for (const { x, y } of watermarkTiles(pageW, pageH, textWidth, fontSize)) {
    page.drawText(watermark.text, {
      x,
      y,
      size: fontSize,
      font,
      color: ink,
      opacity: watermark.opacity ?? 0.25,
      rotate: degrees(-45)
    })
  }
}

// options.cutLine: false leaves the CutContour stroke out, for a sheet that goes
// to an ordinary printer rather than a cutter's RIP (which would not print it).
async function buildPdf (imageBytes, size, fitMode, watermark = null, colour = 'rgb', cut = null, options = {}) {
  if (cut) return buildStickerPdf(imageBytes, size, fitMode, watermark, colour, cut, options)
  const { wPt, hPt } = sizeToPoints(size)

  const pdf = await PDFDocument.create()
  const image = await embedImage(pdf, imageBytes)
  const page = pdf.addPage([wPt, hPt])

  page.drawImage(image, drawRect(image.width, image.height, wPt, hPt, fitMode))

  if (watermark && watermark.text) {
    drawWatermark(page, await pdf.embedFont(StandardFonts.HelveticaBold), watermark, colour, wPt, hPt)
  }

  return pdf.save()
}

function embedImage (pdf, bytes) {
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50
  return isPng ? pdf.embedPng(bytes) : pdf.embedJpg(bytes)
}

// ---------------------------------------------------------------------------
// Stickers. The artwork covers the bleed box (trim plus bleed on every side);
// the cut sits on the trim, or around the artwork for a contour cut.
// ---------------------------------------------------------------------------

// Where the image lands on one sticker, relative to the trim box's bottom-left.
// The contour trace and the PDF both use this, so the cut lines up exactly.
function stickerImageRect (imgW, imgH, wPt, hPt, fitMode, bleedPt) {
  const r = drawRect(imgW, imgH, wPt + 2 * bleedPt, hPt + 2 * bleedPt, fitMode)
  return { x: r.x - bleedPt, y: r.y - bleedPt, width: r.width, height: r.height }
}

// Single sticker, or the sheet it is tiled on. Pure, so the UI can say how
// many fit before anything is exported.
// A contour cut that found more than one design, going onto a sheet.
function hasDesigns (cut) {
  return Boolean(cut && cut.kind === 'contour' && cut.sheet && cut.sheet !== 'single' && Array.isArray(cut.parts) && cut.parts.length > 1)
}

// Where one design of a laid-out sheet lands: the transform that takes the
// sticker's own coordinates (as traced) to the page, and its cut there.
function placedDesign (layout, cut, placement) {
  const part = cut.parts[placement.part]
  const s = layout.scale
  const dx = placement.x - part.box.x * s
  const dy = placement.y - part.box.y * s
  return { part, scale: s, dx, dy, path: placePath(part.path, s, dx, dy) }
}

function stickerLayout (size, cut) {
  const { wPt, hPt } = sizeToPoints(size)
  const cellW = wPt + 2 * cut.bleedPt
  const cellH = hPt + 2 * cut.bleedPt
  if (!cut.sheet || cut.sheet === 'single') {
    return { pageW: cellW, pageH: cellH, cols: 1, rows: 1, count: 1, cells: [{ x: 0, y: 0 }], wPt, hPt, cellW, cellH, marks: [], header: null }
  }
  const insetPt = cut.markInsetPt ?? MARK_INSET_PT
  const headerHeightPt = cut.header?.heightPt
  const margins = sheetMargins({ marks: Boolean(cut.marks), header: Boolean(cut.header), insetPt, headerHeightPt })
  // Staggering only makes sense for round cuts; anything else stays on the grid.
  const pattern = cut.pattern === 'staggered' && cut.kind === 'circle' ? 'staggered' : 'grid'
  // One image holding several designs (a sticker sheet Codex drew) is laid
  // out design by design, not tiled as one big sticker that would not fit.
  const layout = hasDesigns(cut)
    ? designLayout(cut.parts, cut.sheet, { margins })
    : sheetLayout(cellW, cellH, cut.sheet, { margins, pattern })
  return {
    ...layout,
    wPt,
    hPt,
    cellW,
    cellH,
    marks: cut.marks ? sheetMarks(layout.pageW, layout.pageH, insetPt) : [],
    header: cut.header ? headerBox(layout.pageW, layout.pageH, margins, headerHeightPt) : null
  }
}

// A Separation colour space named CutContour, shown as 100% magenta. The name
// is what the cutter software keys on; the magenta is only how it looks on
// screen. Overprint is on so the line never knocks a hole in the artwork if a
// RIP prints it by mistake.
// Process black only (K 100) for header text and the QR: it never prints as a
// four-colour smear when slightly off register.
const MARK_INK = cmyk(0, 0, 0, 1)

// The plugin fills its marks with C5 M7 Y9 K100; matched so the sensor sees
// the same black it was set up on.
const REG_MARK_INK = cmyk(0.05, 0.07, 0.09, 1)

function drawRegistrationMarks (page, rects) {
  page.pushOperators(pushGraphicsState(), setFillingColor(REG_MARK_INK))
  for (const m of rects) page.pushOperators(rectangle(m.x, m.y, m.w, m.h))
  page.pushOperators(fill(), popGraphicsState())
}

const HEADER_LAYOUTS = ['brand-left', 'brand-right', 'brand-centre']
const HEADER_FONTS = {
  helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold],
  times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold],
  courier: [StandardFonts.Courier, StandardFonts.CourierBold]
}

// '#rrggbb' to a PDF colour. Pure black stays K 100 so it never prints as
// four inks; any other colour goes in as RGB for the RIP to separate.
function headerInk (hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim())
  if (!m) return MARK_INK
  const n = parseInt(m[1], 16)
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  if (r === 0 && g === 0 && b === 0) return MARK_INK
  return rgb(r / 255, g / 255, b / 255)
}

// Standard PDF fonts only encode Latin-1; say so instead of failing deep in pdf-lib.
function headerText (font, text, field, custom) {
  const clean = String(text || '').trim()
  if (!clean || custom) return clean
  try {
    font.encodeText(clean)
  } catch {
    throw new Error(`The sheet header's ${field} uses characters the built-in fonts can't print. Choose a font file (.ttf/.otf) that has them in Settings, or put the text in the logo image.`)
  }
  return clean
}

function fitSize (font, text, want, maxW) {
  if (!text) return want
  const w = font.widthOfTextAtSize(text, want)
  return w > maxW ? want * maxW / w : want
}

// Lines stacked and centred in a box of height h. Each line: { text, font, size }.
// Returns baselines (y from box bottom) for each line.
function stackLines (lines, h) {
  const gap = (l) => l.size * 0.3
  const total = lines.reduce((a, l, i) => a + l.size * 0.74 + (i ? gap(l) : 0), 0)
  let y = (h + total) / 2
  return lines.map((l, i) => {
    if (i) y -= gap(l)
    y -= l.size * 0.74
    return y
  })
}

// Shop header across the top margin. Three blocks — brand (logo, name,
// tagline), QR code and contact (label, phone, extra line) — arranged by
// header.layout. Every size is a share of the strip height, scaled by the
// shop's own percentages, then shrunk only if it would not fit.
// header: { name, tagline, label, phone, extra, logo, qr, layout, nameScale,
//           contactScale, color, font: 'helvetica'|'times'|'courier', fontBytes }
async function drawSheetHeader (pdf, page, box, header) {
  const plan = await layoutSheetHeader(pdf, box, header)
  for (const t of plan.texts) {
    page.drawText(t.text, { x: t.x, y: t.y, size: t.size, font: plan.fonts[t.weight], color: plan.ink })
  }
  // QR as vector squares, so it scans crisply at any print resolution. Always
  // black: a pale brand colour can make a code unreadable.
  if (plan.qr) {
    const { x, y, n, cell, data } = plan.qr
    page.pushOperators(pushGraphicsState(), setFillingColor(MARK_INK))
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (data[r * n + c]) page.pushOperators(rectangle(x + c * cell, y + (n - 1 - r) * cell, cell + 0.05, cell + 0.05))
      }
    }
    page.pushOperators(fill(), popGraphicsState())
  }
  if (plan.logo) {
    const { image, x, y, width, height } = plan.logo
    page.drawImage(image, { x, y, width, height })
  }
}

// Where every piece of the header goes, in PDF points (y up). The PDF and the
// Settings preview both draw from this, so the preview cannot drift from print.
async function layoutSheetHeader (pdf, box, header) {
  let regular
  let bold
  const custom = Boolean(header.fontBytes)
  if (custom) {
    pdf.registerFontkit(require('@pdf-lib/fontkit'))
    regular = bold = await pdf.embedFont(header.fontBytes, { subset: true })
  } else {
    const [r, b] = HEADER_FONTS[header.font] || HEADER_FONTS.helvetica
    regular = await pdf.embedFont(r)
    bold = await pdf.embedFont(b)
  }
  const weight = (font) => (font === bold ? 'bold' : 'regular')
  const ink = headerInk(header.color)
  const layout = HEADER_LAYOUTS.includes(header.layout) ? header.layout : 'brand-left'
  const nameScale = Math.min(2, Math.max(0.3, (Number(header.nameScale) || 100) / 100))
  const contactScale = Math.min(2, Math.max(0.3, (Number(header.contactScale) || 100) / 100))

  const name = headerText(bold, header.name, 'shop name', custom)
  const tagline = headerText(regular, header.tagline, 'tagline', custom)
  const label = headerText(regular, header.label, 'order label', custom)
  const phone = headerText(bold, header.phone, 'phone number', custom)
  const extra = headerText(regular, header.extra, 'extra line', custom)
  const gap = 3 * MM
  const h = box.h
  const texts = []

  // Contact block: up to three lines, sized to share the strip height.
  const contact = [
    label && { text: label, font: regular, size: h * 0.22 },
    phone && { text: phone, font: bold, size: h * 0.4 },
    extra && { text: extra, font: regular, size: h * 0.2 }
  ].filter(Boolean)
  const contactRaw = contact.reduce((a, l) => a + l.size * 0.92, 0)
  const contactFit = contactRaw ? Math.min(1, (h * 0.96) / contactRaw) : 1
  for (const l of contact) l.size = fitSize(l.font, l.text, l.size * contactFit * contactScale, box.w * 0.4)
  // Never taller than the strip, whatever the percentage says.
  const contactH = contact.reduce((a, l, i) => a + l.size * 0.74 + (i ? l.size * 0.3 : 0), 0)
  if (contactH > h) for (const l of contact) l.size *= h / contactH
  const contactW = contact.length ? Math.max(...contact.map((l) => l.font.widthOfTextAtSize(l.text, l.size))) : 0

  const qrW = header.qr && header.qr.size ? h : 0
  let logo = null
  let logoW = 0
  if (header.logo) {
    logo = await embedImage(pdf, header.logo)
    logoW = Math.min(h * logo.width / logo.height, box.w * 0.3)
  }

  // Horizontal slots for each block, per layout.
  const right = box.x + box.w
  const slots = {}
  const sideW = qrW + (qrW && contactW ? gap : 0) + contactW
  if (layout === 'brand-left') {
    slots.contact = { x: right - contactW, align: 'right' }
    slots.qr = { x: right - sideW }
    slots.brand = { x: box.x, w: box.w - sideW - (sideW ? gap * 2 : 0), align: 'left' }
  } else if (layout === 'brand-right') {
    slots.qr = { x: box.x }
    slots.contact = { x: box.x + qrW + (qrW ? gap : 0), align: 'left' }
    slots.brand = { x: box.x + sideW + (sideW ? gap * 2 : 0), w: box.w - sideW - (sideW ? gap * 2 : 0), align: 'right' }
  } else {
    slots.qr = { x: box.x }
    slots.contact = { x: right - contactW, align: 'right' }
    const side = Math.max(qrW, contactW) + gap * 2
    slots.brand = { x: box.x + side, w: box.w - side * 2, align: 'centre' }
  }

  // Contact text.
  const baselines = stackLines(contact, h)
  contact.forEach((l, i) => {
    const w = l.font.widthOfTextAtSize(l.text, l.size)
    const x = slots.contact.align === 'right' ? slots.contact.x + contactW - w : slots.contact.x
    texts.push({ text: l.text, x, y: box.y + baselines[i], size: l.size, width: w, weight: weight(l.font) })
  })

  const qr = qrW ? { x: slots.qr.x, y: box.y, size: qrW, n: header.qr.size, cell: qrW / header.qr.size, data: header.qr.data } : null

  // Brand block: logo then name over tagline, fitted into its slot.
  const brand = slots.brand
  const textRoom = Math.max(0, brand.w - (logo ? logoW + gap : 0))
  const lines = [
    name && { text: name, font: bold, size: h * (tagline ? 0.5 : 0.62) * nameScale },
    tagline && { text: tagline, font: regular, size: h * 0.24 * nameScale }
  ].filter(Boolean)
  for (const l of lines) l.size = fitSize(l.font, l.text, l.size, textRoom)
  const linesH = lines.reduce((a, l, i) => a + l.size * 0.74 + (i ? l.size * 0.3 : 0), 0)
  if (linesH > h) for (const l of lines) l.size *= h / linesH
  const textW = lines.length && textRoom > 0 ? Math.max(...lines.map((l) => l.font.widthOfTextAtSize(l.text, l.size))) : 0
  const blockW = (logo ? logoW : 0) + (logo && textW ? gap : 0) + textW
  let x = brand.align === 'left' ? brand.x : brand.align === 'right' ? brand.x + brand.w - blockW : brand.x + (brand.w - blockW) / 2
  let logoPlace = null
  if (logo) {
    const lh = logoW * logo.height / logo.width
    logoPlace = { image: logo, x, y: box.y + (h - lh) / 2, width: logoW, height: lh }
    x += logoW + gap
  }
  if (textW) {
    const ys = stackLines(lines, h)
    lines.forEach((l, i) => {
      const w = l.font.widthOfTextAtSize(l.text, l.size)
      const lx = brand.align === 'right' ? x + textW - w : brand.align === 'centre' ? x + (textW - w) / 2 : x
      texts.push({ text: l.text, x: lx, y: box.y + ys[i], size: l.size, width: w, weight: weight(l.font) })
    })
  }
  return { ink, fonts: { regular, bold }, texts, qr, logo: logoPlace }
}

// The header strip on its own, for the Settings preview: box-relative points
// with y down (SVG), so the screen draws exactly what the PDF will print.
async function headerPreview (sheetKey, header, { marks = true, insetPt } = {}) {
  const { SHEETS } = require('./cutline')
  const sheet = SHEETS[sheetKey] || SHEETS.a4
  const margins = sheetMargins({ marks, header: true, insetPt, headerHeightPt: header.heightPt })
  const box = headerBox(sheet.w, sheet.h, margins, header.heightPt)
  const plan = await layoutSheetHeader(await PDFDocument.create(), box, header)
  const flip = (y) => box.h - (y - box.y)
  return {
    w: box.w,
    h: box.h,
    sheet: sheet.label,
    color: /^#[0-9a-f]{6}$/i.test(String(header.color || '').trim()) ? header.color.trim() : '#000000',
    font: header.fontBytes ? 'custom' : (HEADER_FONTS[header.font] ? header.font : 'helvetica'),
    texts: plan.texts.map((t) => ({ text: t.text, x: t.x - box.x, y: flip(t.y), size: t.size, width: t.width, weight: t.weight })),
    qr: plan.qr && { x: plan.qr.x - box.x, y: flip(plan.qr.y + plan.qr.size), size: plan.qr.size, n: plan.qr.n, data: plan.qr.data },
    logo: plan.logo && { x: plan.logo.x - box.x, y: flip(plan.logo.y + plan.logo.height), width: plan.logo.width, height: plan.logo.height }
  }
}

// A blank sheet with only the marks and header, to check the header before a run.
async function buildHeaderProof (sheetKey, header, { marks = true, insetPt } = {}) {
  const { SHEETS } = require('./cutline')
  const sheet = SHEETS[sheetKey] || SHEETS.a4
  const margins = sheetMargins({ marks, header: true, insetPt, headerHeightPt: header.heightPt })
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([sheet.w, sheet.h])
  await drawSheetHeader(pdf, page, headerBox(sheet.w, sheet.h, margins, header.heightPt), header)
  if (marks) drawRegistrationMarks(page, sheetMarks(sheet.w, sheet.h, insetPt))
  // Show where stickers will start.
  page.drawRectangle({
    x: margins.left,
    y: margins.bottom,
    width: sheet.w - margins.left - margins.right,
    height: sheet.h - margins.top - margins.bottom,
    borderColor: rgb(0.75, 0.75, 0.75),
    borderWidth: 0.5,
    borderDashArray: [4, 4]
  })
  return pdf.save()
}

function addCutContourInk (pdf, page) {
  const ctx = pdf.context
  const tint = ctx.register(ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 1, 0, 0], N: 1 }))
  const space = ctx.register(ctx.obj([PDFName.of('Separation'), PDFName.of('CutContour'), PDFName.of('DeviceCMYK'), tint]))
  const { Resources } = page.node.normalizedEntries()
  const spaces = Resources.lookupMaybe(PDFName.of('ColorSpace'), PDFDict) || ctx.obj({})
  spaces.set(PDFName.of('CutContour'), space)
  Resources.set(PDFName.of('ColorSpace'), spaces)
  return page.node.newExtGState('GS', ctx.register(ctx.obj({ Type: 'ExtGState', OP: true, op: true, OPM: 1 })))
}

function pathOperators (path, dx, dy) {
  return path.map((cmd) => {
    if (cmd[0] === 'M') return moveTo(cmd[1] + dx, cmd[2] + dy)
    if (cmd[0] === 'L') return lineTo(cmd[1] + dx, cmd[2] + dy)
    if (cmd[0] === 'C') return appendBezierCurve(cmd[1] + dx, cmd[2] + dy, cmd[3] + dx, cmd[4] + dy, cmd[5] + dx, cmd[6] + dy)
    return closePath()
  })
}

const CUT_LINE_WIDTH_PT = 0.25

async function buildStickerPdf (imageBytes, size, fitMode, watermark, colour, cut, { cutLine = true, trimToSize = false } = {}) {
  const layout = stickerLayout(size, cut)
  const { wPt, hPt, cellW, cellH } = layout
  const b = cut.bleedPt

  const pdf = await PDFDocument.create()
  const image = await embedImage(pdf, imageBytes)
  // An office printer has no use for the bleed and would shrink the page to
  // fit its paper, so a single sticker prints on a page of its own size, the
  // drawing moved down and left by the bleed. A page box that starts past
  // zero would do the same on paper, but PDF viewers place it unreliably.
  const trimmed = trimToSize && layout.count === 1 && !layout.placements
  const page = pdf.addPage(trimmed ? [wPt, hPt] : [layout.pageW, layout.pageH])
  if (trimmed) {
    page.translateContent(-b, -b)
  } else if (layout.count === 1) {
    // Lets imposition software find the finished size without guessing.
    page.setBleedBox(0, 0, cellW, cellH)
    page.setTrimBox(b, b, wPt, hPt)
  }

  // A contour cut may have shrunk the art to fit its border; use that placement.
  const rect = cut.imageRect || stickerImageRect(image.width, image.height, wPt, hPt, fitMode, b)
  const designs = layout.placements ? layout.placements.map((p) => placedDesign(layout, cut, p)) : null
  // Each design shows only its own part of the image, plus a little past its
  // cut so a blade landing slightly off still finds colour, not paper.
  for (const d of designs || []) {
    const e = b * d.scale
    const box = d.part.box
    page.pushOperators(pushGraphicsState(),
      rectangle(box.x * d.scale + d.dx - e, box.y * d.scale + d.dy - e, box.w * d.scale + 2 * e, box.h * d.scale + 2 * e),
      clipPath(), endPath())
    page.drawImage(image, { x: rect.x * d.scale + d.dx, y: rect.y * d.scale + d.dy, width: rect.width * d.scale, height: rect.height * d.scale })
    page.pushOperators(popGraphicsState())
  }
  for (const cell of designs ? [] : layout.cells) {
    // Clip to this sticker's bleed box, so a Fill overflow never lands on its
    // neighbour. Staggered rows nest into each other, so there the bleed is round.
    const bleedClip = layout.pattern === 'staggered'
      ? pathOperators(shapeCutPath('circle', cellW, cellH), cell.x, cell.y)
      : [rectangle(cell.x, cell.y, cellW, cellH)]
    page.pushOperators(pushGraphicsState(), ...bleedClip, clipPath(), endPath())
    page.drawImage(image, { x: cell.x + b + rect.x, y: cell.y + b + rect.y, width: rect.width, height: rect.height })
    page.pushOperators(popGraphicsState())
  }

  if (watermark && watermark.text) {
    drawWatermark(page, await pdf.embedFont(StandardFonts.HelveticaBold), watermark, colour, layout.pageW, layout.pageH)
  }

  if (cutLine) {
    const gs = addCutContourInk(pdf, page)
    page.pushOperators(
      pushGraphicsState(),
      setGraphicsState(gs),
      PDFOperator.of(PDFOperatorNames.StrokingColorspace, [PDFName.of('CutContour')]),
      PDFOperator.of(PDFOperatorNames.StrokingColorN, [PDFNumber.of(1)]),
      setLineWidth(CUT_LINE_WIDTH_PT)
    )
    if (designs) for (const d of designs) page.pushOperators(...pathOperators(d.path, 0, 0))
    else for (const cell of layout.cells) page.pushOperators(...pathOperators(cut.path, cell.x + b, cell.y + b))
    page.pushOperators(stroke(), popGraphicsState())
  }

  if (layout.marks.length) drawRegistrationMarks(page, layout.marks)
  if (layout.header && cut.header) await drawSheetHeader(pdf, page, layout.header, cut.header)

  return pdf.save()
}

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

const MICRONS_PER_PT = 25400 / 72

// Page size for webContents.print: microns, portrait order, plus the
// orientation, so a landscape page reaches the driver as landscape paper of the
// right size rather than a portrait sheet the job is squeezed onto.
function printPageSetup (wPt, hPt) {
  const w = Math.round(wPt * MICRONS_PER_PT)
  const h = Math.round(hPt * MICRONS_PER_PT)
  return {
    pageSize: { width: Math.min(w, h), height: Math.max(w, h) },
    landscape: w > h
  }
}

// Closing the print dialog is a choice, not a failure. Electron reports it as
// a failure reason ("Print job canceled" on macOS, "cancelled" elsewhere).
function isPrintCancel (reason) {
  return /cancel/i.test(String(reason || ''))
}

// Images Codex has finished writing. A file counts once its size is the same
// on two polls in a row, so a half-written PNG is never shown as a broken
// tile. previous: Map name → size from the last poll; entries: [{ name, size }].
function settledFiles (previous, entries) {
  return entries
    .filter(({ name, size }) => size > 0 && previous.get(name) === size)
    .map(({ name }) => name)
    .sort()
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

function slugify (prompt) {
  const slug = prompt.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32)
    .replace(/-$/, '')
  return slug || 'artwork'
}

function today (date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Largest raster export: 1,000 MP. The biggest preset, a 4 × 10 ft banner at
// 300 DPI, is about 520 MP (some 1.5 GB of pixels in memory), so every preset
// still exports at the default DPI. Past the cap is a typo, and the export
// would stall or crash the app, so it is refused with what to change.
const MAX_RASTER_PIXELS = 1000e6

// Pixel canvas for a page at a given DPI — what raster exports are sized to.
function pixelCanvas (wPt, hPt, dpi) {
  const width = Math.max(1, Math.round((wPt / 72) * dpi))
  const height = Math.max(1, Math.round((hPt / 72) * dpi))
  if (!Number.isFinite(width) || !Number.isFinite(height) || width * height > MAX_RASTER_PIXELS) {
    const mp = Math.round((width * height) / 1e6)
    throw new Error(`At ${Math.round(dpi)} DPI this page is ${Number.isFinite(mp) ? mp.toLocaleString('en') : 'too many'} megapixels, more than a PNG, JPEG or TIFF export can hold here. ` +
      'Lower the DPI, or export PDF, which carries the image at its own resolution.')
  }
  return { width, height }
}

// How far to upscale a render so it reaches the DPI its page size wants.
// Real-ESRGAN only does 4×, so that is the ceiling — a big banner may still
// fall short, but by far less. Below ~5% gain the wait is not worth it.
const UPSCALE_MAX = 4

function upscalePlan (srcW, srcH, wPt, hPt, fitMode = 'fill') {
  const ptPerPx = fitMode === 'fit'
    ? Math.min(wPt / srcW, hPt / srcH)
    : Math.max(wPt / srcW, hPt / srcH)
  const dpi = 72 / ptPerPx
  const { want } = dpiAdvice(wPt, hPt, dpi)
  const factor = Math.min(UPSCALE_MAX, want / dpi)
  if (factor <= 1.05) return { needed: false, dpi: Math.round(dpi), want }
  return {
    needed: true,
    factor,
    width: Math.round(srcW * factor),
    height: Math.round(srcH * factor),
    dpi: Math.round(dpi),
    reachedDpi: Math.round(dpi * factor),
    want
  }
}

module.exports = {
  printPageSetup,
  isPrintCancel,
  settledFiles,
  stickerImageRect,
  buildHeaderProof,
  headerPreview,
  HEADER_LAYOUTS,
  HEADER_FONTS,
  stickerLayout,
  placedDesign,
  hasDesigns,
  CUT_LINE_WIDTH_PT,
  upscalePlan,
  UPSCALE_MAX,
  EXPORT_FORMATS,
  COLOUR_SPACES,
  CMYK_CAPABLE,
  watermarkTiles,
  watermarkSvg,
  pixelCanvas,
  MAX_RASTER_PIXELS,
  MAX_SIDE_PT,
  PT_PER_UNIT,
  UNITS,
  SIZE_PRESETS,
  toPoints,
  renderSizeFor,
  aspectFor,
  aspectStrain,
  ratioLabel,
  clip,
  classifyFailure,
  CODEX_TESTED,
  codexVersionCheck,
  isNewerVersion,
  releaseHighlights,
  supportMessage,
  generateInstruction,
  dpiAdvice,
  pngSize,
  sizeToPoints,
  drawRect,
  buildPdf,
  slugify,
  today
}
