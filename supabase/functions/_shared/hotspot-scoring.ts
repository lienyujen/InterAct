export type HotspotArea = { left: number; top: number; right: number; bottom: number }

export function hotspotAreas(value: unknown, limit: number): HotspotArea[] | null {
  if (!Array.isArray(value) || !value.length || value.length > limit) return null
  const areas: HotspotArea[] = []
  for (const area of value) {
    if (!area || typeof area !== 'object') return null
    const { left, top, right, bottom } = area
    if (![left, top, right, bottom].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)
      || left >= right || top >= bottom) return null
    areas.push({ left, top, right, bottom })
  }
  return areas
}

export function hotspotHits(pins: string[], areas: HotspotArea[]) {
  const candidates = [...new Set(pins)].map(pin => {
    const [x, y] = pin.split(',').map(Number)
    return areas.flatMap((area, index) =>
      x >= area.left && x <= area.right && y >= area.top && y <= area.bottom ? [index] : [])
  })
  const matched = new Map<number, number>()
  // Reassign a pin that could hit either box if it frees the only box another
  // pin can hit. The score is independent of the order in which boxes were drawn.
  function match(pin: number, visited: Set<number>): boolean {
    for (const area of candidates[pin]) {
      if (visited.has(area)) continue
      visited.add(area)
      const current = matched.get(area)
      if (current !== undefined && !match(current, visited)) continue
      matched.set(area, pin)
      return true
    }
    return false
  }
  candidates.forEach((_, pin) => match(pin, new Set()))
  return matched.size
}
