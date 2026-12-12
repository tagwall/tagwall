import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { PaintedRegion } from './usePaintedRegions'

/**
 * In-progress paint not yet submitted to the chain. Holds the quantized
 * RGB grid plus the (x, y) position on the canvas.
 */
export interface PaintDraft {
  /**
   * 'image': an uploaded file, movable and resizable. 'drawn': pixels the
   * visitor placed by hand; fixed where they were drawn, mostly transparent,
   * and priced pixel by pixel (useDraftQuote). A shared drawing (GitLab #5)
   * is a 'drawn' one too.
   */
  kind: 'image' | 'drawn'
  /** Original image filename for display. */
  name: string
  /** Natural pixel width of the uploaded image. */
  sourceW: number
  /** Natural pixel height of the uploaded image. */
  sourceH: number
  /** Stamp width in canvas pixels. */
  w: number
  /** Stamp height in canvas pixels. */
  h: number
  /** Left edge on the canvas. */
  x: number
  /** Top edge on the canvas. */
  y: number
  /**
   * Row-major flat RGB array, length `w * h`. Each entry is a 24-bit colour
   * 0x00RRGGBB or the transparent sentinel 0xFFFFFFFF (matches
   * Canvas.sol's TRANSPARENT). Passed directly as the `colors[]` argument
   * to `paint()`.
   */
  colors: number[]
  /** Thumbnail data-URL for the control panel preview chip. */
  thumbUrl: string
}

export interface PaintDraftParams {
  /** Canvas width in pixels, needed for clamping `x`. */
  canvasWidth: number
  /** Canvas height in pixels, needed for clamping `y`. */
  canvasHeight: number
  /**
   * Hard cap on stamp side length (in canvas pixels). Enforced by the UI
   * independently of the per-tx pixel cap. See MAX_STAMP_SIDE in App.tsx.
   */
  maxStampSide: number
  /**
   * Currently-painted regions, used to pick an initial position that
   * doesn't overlap existing stamps. Optional; missing = fall back to
   * canvas-centre placement.
   */
  regions?: readonly PaintedRegion[]
  /**
   * Callback that returns the currently-visible canvas viewport rect
   * in CANVAS pixel coords (x, y, w, h), or null if the user is at
   * zoom = 1 and seeing the whole canvas. Called inside `load()` so a
   * draft uploaded while zoomed in lands within the visible area.
   * Without this, a random placement could land far outside the
   * user's view and they wouldn't see their draft until they scroll.
   * Operator preference 2026-05-25.
   */
  getViewport?: () => { x: number; y: number; w: number; h: number } | null
  /**
   * The spot the visitor picked on the wall before uploading, in canvas
   * pixels, or null. When set, the new draft is centred on it (clamped to
   * the canvas) instead of being placed in a random free slot.
   */
  getPreferredSpot?: () => { x: number; y: number } | null
  /**
   * Told about every change this visitor makes to a drawing, as flat
   * [x, y, colour, ...] with colour -1 for an erased pixel. A shared
   * drawing (GitLab #5) passes them on to everyone else drawing it.
   */
  onDrawChange?: (changes: number[]) => void
}

/**
 * Pick an initial (x, y) for a newly-loaded draft that doesn't overlap
 * any existing painted region. Samples random positions up to `maxTries`;
 * if every sample overlaps (canvas is saturated), returns a random
 * position anyway so the user has something to drag. Returns canvas-
 * centre if there are no regions to dodge.
 *
 * When the user is zoomed in and only seeing a sub-rect of the canvas,
 * passing `viewport` constrains the candidate positions to land WITHIN
 * the visible area. Without this, a randomly-placed stamp could land
 * far outside what the user is looking at, requiring them to scroll
 * around to find their own draft. Operator preference 2026-05-25.
 */
