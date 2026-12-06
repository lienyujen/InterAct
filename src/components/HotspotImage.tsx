import { useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import type { HotspotArea, HotspotPoint } from '../lib/hotspot'

export type Pin = { x: number; y: number; label: string; own?: boolean; color?: string }

type Props = {
  imageUrl: string
  alt: string
  pins: Pin[]
  // Omitted on the presenter's copy, which is a picture of what the class did
  // rather than somewhere to answer.
  onPlace?: (point: HotspotPoint) => void
  onRemove?: (index: number) => void
  onMove?: (index: number, point: HotspotPoint) => void
  areas?: HotspotArea[]
  onDrawArea?: (area: HotspotArea) => void
}

// Positions are stored as fractions of the image, never as pixels: the class
// answers on phones and the presenter reads it on a projector, and a pixel
// recorded on one is meaningless on the other.
export function HotspotImage({ imageUrl, alt, pins, onPlace, onRemove, onMove, areas, onDrawArea }: Props) {
  const frameRef = useRef<HTMLImageElement>(null)
  const pinStart = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const draggedPin = useRef(false)
  const areaStart = useRef<{ point: HotspotPoint; pointerId: number } | null>(null)
  const [drawn, setDrawn] = useState<HotspotArea | null>(null)

  function position(event: { clientX: number; clientY: number }) {
    const box = frameRef.current?.getBoundingClientRect()
    if (!box?.width || !box.height) return null
    return {
      x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
    }
  }

  function sizeArea(event: PointerEvent<SVGSVGElement>) {
    const start = areaStart.current
    const end = position(event)
    if (!start || start.pointerId !== event.pointerId || !end) return null
    return {
      left: Math.min(start.point.x, end.x), top: Math.min(start.point.y, end.y),
      right: Math.max(start.point.x, end.x), bottom: Math.max(start.point.y, end.y),
    }
  }

  return (
    <div
      className={`hotspot-frame${onPlace ? ' is-answerable' : ''}`}
      onClick={onPlace ? event => {
        const point = position(event)
        if (point) onPlace(point)
      } : undefined}
    >
      <img alt={alt} className="hotspot-image" draggable={false} ref={frameRef} src={imageUrl} />
      {(areas || onDrawArea) && (
        <svg
          aria-hidden="true"
          className={`hotspot-areas${onDrawArea ? ' is-drawing' : ''}`}
          preserveAspectRatio="none"
          viewBox="0 0 100 100"
          onPointerDown={onDrawArea ? event => {
            const point = position(event)
            if (!event.isPrimary || event.button !== 0 || !point) return
            areaStart.current = { point, pointerId: event.pointerId }
            event.currentTarget.setPointerCapture(event.pointerId)
            setDrawn(null)
          } : undefined}
          onPointerMove={onDrawArea ? event => {
            if (areaStart.current?.pointerId === event.pointerId) setDrawn(sizeArea(event))
          } : undefined}
          onPointerUp={onDrawArea ? event => {
            const area = sizeArea(event)
            areaStart.current = null
            setDrawn(null)
            if (area && area.right - area.left >= 0.005 && area.bottom - area.top >= 0.005) onDrawArea(area)
          } : undefined}
          onLostPointerCapture={() => { areaStart.current = null; setDrawn(null) }}
        >
          {[...(areas || []), ...(drawn && onDrawArea ? [drawn] : [])].map((area, index) => (
            <rect
              key={index}
              x={area.left * 100} y={area.top * 100}
              width={(area.right - area.left) * 100} height={(area.bottom - area.top) * 100}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      )}
      {areas?.map((area, index) => (
        <span aria-hidden="true" className="hotspot-area-number" key={index} style={{
          left: `${area.left * 100}%`, top: `${area.top * 100}%`,
        }}>{index + 1}</span>
      ))}
      {pins.map((pin, index) => {
        const className = `hotspot-pin${pin.own ? ' is-own' : ''}${onMove ? ' is-movable' : ''}`
        const style = {
          left: `${pin.x * 100}%`,
          top: `${pin.y * 100}%`,
          ...(pin.color ? { '--pin-color': pin.color } as React.CSSProperties : {}),
        }
        if (!onRemove) return (
          <span className={className} key={index} style={style} title={pin.label}>
            <span>{pin.label}</span>
          </span>
        )
        return (
          <button
            className={className}
            key={index}
            style={style}
            title={pin.label}
            type="button"
            onPointerDown={onMove ? event => {
              if (!event.isPrimary || event.button !== 0) return
              draggedPin.current = false
              pinStart.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
              event.currentTarget.setPointerCapture(event.pointerId)
            } : undefined}
            onPointerUp={onMove ? event => {
              const start = pinStart.current
              if (!start || event.pointerId !== start.pointerId) return
              pinStart.current = null
              if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return
              const point = position(event)
              if (!point) return
              draggedPin.current = true
              onMove(index, point)
            } : undefined}
            onLostPointerCapture={() => { pinStart.current = null }}
            onClick={(event) => {
              // Otherwise removing a pin would drop a new one underneath it.
              event.stopPropagation()
              if (!draggedPin.current || !event.detail) onRemove?.(index)
              draggedPin.current = false
            }}
          >
            <span>{pin.label}</span>
          </button>
        )
      })}
    </div>
  )
}
