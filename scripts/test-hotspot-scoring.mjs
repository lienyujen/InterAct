import assert from 'node:assert/strict'
import test from 'node:test'
import { hotspotAreas, hotspotHits } from '../supabase/functions/_shared/hotspot-scoring.ts'

const left = { left: 0.1, top: 0.1, right: 0.6, bottom: 0.6 }
const right = { left: 0.4, top: 0.1, right: 0.8, bottom: 0.6 }

test('each box and pin can contribute only once, including on an overlapping edge', () => {
  assert.equal(hotspotHits(['0.4000,0.2000'], [left, right]), 1)
  assert.equal(hotspotHits(['0.4000,0.2000', '0.4000,0.2000'], [left, right]), 1)
  assert.equal(hotspotHits(['0.2000,0.3000', '0.3000,0.4000'], [left, right]), 1)
  assert.equal(hotspotHits(['0.9000,0.9000'], [left, right]), 0)
})

test('pin and box order cannot change the number of matches', () => {
  const pins = ['0.5000,0.2000', '0.2000,0.2000']
  assert.equal(hotspotHits(pins, [left, right]), 2)
  assert.equal(hotspotHits([...pins].reverse(), [right, left]), 2)
})

test('the number of valid boxes is capped by the dispatched pin limit', () => {
  assert.deepEqual(hotspotAreas([left, right], 2), [left, right])
  assert.equal(hotspotAreas([left, right], 1), null)
  assert.equal(hotspotAreas([{ ...left, top: left.bottom }], 1), null)
  assert.equal(hotspotAreas([{ ...left, right: Infinity }], 1), null)
  assert.equal(hotspotAreas([{ ...left, left: -0.1 }], 1), null)
})