function pickFreeSlot(
  w: number,
  h: number,
  canvasWidth: number,
  canvasHeight: number,
  regions: readonly PaintedRegion[] | undefined,
  viewport?: { x: number; y: number; w: number; h: number } | null,
): { x: number; y: number } {
  // Constrain the sampling box to the visible viewport (if any),
  // intersected with the canvas extents. The stamp's top-left corner
  // must land in [minX, maxX] × [minY, maxY] for the stamp to fit
  // entirely within the constraint box.
  const minX = viewport ? Math.max(0, Math.floor(viewport.x)) : 0
  const minY = viewport ? Math.max(0, Math.floor(viewport.y)) : 0
  const constraintMaxX = viewport
    ? Math.min(canvasWidth, Math.ceil(viewport.x + viewport.w)) - w
    : canvasWidth - w
  const constraintMaxY = viewport
    ? Math.min(canvasHeight, Math.ceil(viewport.y + viewport.h)) - h
    : canvasHeight - h
  const maxX = Math.max(minX, constraintMaxX)
  const maxY = Math.max(minY, constraintMaxY)

  if (!regions || regions.length === 0) {
    // No regions to dodge: pick the centre of the constraint box.
    return {
      x: minX + Math.floor((maxX - minX) / 2),
      y: minY + Math.floor((maxY - minY) / 2),
    }
  }

  function overlapsAny(px: number, py: number): boolean {
    for (const r of regions!) {
      if (px + w <= r.x) continue
      if (r.x + r.w <= px) continue
      if (py + h <= r.y) continue
      if (r.y + r.h <= py) continue
      return true
    }
    return false
  }

  // 50 tries is enough: at 60% canvas coverage the hit rate of a free
  // slot is ~40% per sample, so 50 tries yields < (0.6)^50 ≈ 8e-12
  // probability of failing the sampling — negligible. We still fall back
  // to a random position if we somehow miss, so the stamp always appears.
  for (let i = 0; i < 50; i++) {
    const x = minX + Math.floor(Math.random() * (maxX - minX + 1))
    const y = minY + Math.floor(Math.random() * (maxY - minY + 1))
    if (!overlapsAny(x, y)) return { x, y }
  }
  return {
    x: minX + Math.floor(Math.random() * (maxX - minX + 1)),
    y: minY + Math.floor(Math.random() * (maxY - minY + 1)),
  }
}

/**
 * Largest (w, h) that preserves the source aspect ratio and fits within
 * `maxSide` on each side. Independent of the per-tx pixel cap; a chunked
 * paint can cover up to maxSide × maxSide pixels total.
 */
function fitToSide(sourceW: number, sourceH: number, maxSide: number): { w: number; h: number } {
  let w = sourceW
  let h = sourceH
  if (w <= maxSide && h <= maxSide) return { w: Math.max(1, w), h: Math.max(1, h) }
  const s = Math.min(maxSide / sourceW, maxSide / sourceH)
  w = Math.max(1, Math.floor(sourceW * s))
  h = Math.max(1, Math.floor(sourceH * s))
  return { w, h }
}

/** Letterbox the source into a maxSide × maxSide frame. Returns the outer
 *  frame dims (always maxSide × maxSide) and the inner image dims within
 *  that frame (preserving aspect). Pixels outside the image are filled
 *  with the transparent sentinel, so they skip on-chain. */
function letterboxDims(sourceW: number, sourceH: number, maxSide: number) {
  const inner = fitToSide(sourceW, sourceH, maxSide)
  return {
    outerW: maxSide,
    outerH: maxSide,
    innerW: inner.w,
    innerH: inner.h,
    offsetX: Math.floor((maxSide - inner.w) / 2),
    offsetY: Math.floor((maxSide - inner.h) / 2),
  }
}

/**
 * Quantize a source bitmap into a (frameW, frameH) output. If
 * `letterbox` is provided, the bitmap is drawn at innerW × innerH centred
 * inside the frame, with the surrounding pixels transparent (skipped on
 * chain). Otherwise the bitmap fills the whole frame.
 */
