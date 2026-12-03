import { colorToHex } from '../lib/format'

/**
 * Palette and tools for drawing pixels by hand (GitLab #4). Shown in the
 * paint panel while drawing; the wall itself takes the clicks and taps.
 */

// Two rows of eight: neutrals, warm, brand lime, greens, blues, purples,
// pink and brown. The custom picker covers everything else.
const PALETTE = [
  0xffffff, 0xb4b4bc, 0x5c5c66, 0x000000, 0xff3b30, 0xff9500, 0xffd60a, 0xa8ff2e,
  0x30d158, 0x00a86b, 0x40c8e0, 0x0a84ff, 0x3a3aff, 0xbf5af2, 0xff2d92, 0x8b5a2b,
]

interface Props {
  color: number
  tool: 'pencil' | 'eraser'
  canUndo: boolean
  onColor: (color: number) => void
  onTool: (tool: 'pencil' | 'eraser') => void
  onUndo: () => void
}

export function DrawTools({ color, tool, canUndo, onColor, onTool, onUndo }: Props) {
  const custom = !PALETTE.includes(color)
  return (
    <div className="draw-tools">
      <div className="draw-palette" role="radiogroup" aria-label="Colour">
        {PALETTE.map((c) => {
          const hex = colorToHex(c)
          const selected = c === color && tool === 'pencil'
          return (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={hex}
              title={hex}
              className={`draw-swatch${selected ? ' is-selected' : ''}`}
              style={{ background: hex }}
              onClick={() => {
                onColor(c)
                onTool('pencil')
              }}
            />
          )
        })}
        <label
          className={`draw-swatch draw-swatch-custom${custom && tool === 'pencil' ? ' is-selected' : ''}`}
          title="Any colour"
          style={custom ? { background: colorToHex(color) } : undefined}
        >
          {!custom && <span aria-hidden>+</span>}
          <input
            type="color"
            aria-label="Pick any colour"
            value={colorToHex(color).toLowerCase()}
            onChange={(e) => {
              onColor(parseInt(e.target.value.slice(1), 16))
              onTool('pencil')
            }}
          />
        </label>
      </div>
      <div className="draw-actions">
        <button
          type="button"
          className={`draw-tool${tool === 'pencil' ? ' is-active' : ''}`}
          aria-pressed={tool === 'pencil'}
          onClick={() => onTool('pencil')}
        >
          <span className="draw-tool-chip" style={{ background: colorToHex(color) }} aria-hidden />
          pencil
        </button>
        <button
          type="button"
          className={`draw-tool${tool === 'eraser' ? ' is-active' : ''}`}
          aria-pressed={tool === 'eraser'}
          onClick={() => onTool('eraser')}
        >
          eraser
        </button>
        <button type="button" className="draw-tool" onClick={onUndo} disabled={!canUndo}>
          undo
        </button>
      </div>
    </div>
  )
}
