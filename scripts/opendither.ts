#!/usr/bin/env -S npx tsx
/**
 * opendither — headless OpenDithering for images already at panel size.
 *
 * No resize, no crop, no canvas: reads pixels, runs the app's real adjustment
 * pipeline and dithering, optionally DBS-refines, swaps to the ideal palette,
 * writes PNG/BMP. Driven by the JSON the panel's "Config ↓" button exports.
 *
 *   npm run dither -- -c config.json -i in.png -o out.png
 *   npm run dither -- -c config.json -i "photos/*.png" -o out/ --refine --jobs 4
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'
import { PNG } from 'pngjs'
import type { Palette, ProcessingSettings } from '../src/types'

// ── ImageData polyfill (same as scripts/benchmark.ts) ───────────────────────
class ImageDataPolyfill {
  data: Uint8ClampedArray
  width: number
  height: number
  constructor(a: Uint8ClampedArray | number, b: number, c?: number) {
    if (typeof a === 'number') { this.width = a; this.height = b; this.data = new Uint8ClampedArray(a * b * 4) }
    else { this.data = a; this.width = b; this.height = c ?? a.length / 4 / b }
  }
}
;(globalThis as unknown as { ImageData: unknown }).ImageData = ImageDataPolyfill

async function importMods() {
  const [pipeline, tone, dbs, palettes, types, displays] = await Promise.all([
    import('../src/processing/pipeline'),
    import('../src/processing/tone'),
    import('../src/dithering/dbs'),
    import('../src/palettes/index'),
    import('../src/types'),
    import('../src/displays/presets'),
  ])
  return { pipeline, tone, dbs, palettes, types, displays }
}
type Mods = Awaited<ReturnType<typeof importMods>>
let modsPromise: Promise<Mods> | null = null
const mods = () => (modsPromise ??= importMods())

// ── Image I/O ───────────────────────────────────────────────────────────────
interface Raw { data: Uint8ClampedArray; width: number; height: number }

async function readImage(file: string): Promise<Raw> {
  const buf = readFileSync(file)
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  if (isPng) {
    const png = PNG.sync.read(buf)
    return { data: new Uint8ClampedArray(png.data), width: png.width, height: png.height }
  }
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  if (isJpeg) {
    let decode: (b: Buffer, o?: Record<string, unknown>) => { data: Uint8Array; width: number; height: number }
    try {
      const lib = await import('jpeg-js')
      decode = (lib.default ?? lib).decode
    } catch {
      throw new Error('JPEG input needs the decoder: npm i -D jpeg-js  (or convert to PNG)')
    }
    const out = decode(buf, { useTArray: true, maxMemoryUsageInMB: 1024 })
    return { data: new Uint8ClampedArray(out.data), width: out.width, height: out.height }
  }
  throw new Error('Unsupported input format (PNG and JPEG only)')
}

function rotatePixels(pixels: Uint8ClampedArray, width: number, height: number, degrees: number): Raw {
  if (degrees === 0) return { data: pixels, width, height }
  const out = new Uint8ClampedArray(pixels.length)
  if (degrees === 180) {
    const total = width * height
    for (let i = 0; i < total; i++) {
      const s = (total - 1 - i) * 4, d = i * 4
      out[d] = pixels[s]; out[d + 1] = pixels[s + 1]; out[d + 2] = pixels[s + 2]; out[d + 3] = pixels[s + 3]
    }
    return { data: out, width, height }
  }
  for (let oy = 0; oy < width; oy++) {
    for (let ox = 0; ox < height; ox++) {
      const s = degrees === 90
        ? ((height - 1 - ox) * width + oy) * 4
        : (ox * width + (width - 1 - oy)) * 4
      const d = (oy * height + ox) * 4
      out[d] = pixels[s]; out[d + 1] = pixels[s + 1]; out[d + 2] = pixels[s + 2]; out[d + 3] = pixels[s + 3]
    }
  }
  return { data: out, width: height, height: width }
}

function encodeBmp(img: Raw): Buffer {
  const W = img.width, H = img.height
  const rowStride = Math.ceil(W * 3 / 4) * 4
  const pixelDataSize = rowStride * H
  const buf = Buffer.alloc(54 + pixelDataSize)
  buf[0] = 0x42; buf[1] = 0x4d
  buf.writeUInt32LE(54 + pixelDataSize, 2)
  buf.writeUInt32LE(0, 6)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(W, 18)
  buf.writeInt32LE(H, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  buf.writeUInt32LE(0, 30)
  buf.writeUInt32LE(pixelDataSize, 34)
  const src = img.data
  for (let y = 0; y < H; y++) {
    const dstRow = 54 + (H - 1 - y) * rowStride
    const srcRow = y * W * 4
    for (let x = 0; x < W; x++) {
      const s = srcRow + x * 4, d = dstRow + x * 3
      buf[d] = src[s + 2]; buf[d + 1] = src[s + 1]; buf[d + 2] = src[s]
    }
  }
  return buf
}

function writeImage(path: string, img: Raw, format: Format): void {
  mkdirSync(dirname(resolve(path)), { recursive: true })
  if (format === 'bmp') { writeFileSync(path, encodeBmp(img)); return }
  const png = new PNG({ width: img.width, height: img.height })
  png.data = Buffer.from(img.data)
  writeFileSync(path, PNG.sync.write(png))
}

// ── Config / job model ──────────────────────────────────────────────────────
type Format = 'png' | 'bmp'

interface Config {
  display?: { presetId?: string; width?: number; height?: number; paletteGroupId?: string; calibrationVariantId?: string }
  preset?: string
  settings?: Record<string, unknown>
  dbs?: { maxPasses?: number; viewingDistanceCm?: number; ppi?: number; highlightLift?: number; liftTolerance?: number; useMixing?: boolean }
  export?: { format?: Format }
}

interface Job {
  file: string
  outPath: string
  settings: ProcessingSettings
  paletteGroupId: string
  variantId: string
  expectW: number | null
  expectH: number | null
  checkSize: boolean
  rotation: number
  refine: boolean
  maxPasses: number
  distanceCm: number
  ppi: number | null
  diagonalInches: number | null
  highlightLift: number
  liftTolerance: number
  useMixing: boolean
  format: Format
  measured: boolean
}

interface JobResult {
  outPath: string; width: number; height: number; ms: number
  passes?: number; reduction?: number; mixing?: boolean; ppi?: number
}

// ── Arguments ───────────────────────────────────────────────────────────────
const HELP = `opendither — headless OpenDithering (images must already be at panel size)

  opendither -c config.json -i <input...> -o <output> [options]

Input / output
  -c, --config <file>     Config JSON from the panel's "Config ↓" button
  -i, --input <path>      File, directory, or glob; repeatable
  -o, --output <path>     File (single input) or directory (batch)
      --suffix <s>        Batch filename suffix (default "_dithered", "" to disable)
      --format png|bmp    Override the config's export format
      --measured          Write calibrated (device-appearance) colours instead of ideal

Processing
      --preset <name>     balanced | predbs | vivid | soft | grayscale | none
      --algorithm <id>    floyd-steinberg | atkinson | dizzy | knox | riemersma | …
      --palette <id>      Palette variant, e.g. spectra6-guysie-7in09
      --set <key=value>   Any ProcessingSettings field, repeatable
                          --set saturation=1.4 --set clarity=0.3
                          hueSatBands takes six comma-separated numbers
      --rotation <deg>    0 | 90 | 180 | 270 (default 0; config rotation is ignored)

Size
      --size <WxH>        Expected panel size, checked against each image
      --no-size-check     Accept any input size
      --diagonal <in>     Physical diagonal, used to derive PPI from the image size

DBS refine
      --refine            Run Direct Binary Search after dithering
      --passes <n>        Max passes (config, else 10)
      --distance <cm>     Viewing distance (config, else 40; 25 with a mixing model)
      --ppi <n>           Panel pixel density (config, else derived, else 127)
      --lift <0..1>       Highlight lift on the refine target
      --lift-tolerance <n>  OKLab chroma where the lift fades out
      --no-mixing         Ignore the calibration's measured mixing model

Run
      --jobs <n>          Parallel workers (default 1; DBS ≈300 MB each at 1200×1600)
      --dry-run           Print the plan, write nothing
  -q, --quiet             Only errors
  -h, --help              This text
`

interface Opts {
  config: string | null
  inputs: string[]
  output: string
  suffix: string
  format: Format | null
  measured: boolean
  preset: string | null
  algorithm: string | null
  palette: string | null
  size: [number, number] | null
  checkSize: boolean
  diagonal: number | null
  rotation: number
  sets: [string, string][]
  refine: boolean
  passes: number | null
  distance: number | null
  ppi: number | null
  lift: number | null
  liftTolerance: number | null
  mixing: boolean | null
  jobs: number
  dryRun: boolean
  quiet: boolean
}

const BOOL_FLAGS = new Set(['refine', 'no-mixing', 'measured', 'dry-run', 'quiet', 'help', 'no-size-check'])

function parseArgs(argv: string[]): Opts {
  const o: Opts = {
    config: null, inputs: [], output: '', suffix: '_dithered', format: null, measured: false,
    preset: null, algorithm: null, palette: null, size: null, checkSize: true, diagonal: null,
    rotation: 0, sets: [], refine: false, passes: null, distance: null, ppi: null, lift: null,
    liftTolerance: null, mixing: null, jobs: 1, dryRun: false, quiet: false,
  }
  const short: Record<string, string> = { c: 'config', i: 'input', o: 'output', q: 'quiet', h: 'help' }
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]
    if (!a.startsWith('-')) throw new Error(`Unexpected argument "${a}" (inputs need -i)`)
    a = a.replace(/^--?/, '')
    if (short[a]) a = short[a]
    let val: string | null = null
    const eq = a.indexOf('=')
    if (eq >= 0) { val = a.slice(eq + 1); a = a.slice(0, eq) }
    if (!BOOL_FLAGS.has(a)) {
      if (val === null) { val = argv[++i]; if (val === undefined) throw new Error(`--${a} needs a value`) }
    } else if (val === null) val = 'true'
    const num = (s: string) => { const n = Number(s); if (!isFinite(n)) throw new Error(`--${a}: "${s}" is not a number`); return n }
    switch (a) {
      case 'help': process.stdout.write(HELP); process.exit(0)
      case 'config': o.config = val; break
      case 'input': o.inputs.push(val!); break
      case 'output': o.output = val!; break
      case 'suffix': o.suffix = val!; break
      case 'format':
        if (val !== 'png' && val !== 'bmp') throw new Error('--format must be png or bmp')
        o.format = val; break
      case 'measured': o.measured = true; break
      case 'preset': o.preset = val; break
      case 'algorithm': o.algorithm = val; break
      case 'palette': o.palette = val; break
      case 'size': {
        const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(val!)
        if (!m) throw new Error('--size must look like 1200x1600')
        o.size = [Number(m[1]), Number(m[2])]; break
      }
      case 'no-size-check': o.checkSize = false; break
      case 'diagonal': o.diagonal = num(val!); break
      case 'rotation': {
        const d = num(val!)
        if (![0, 90, 180, 270].includes(d)) throw new Error('--rotation must be 0, 90, 180 or 270')
        o.rotation = d; break
      }
      case 'set': {
        const k = val!.indexOf('=')
        if (k < 0) throw new Error('--set needs key=value')
        o.sets.push([val!.slice(0, k).trim(), val!.slice(k + 1).trim()]); break
      }
      case 'refine': o.refine = true; break
      case 'passes': o.passes = Math.max(1, Math.round(num(val!))); break
      case 'distance': o.distance = num(val!); break
      case 'ppi': o.ppi = num(val!); break
      case 'lift': o.lift = num(val!); break
      case 'lift-tolerance': o.liftTolerance = num(val!); break
      case 'no-mixing': o.mixing = false; break
      case 'jobs': o.jobs = Math.max(1, Math.round(num(val!))); break
      case 'dry-run': o.dryRun = true; break
      case 'quiet': o.quiet = true; break
      default: throw new Error(`Unknown option --${a} (see --help)`)
    }
  }
  if (!o.inputs.length) throw new Error('No input. Use -i <file|dir|glob>.')
  if (!o.output && !o.dryRun) throw new Error('No output. Use -o <file|dir>.')
  return o
}

// ── Input expansion ─────────────────────────────────────────────────────────
const IMAGE_EXT = /\.(png|jpe?g)$/i
const posix = (p: string) => p.split(sep).join('/')

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile()) out.push(p)
  }
  return out
}

function globFiles(pattern: string): string[] {
  const parts = posix(resolve(pattern)).split('/')
  let i = 0
  while (i < parts.length && !/[*?]/.test(parts[i])) i++
  const base = parts.slice(0, i).join('/') || '/'
  const rel = parts.slice(i).join('/')
  const rx = new RegExp('^' + rel
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]') + '$')
  if (!existsSync(base)) return []
  return walk(base).filter(f => rx.test(posix(f).slice(base.length + 1))).sort()
}

function expandInputs(patterns: string[]): string[] {
  const out: string[] = []
  for (const p of patterns) {
    if (existsSync(p)) {
      if (statSync(p).isDirectory()) out.push(...walk(p).filter(f => IMAGE_EXT.test(f)).sort())
      else out.push(resolve(p))
    } else if (/[*?]/.test(p)) {
      const hits = globFiles(p).filter(f => IMAGE_EXT.test(f))
      if (!hits.length) throw new Error(`No files match "${p}"`)
      out.push(...hits)
    } else throw new Error(`Input not found: ${p}`)
  }
  return [...new Set(out)]
}

const stripExt = (n: string) => n.replace(/\.[^.]+$/, '')

function outPathFor(file: string, o: Opts, batch: boolean, format: Format): string {
  const target = o.output || '.'
  const asDir = batch || target.endsWith(sep) || target.endsWith('/') ||
    (existsSync(target) && statSync(target).isDirectory())
  if (asDir) return join(target, stripExt(basename(file)) + o.suffix + '.' + format)
  const want = '.' + format
  return extname(target).toLowerCase() === want ? target : stripExt(target) + want
}

// ── The work ────────────────────────────────────────────────────────────────
async function processJob(job: Job, onPass?: (pass: number, max: number) => void): Promise<JobResult> {
  const t0 = performance.now()
  const m = await mods()
  const palette: Palette = m.palettes.getPaletteVariant(job.paletteGroupId, job.variantId)
  const src = await readImage(job.file)

  if (job.checkSize && job.expectW && job.expectH) {
    const ok = (src.width === job.expectW && src.height === job.expectH) ||
               (src.width === job.expectH && src.height === job.expectW)
    if (!ok) throw new Error(`image is ${src.width}×${src.height}, panel expects ${job.expectW}×${job.expectH} (--no-size-check to ignore)`)
  }

  const work = new ImageDataPolyfill(src.data, src.width, src.height) as unknown as ImageData
  m.pipeline.applyAdjustments(work, palette, job.settings)
  const target = new ImageDataPolyfill(new Uint8ClampedArray(work.data), work.width, work.height) as unknown as ImageData
  let measured = m.pipeline.ditherStep(work, palette, job.settings)
  let ideal = m.pipeline.swapToIdeal(measured, palette)

  let passes: number | undefined, reduction: number | undefined, mixing: boolean | undefined
  let ppiUsed: number | undefined

  if (job.refine) {
    const ppi = job.ppi ?? (job.diagonalInches
      ? Math.round(Math.hypot(src.width, src.height) / job.diagonalInches)
      : 127)
    ppiUsed = ppi
    const dbsTarget = new ImageDataPolyfill(new Uint8ClampedArray(target.data), target.width, target.height) as unknown as ImageData
    m.tone.applyHighlightLift(
      dbsTarget.data, palette, job.highlightLift, job.liftTolerance,
      job.settings.compressDynamicRange && job.settings.drcMode === 'whitepoint',
    )
    const init = m.dbs.indicesFromMeasured(measured, palette)
    const res = m.dbs.dbsRefine(dbsTarget, init, palette, {
      viewingDistanceCm: job.distanceCm,
      ppi,
      maxPasses: job.maxPasses,
      useMixing: job.useMixing,
      onPass: (p: number) => onPass?.(p, job.maxPasses),
    })
    passes = res.stats.passes
    reduction = (1 - res.stats.finalE / res.stats.initialE) * 100
    mixing = res.stats.mixing
    measured = m.dbs.measuredFromIndices(res.idx, target.width, target.height, palette)
    ideal = m.pipeline.swapToIdeal(measured, palette)
  }

  const chosen = job.measured ? measured : ideal
  const rot = rotatePixels(chosen.data, chosen.width, chosen.height, job.rotation)
  writeImage(job.outPath, rot, job.format)
  return { outPath: job.outPath, width: rot.width, height: rot.height, ms: performance.now() - t0, passes, reduction, mixing, ppi: ppiUsed }
}

// ── Plan ────────────────────────────────────────────────────────────────────
async function buildJobs(o: Opts): Promise<Job[]> {
  const m = await mods()
  const cfg: Config = o.config ? JSON.parse(readFileSync(o.config, 'utf8')) as Config : {}
  const d = cfg.display ?? {}

  const presetName = (o.preset ?? cfg.preset ?? 'balanced') as keyof typeof m.types.PRESETS
  const base = m.types.PRESETS[presetName] ?? m.types.BALANCED_PRESET
  const settings = { ...base, ...(cfg.settings ?? {}) } as ProcessingSettings
  settings.hueSatBands = [...(settings.hueSatBands ?? [1, 1, 1, 1, 1, 1])] as ProcessingSettings['hueSatBands']
  if (o.algorithm) settings.ditherAlgorithm = o.algorithm
  for (const [k, v] of o.sets) {
    if (k === 'hueSatBands') {
      const parts = v.split(',').map(Number)
      if (parts.length !== 6 || parts.some(n => !isFinite(n))) throw new Error('--set hueSatBands needs six numbers')
      settings.hueSatBands = parts as ProcessingSettings['hueSatBands']
      continue
    }
    if (!(k in settings)) throw new Error(`--set: unknown setting "${k}"`)
    const cur = (settings as unknown as Record<string, unknown>)[k]
    const next = typeof cur === 'boolean' ? (v === 'true' || v === '1') : typeof cur === 'number' ? Number(v) : v
    if (typeof cur === 'number' && !isFinite(next as number)) throw new Error(`--set ${k}: "${v}" is not a number`)
    ;(settings as unknown as Record<string, unknown>)[k] = next
  }

  const device = m.displays.DISPLAY_PRESETS.find(p => p.id === (d.presetId ?? 'custom'))
  let paletteGroupId = d.paletteGroupId ?? device?.paletteGroupId ?? 'spectra6'
  let variantId = d.calibrationVariantId ?? m.palettes.getPaletteGroup(paletteGroupId).variants[0].id
  if (o.palette) {
    const p = m.palettes.getPalette(o.palette)
    variantId = p.id
    const owner = m.palettes.getAllPaletteGroups().find(g => g.variants.some(v => v.id === p.id))
    if (owner) paletteGroupId = owner.id
  }
  const palette = m.palettes.getPaletteVariant(paletteGroupId, variantId)

  const [expectW, expectH] = o.size ??
    (device && device.id !== 'custom' ? [device.width, device.height]
      : [d.width ?? null, d.height ?? null])

  const useMixing = o.mixing ?? cfg.dbs?.useMixing ?? true
  const mixingActive = useMixing && !!palette.mixing
  const distanceCm = o.distance ?? cfg.dbs?.viewingDistanceCm ?? (mixingActive ? 25 : 40)

  const format: Format = o.format ?? cfg.export?.format ?? 'png'
  const files = expandInputs(o.inputs)
  const batch = files.length > 1

  return files.map(file => ({
    file,
    outPath: outPathFor(file, o, batch, format),
    settings, paletteGroupId, variantId,
    expectW: expectW ?? null, expectH: expectH ?? null, checkSize: o.checkSize,
    rotation: o.rotation,
    refine: o.refine,
    maxPasses: o.passes ?? cfg.dbs?.maxPasses ?? 10,
    distanceCm,
    ppi: o.ppi ?? cfg.dbs?.ppi ?? null,
    diagonalInches: o.diagonal ?? device?.diagonalInches ?? null,
    highlightLift: o.lift ?? cfg.dbs?.highlightLift ?? 0,
    liftTolerance: o.liftTolerance ?? cfg.dbs?.liftTolerance ?? m.tone.HIGHLIGHT_TINT_TOLERANCE,
    useMixing,
    format, measured: o.measured,
  }))
}

// ── Reporting ───────────────────────────────────────────────────────────────
let progressLine = false
function clearProgress() { if (progressLine) { process.stdout.write('\r\x1b[K'); progressLine = false } }
function report(i: number, n: number, job: Job, res: JobResult, quiet: boolean) {
  if (quiet) return
  clearProgress()
  const dbs = res.passes !== undefined
    ? ` · DBS ${res.passes}p −${res.reduction!.toFixed(1)}% @${res.ppi}ppi${res.mixing ? ' mixing' : ''}`
    : ''
  process.stdout.write(`[${i}/${n}] ${basename(job.file)} → ${res.outPath} (${res.width}×${res.height}, ${(res.ms / 1000).toFixed(1)}s${dbs})\n`)
}

async function runSequential(jobs: Job[], o: Opts, offset = 0): Promise<number> {
  let failed = 0
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]
    const onPass = (!o.quiet && jobs.length === 1 && process.stdout.isTTY)
      ? (p: number, max: number) => { progressLine = true; process.stdout.write(`\rDBS pass ${p}/${max}…`) }
      : undefined
    try {
      report(offset + i + 1, offset + jobs.length, job, await processJob(job, onPass), o.quiet)
    } catch (e) {
      clearProgress(); failed++
      process.stderr.write(`[${offset + i + 1}] ${basename(job.file)} FAILED: ${e instanceof Error ? e.message : String(e)}\n`)
    }
  }
  return failed
}

async function runPool(jobs: Job[], o: Opts): Promise<number> {
  const self = fileURLToPath(import.meta.url)
  let next = 0, finished = 0, failed = 0, settled = false
  return new Promise<number>(done => {
    const workers: Worker[] = []
    const finish = () => {
      if (settled) return
      settled = true
      for (const w of workers) void w.terminate()
      done(failed)
    }
    const fallback = async (why: string) => {
      if (settled) return
      settled = true
      for (const w of workers) void w.terminate()
      if (!o.quiet) process.stderr.write(`Workers unavailable (${why}); running sequentially.\n`)
      done(failed + await runSequential(jobs.slice(finished), o, finished))
    }
    const feed = (w: Worker) => {
      if (next >= jobs.length) { w.postMessage({ type: 'exit' }); return }
      const id = next++
      w.postMessage({ type: 'job', id, job: jobs[id] })
    }
    for (let k = 0; k < Math.min(o.jobs, jobs.length); k++) {
      const w = new Worker(self)
      workers.push(w)
      w.on('message', (msg: { type: string; id?: number; res?: JobResult; error?: string; pass?: number; max?: number }) => {
        if (msg.type === 'ready') { feed(w); return }
        if (msg.type === 'progress') {
          if (!o.quiet && process.stdout.isTTY) { progressLine = true; process.stdout.write(`\r[${finished + 1}/${jobs.length}] DBS pass ${msg.pass}/${msg.max}…`) }
          return
        }
        if (msg.type === 'done' && msg.res) {
          finished++
          report(finished, jobs.length, jobs[msg.id!], msg.res, o.quiet)
          if (finished + failed >= jobs.length) finish(); else feed(w)
          return
        }
        if (msg.type === 'fail') {
          failed++; finished++
          clearProgress()
          process.stderr.write(`${basename(jobs[msg.id!].file)} FAILED: ${msg.error}\n`)
          if (finished >= jobs.length) finish(); else feed(w)
        }
      })
      w.on('error', e => { if (finished === 0) void fallback(e.message); else { failed++; if (finished + failed >= jobs.length) finish() } })
      w.on('exit', () => { if (!settled && finished + failed >= jobs.length) finish() })
    }
  })
}

async function workerMain(): Promise<void> {
  const port = parentPort!
  port.on('message', async (msg: { type: string; id?: number; job?: Job }) => {
    if (msg.type === 'exit') process.exit(0)
    if (msg.type !== 'job' || !msg.job) return
    try {
      const res = await processJob(msg.job, (pass, max) => port.postMessage({ type: 'progress', id: msg.id, pass, max }))
      port.postMessage({ type: 'done', id: msg.id, res })
    } catch (e) {
      port.postMessage({ type: 'fail', id: msg.id, error: e instanceof Error ? e.message : String(e) })
    }
  })
  await mods()
  port.postMessage({ type: 'ready' })
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2))
  const jobs = await buildJobs(o)
  const j = jobs[0]
  if (!o.quiet) {
    const p = (await mods()).palettes.getPaletteVariant(j.paletteGroupId, j.variantId)
    process.stdout.write(
      `${jobs.length} image${jobs.length === 1 ? '' : 's'} · ${p.name} (${j.variantId}) · ${j.settings.ditherAlgorithm} · ` +
      (j.refine ? `DBS ≤${j.maxPasses}p @ ${j.distanceCm}cm` : 'no refine') +
      (j.rotation ? ` · rot ${j.rotation}°` : '') + '\n')
  }
  if (o.dryRun) { for (const job of jobs) process.stdout.write(`${job.file} → ${job.outPath}\n`); return }
  const failed = o.jobs > 1 && jobs.length > 1 ? await runPool(jobs, o) : await runSequential(jobs, o)
  clearProgress()
  if (failed) { process.stderr.write(`${failed} of ${jobs.length} failed.\n`); process.exitCode = 1 }
}

if (isMainThread) {
  main().catch(e => { process.stderr.write(`opendither: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
} else {
  workerMain().catch(e => { process.stderr.write(`worker: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
}