function quantize(
  bitmap: ImageBitmap,
  frameW: number,
  frameH: number,
  letterbox?: { innerW: number; innerH: number; offsetX: number; offsetY: number },
): { colors: number[]; thumbUrl: string } | null {
  const off = document.createElement('canvas')
  off.width = frameW
  off.height = frameH
  const ctx = off.getContext('2d')
  if (!ctx) return null

  // Transparent background; drawImage overwrites only the inner rect.
  ctx.clearRect(0, 0, frameW, frameH)

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  if (letterbox) {
    ctx.drawImage(
      bitmap,
      letterbox.offsetX,
      letterbox.offsetY,
      letterbox.innerW,
      letterbox.innerH,
    )
  } else {
    ctx.drawImage(bitmap, 0, 0, frameW, frameH)
  }

  const pixelData = ctx.getImageData(0, 0, frameW, frameH).data
  const colors: number[] = new Array(frameW * frameH)
  for (let i = 0; i < frameW * frameH; i++) {
    const r = pixelData[i * 4 + 0]
    const g = pixelData[i * 4 + 1]
    const b = pixelData[i * 4 + 2]
    const a = pixelData[i * 4 + 3]
    // Alpha < 128 becomes transparent, matches Canvas.sol's 0xFFFFFFFF
    // sentinel (which skips the pixel and doesn't charge for it).
    colors[i] = a < 128 ? 0xffffffff : (r << 16) | (g << 8) | b
  }

  return { colors, thumbUrl: off.toDataURL('image/png') }
}

const EMPTY_PIXELS: ReadonlyMap<number, number> = new Map()
/** Brand lime, so a first pixel shows up on the dark wall. */
const DEFAULT_DRAW_COLOR = 0xa8ff2e
const MAX_UNDO = 100

function boundsOf(pixels: ReadonlyMap<number, number>, canvasWidth: number) {
  if (pixels.size === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -1
  let maxY = -1
  for (const idx of pixels.keys()) {
    const x = idx % canvasWidth
    const y = (idx - x) / canvasWidth
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  return { minX, minY, maxX, maxY }
}

/**
 * The hand-drawn pixels as a regular draft: their bounding box, with every
 * pixel not drawn set to the transparent sentinel (skipped and not charged
 * on chain).
 */
function buildDrawnDraft(pixels: ReadonlyMap<number, number>, canvasWidth: number): PaintDraft | null {
  const box = boundsOf(pixels, canvasWidth)
  if (!box) return null
  const w = box.maxX - box.minX + 1
  const h = box.maxY - box.minY + 1
  const colors: number[] = new Array(w * h).fill(0xffffffff)
  for (const [idx, color] of pixels) {
    const x = idx % canvasWidth
    const y = (idx - x) / canvasWidth
    colors[(y - box.minY) * w + (x - box.minX)] = color
  }
  return {
    kind: 'drawn',
    name: 'hand-drawn',
    sourceW: w,
    sourceH: h,
    w,
    h,
    x: box.minX,
    y: box.minY,
    colors,
    thumbUrl: colorsThumbnail(colors, w, h),
  }
}

export function colorsThumbnail(colors: readonly number[], w: number, h: number): string {
  if (typeof document === 'undefined') return ''
  const off = document.createElement('canvas')
  off.width = w
  off.height = h
  const ctx = off.getContext('2d')
  if (!ctx) return ''
  const img = ctx.createImageData(w, h)
  for (let i = 0; i < colors.length; i++) {
    const c = colors[i]
    if (c === 0xffffffff) continue
    img.data[i * 4] = (c >>> 16) & 0xff
    img.data[i * 4 + 1] = (c >>> 8) & 0xff
    img.data[i * 4 + 2] = c & 0xff
    img.data[i * 4 + 3] = 0xff
  }
  ctx.putImageData(img, 0, 0)
  return off.toDataURL('image/png')
}

/**
 * Loads an image file at its natural size (clamped to the per-tx pixel cap
 * if necessary, aspect ratio preserved). Exposes `resize` so the user can
 * shrink or enlarge the stamp while keeping the aspect ratio fixed to the
 * source image.
 */
export function usePaintDraft({
  canvasWidth,
  canvasHeight,
  maxStampSide,
  regions,
  getViewport,
  getPreferredSpot,
  onDrawChange,
}: PaintDraftParams) {
  const [draft, setDraft] = useState<PaintDraft | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Hold regions in a ref so load() callers pick up the latest list
  // without re-memoising the callback on every region change.
  const regionsRef = useRef<readonly PaintedRegion[] | undefined>(regions)
  regionsRef.current = regions
  // Same ref pattern for the viewport getter so load() can read the
  // current zoom-aware viewport without re-memoising the callback on
  // every scroll/zoom change.
  const getViewportRef = useRef(getViewport)
  getViewportRef.current = getViewport
  const getPreferredSpotRef = useRef(getPreferredSpot)
  getPreferredSpotRef.current = getPreferredSpot
  // When true, the stamp is laid out in a square frame with the image
  // centered inside and the rest transparent. Useful for extreme-aspect
  // uploads (panoramas, portrait photos) where the default scale leaves
  // the stamp an unusably thin strip. Transparent pixels are skipped on
  // chain (0xFFFFFFFF sentinel), so letterboxing doesn't cost extra.
  const [letterbox, setLetterboxState] = useState(false)

  // Hold the source bitmap so re-quantization on resize doesn't need the
  // original File again. Cleared on `clear()` and replaced on `load()`.
  const sourceBitmapRef = useRef<ImageBitmap | null>(null)

  const disposeSource = useCallback(() => {
    if (sourceBitmapRef.current) {
      sourceBitmapRef.current.close()
      sourceBitmapRef.current = null
    }
  }, [])

  // ---- Hand drawing (GitLab #4) -------------------------------------
  // Drawn pixels keyed by canvas index (y * canvasWidth + x) → 0xRRGGBB.
  // Mirrored in a ref so event handlers can validate a stroke against the
  // latest pixels without waiting for a render.
  const [drawing, setDrawing] = useState(false)
  const [drawnPixels, setDrawnPixels] = useState<ReadonlyMap<number, number>>(EMPTY_PIXELS)
  const drawnRef = useRef<ReadonlyMap<number, number>>(EMPTY_PIXELS)
  // Undo steps, newest last. Each holds what this visitor's click or stroke
  // replaced (undefined where there was no pixel), not a copy of the whole
  // drawing, so undoing on a shared drawing leaves everyone else's work be.
  const historyRef = useRef<Map<number, number | undefined>[]>([])
  const [undoSteps, setUndoSteps] = useState(0)
  const [drawColor, setDrawColor] = useState<number>(DEFAULT_DRAW_COLOR)
  const [drawTool, setDrawTool] = useState<'pencil' | 'eraser'>('pencil')
  const onDrawChangeRef = useRef(onDrawChange)
  useEffect(() => {
    onDrawChangeRef.current = onDrawChange
  })

  const setPixels = useCallback((next: ReadonlyMap<number, number>) => {
    drawnRef.current = next
    setDrawnPixels(next)
  }, [])

  const resetHistory = useCallback(() => {
    historyRef.current = []
    setUndoSteps(0)
  }, [])

  /** Tell onDrawChange about pixels whose value changed. */
  const report = useCallback(
    (indices: Iterable<number>, now: ReadonlyMap<number, number>) => {
      const out: number[] = []
      for (const idx of indices) {
        const x = idx % canvasWidth
        out.push(x, (idx - x) / canvasWidth, now.get(idx) ?? -1)
      }
      if (out.length) onDrawChangeRef.current?.(out)
    },
    [canvasWidth],
  )

  const exitDrawing = useCallback(() => {
    setDrawing(false)
    setPixels(EMPTY_PIXELS)
    resetHistory()
  }, [setPixels, resetHistory])

  /** Switch the panel to drawing, optionally starting from `initial`
   *  (canvas index → colour). Drops any uploaded image. */
  const startDrawing = useCallback(
    (initial?: ReadonlyMap<number, number>) => {
      setDraft(null)
      disposeSource()
      setError(null)
      setPixels(initial ?? EMPTY_PIXELS)
      resetHistory()
      setDrawTool('pencil')
      setDrawing(true)
    },
    [disposeSource, setPixels, resetHistory],
  )

  /** Start an undo step; call once at the start of each click or stroke. */
  const beginStroke = useCallback(() => {
    const h = historyRef.current
    if (h.length && h[h.length - 1].size === 0) return
    h.push(new Map())
    if (h.length > MAX_UNDO) h.shift()
    setUndoSteps(h.length)
  }, [])

  /** Note what `idx` held before this step changed it. */
  const remember = (idx: number, before: number | undefined) => {
    const h = historyRef.current
    if (!h.length) h.push(new Map())
    const step = h[h.length - 1]
    if (!step.has(idx)) step.set(idx, before)
  }

  /**
   * Apply the current tool to canvas pixels. A pencil pixel that would
   * stretch the drawing past `maxStampSide` on either side is refused, with
   * a note, so the tag always fits the same size limit as an image.
   */
  const drawAt = useCallback(
    (points: ReadonlyArray<{ x: number; y: number }>) => {
      const prev = drawnRef.current
      let next: Map<number, number> | null = null
      let refused = false
      const changed: number[] = []
      let box = boundsOf(prev, canvasWidth)
      for (const { x, y } of points) {
        if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) continue
        const idx = y * canvasWidth + x
        const cur = (next ?? prev).get(idx)
        if (drawTool === 'eraser') {
          if (cur === undefined) continue
          next ??= new Map(prev)
          remember(idx, cur)
          next.delete(idx)
          changed.push(idx)
          box = null // recomputed below if needed
          continue
        }
        if (cur === drawColor) continue
        if (cur === undefined) {
          box ??= boundsOf(next ?? prev, canvasWidth)
          const grown = box
            ? {
                minX: Math.min(box.minX, x),
                maxX: Math.max(box.maxX, x),
                minY: Math.min(box.minY, y),
                maxY: Math.max(box.maxY, y),
              }
            : { minX: x, maxX: x, minY: y, maxY: y }
          if (grown.maxX - grown.minX + 1 > maxStampSide || grown.maxY - grown.minY + 1 > maxStampSide) {
            refused = true
            continue
          }
          box = grown
        }
        next ??= new Map(prev)
        remember(idx, cur)
        next.set(idx, drawColor)
        changed.push(idx)
      }
      if (refused) setError(`A hand-drawn tag fits inside ${maxStampSide} × ${maxStampSide} pixels.`)
      else if (next) setError(null)
      if (next) {
        setPixels(next)
        setUndoSteps(historyRef.current.length)
        report(changed, next)
      }
    },
    [canvasWidth, canvasHeight, maxStampSide, drawTool, drawColor, setPixels, report],
  )

  /** Empty the drawing but keep drawing; undo brings it back. */
  const clearDrawing = useCallback(() => {
    const prev = drawnRef.current
    if (prev.size === 0) return
    beginStroke()
    for (const [idx, c] of prev) remember(idx, c)
    setPixels(EMPTY_PIXELS)
    setUndoSteps(historyRef.current.length)
    setError(null)
    report(prev.keys(), EMPTY_PIXELS)
  }, [beginStroke, setPixels, report])

  const undo = useCallback(() => {
    const h = historyRef.current
    while (h.length && h[h.length - 1].size === 0) h.pop()
    const step = h.pop()
    setUndoSteps(h.length)
    if (!step) return
    const next = new Map(drawnRef.current)
    for (const [idx, before] of step) {
      if (before === undefined) next.delete(idx)
      else next.set(idx, before)
    }
    setPixels(next)
    setError(null)
    report(step.keys(), next)
  }, [setPixels, report])

  /** Swap in a whole new copy of the drawing (a shared drawing coming back
   *  after a dropped connection). Undo steps and tools stay as they are. */
  const replaceDrawing = useCallback((next: ReadonlyMap<number, number>) => setPixels(next), [setPixels])

  /** Changes somebody else made, as flat [x, y, colour, ...] (-1 erases).
   *  Not undoable here, and not reported back. */
  const applyRemote = useCallback(
    (changes: readonly number[]) => {
      const next = new Map(drawnRef.current)
      for (let k = 0; k + 2 < changes.length; k += 3) {
        const idx = changes[k + 1] * canvasWidth + changes[k]
        if (changes[k + 2] < 0) next.delete(idx)
        else next.set(idx, changes[k + 2])
      }
      setPixels(next)
    },
    [canvasWidth, setPixels],
  )

  const drawnDraft = useMemo(
    () => (drawing ? buildDrawnDraft(drawnPixels, canvasWidth) : null),
    [drawing, drawnPixels, canvasWidth],
  )

  const load = useCallback(
    async (file: File) => {
      setError(null)
      if (!file.type.startsWith('image/')) {
        setError(`File is ${file.type || 'unknown type'}; please choose an image.`)
        return
      }

      let bitmap: ImageBitmap
      try {
        bitmap = await createImageBitmap(file)
      } catch (e) {
        setError(`Could not decode image: ${(e as Error).message}`)
        return
      }

      const sourceW = bitmap.width
      const sourceH = bitmap.height

      let w: number
      let h: number
      let q: { colors: number[]; thumbUrl: string } | null
      if (letterbox) {
        const lb = letterboxDims(sourceW, sourceH, maxStampSide)
        w = lb.outerW
        h = lb.outerH
        q = quantize(bitmap, lb.outerW, lb.outerH, {
          innerW: lb.innerW,
          innerH: lb.innerH,
          offsetX: lb.offsetX,
          offsetY: lb.offsetY,
        })
      } else {
        const fit = fitToSide(sourceW, sourceH, maxStampSide)
        w = fit.w
        h = fit.h
        q = quantize(bitmap, fit.w, fit.h)
      }

      if (!q) {
        setError('2D canvas context unavailable')
        bitmap.close()
        return
      }

      // Swap in the new source bitmap, disposing the previous one.
      disposeSource()
      sourceBitmapRef.current = bitmap

      const spot = getPreferredSpotRef.current?.() ?? null
      const viewport = getViewportRef.current?.() ?? null
      const { x, y } = spot
        ? {
            x: Math.min(Math.max(spot.x - Math.floor(w / 2), 0), canvasWidth - w),
            y: Math.min(Math.max(spot.y - Math.floor(h / 2), 0), canvasHeight - h),
          }
        : pickFreeSlot(w, h, canvasWidth, canvasHeight, regionsRef.current, viewport)

      exitDrawing()
      setDraft({
        kind: 'image',
        name: file.name,
        sourceW,
        sourceH,
        w,
        h,
        x,
        y,
        colors: q.colors,
        thumbUrl: q.thumbUrl,
      })
    },
    [canvasWidth, canvasHeight, maxStampSide, disposeSource, letterbox, exitDrawing],
  )

  /**
   * Resize the stamp, preserving the source aspect ratio.
   *
   * `targetW` is the desired stamp width; height is derived from the source
   * aspect ratio. Both dimensions clamp to >= 1 and to `maxStampSide` on
   * each side. If `targetW` is too small the shorter dimension would round
   * to zero, we ratchet up until both are >= 1.
   */
  const resize = useCallback(
    (targetW: number) => {
      setDraft((d) => {
        if (!d) return d
        const bitmap = sourceBitmapRef.current
        if (!bitmap) return d

        let w: number
        let h: number
        let q: { colors: number[]; thumbUrl: string } | null
        if (letterbox) {
          // In letterbox mode, the stamp is always a square frame; `targetW`
          // is the side. Inner image scales proportionally to fit.
          const side = Math.max(1, Math.min(maxStampSide, Math.round(targetW)))
          const inner = fitToSide(d.sourceW, d.sourceH, side)
          const offsetX = Math.floor((side - inner.w) / 2)
          const offsetY = Math.floor((side - inner.h) / 2)
          w = side
          h = side
          q = quantize(bitmap, side, side, {
            innerW: inner.w,
            innerH: inner.h,
            offsetX,
            offsetY,
          })
        } else {
          // Find a (w, h) that preserves the source ratio and fits the UI cap.
          let tw = Math.max(1, Math.round(targetW))
          let th = Math.max(1, Math.round(tw * (d.sourceH / d.sourceW)))
          if (th < 1) th = 1
          const fitted = fitToSide(tw, th, maxStampSide)
          w = fitted.w
          h = fitted.h
          q = quantize(bitmap, w, h)
        }

        if (w === d.w && h === d.h) return d
        if (!q) return d

        // Keep the stamp's top-left in place, but clamp if the new size
        // would push it off-canvas.
        const x = Math.min(Math.max(0, d.x), canvasWidth - w)
        const y = Math.min(Math.max(0, d.y), canvasHeight - h)

        return { ...d, w, h, x, y, colors: q.colors, thumbUrl: q.thumbUrl }
      })
    },
    [canvasWidth, canvasHeight, maxStampSide, letterbox],
  )

  /**
   * Resize the stamp, preserving aspect ratio, while holding an anchor point
   * fixed. `anchor` is expressed as fractional coordinates within the stamp
   * (0,0 = top-left, 1,1 = bottom-right). Used by the corner-handle drag:
   *   - drag top-left handle  → anchor = (1, 1)  (bottom-right stays put)
   *   - drag top-right handle → anchor = (0, 1)  (bottom-left stays put)
   *   - drag bot-left handle  → anchor = (1, 0)  (top-right stays put)
   *   - drag bot-right handle → anchor = (0, 0)  (top-left stays put)
   */
  const resizeAt = useCallback(
    (targetW: number, anchor: { fx: number; fy: number }) => {
      setDraft((d) => {
        if (!d) return d
        const bitmap = sourceBitmapRef.current
        if (!bitmap) return d

        let w: number
        let h: number
        let q: { colors: number[]; thumbUrl: string } | null
        if (letterbox) {
          const side = Math.max(1, Math.min(maxStampSide, Math.round(targetW)))
          const inner = fitToSide(d.sourceW, d.sourceH, side)
          const offsetX = Math.floor((side - inner.w) / 2)
          const offsetY = Math.floor((side - inner.h) / 2)
          w = side
          h = side
          q = quantize(bitmap, side, side, {
            innerW: inner.w,
            innerH: inner.h,
            offsetX,
            offsetY,
          })
        } else {
          let tw = Math.max(1, Math.round(targetW))
          let th = Math.max(1, Math.round(tw * (d.sourceH / d.sourceW)))
          const fitted = fitToSide(tw, th, maxStampSide)
          w = fitted.w
          h = fitted.h
          q = quantize(bitmap, w, h)
        }
        if (w === d.w && h === d.h) return d
        if (!q) return d

        // Anchor position in absolute canvas coords (unchanged by resize).
        const anchorX = d.x + d.w * anchor.fx
        const anchorY = d.y + d.h * anchor.fy
        const newX = Math.max(0, Math.min(canvasWidth - w, Math.round(anchorX - w * anchor.fx)))
        const newY = Math.max(0, Math.min(canvasHeight - h, Math.round(anchorY - h * anchor.fy)))

        return { ...d, w, h, x: newX, y: newY, colors: q.colors, thumbUrl: q.thumbUrl }
      })
    },
    [canvasWidth, canvasHeight, maxStampSide, letterbox],
  )

  /** Shift the draft to `(x, y)`. Clamped so the stamp stays on-canvas. */
  const moveTo = useCallback(
    (x: number, y: number) => {
      setDraft((d) => {
        if (!d) return d
        const clampedX = Math.max(0, Math.min(canvasWidth - d.w, Math.round(x)))
        const clampedY = Math.max(0, Math.min(canvasHeight - d.h, Math.round(y)))
        if (clampedX === d.x && clampedY === d.y) return d
        return { ...d, x: clampedX, y: clampedY }
      })
    },
    [canvasWidth, canvasHeight],
  )

  const clear = useCallback(() => {
    setDraft(null)
    setError(null)
    disposeSource()
    exitDrawing()
  }, [disposeSource, exitDrawing])

  /**
   * Toggle the letterbox layout. Re-quantises the current draft so the
   * stamp flips between natural-aspect and centered-in-square without
   * needing a re-upload. On turn-on for an already-loaded draft, the
   * outer frame becomes maxStampSide × maxStampSide; on turn-off, the
   * outer frame drops back to the aspect-preserving fit.
   */
  const setLetterbox = useCallback((value: boolean) => {
    setLetterboxState(value)
    setDraft((d) => {
      if (!d) return d
      const bitmap = sourceBitmapRef.current
      if (!bitmap) return d
      let w: number
      let h: number
      let q: { colors: number[]; thumbUrl: string } | null
      if (value) {
        const lb = letterboxDims(d.sourceW, d.sourceH, maxStampSide)
        w = lb.outerW
        h = lb.outerH
        q = quantize(bitmap, lb.outerW, lb.outerH, {
          innerW: lb.innerW,
          innerH: lb.innerH,
          offsetX: lb.offsetX,
          offsetY: lb.offsetY,
        })
      } else {
        const fit = fitToSide(d.sourceW, d.sourceH, maxStampSide)
        w = fit.w
        h = fit.h
        q = quantize(bitmap, fit.w, fit.h)
      }
      if (!q) return d
      // Keep centered on current position, clamped to canvas bounds.
      const x = Math.min(Math.max(0, d.x), canvasWidth - w)
      const y = Math.min(Math.max(0, d.y), canvasHeight - h)
      return { ...d, w, h, x, y, colors: q.colors, thumbUrl: q.thumbUrl }
    })
  }, [canvasWidth, canvasHeight, maxStampSide])

  // While drawing, the drawn tag is the draft (null until the first pixel).
  const current = drawing ? drawnDraft : draft
  const pixelCount = current ? current.w * current.h : 0

  /**
   * Max width such that the stamp still fits under the UI side cap.
   * Useful for the resize slider's upper bound.
   *
   * In letterbox mode: the frame is square, so the max side is simply
   * `maxStampSide` regardless of source aspect.
   *
   * In default (aspect-preserving) mode: w * (sourceH/sourceW) must stay
   * within maxStampSide; solve for w.
   */
  const maxWidth = useMemo(() => {
    if (!draft || draft.kind === 'drawn') return 1
    if (letterbox) return maxStampSide
    const r = draft.sourceW / draft.sourceH
    if (r >= 1) {
      // Wider than tall (or square). Width is the binding side.
      return Math.max(1, maxStampSide)
    } else {
      // Taller than wide. Height is the binding side: h = w / r <= maxStampSide
      // → w <= maxStampSide * r.
      return Math.max(1, Math.floor(maxStampSide * r))
    }
  }, [draft, maxStampSide, letterbox])

  return {
    draft: current,
    error,
    pixelCount,
    drawing,
    drawnCount: drawnPixels.size,
    drawColor,
    drawTool,
    canUndo: undoSteps > 0,
    setDrawColor,
    setDrawTool,
    startDrawing,
    beginStroke,
    drawAt,
    clearDrawing,
    undo,
    applyRemote,
    replaceDrawing,
    maxWidth,
    letterbox,
    load,
    moveTo,
    resize,
    resizeAt,
    setLetterbox,
    clear,
  }
}
