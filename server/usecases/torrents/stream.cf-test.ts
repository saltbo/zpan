import { describe, expect, it } from 'vitest'
import { type StreamSegment, segmentsBody } from './stream'

const segment = (length: number, value: number): StreamSegment => ({
  body: new Response(new Uint8Array(length).fill(value)).body as ReadableStream<Uint8Array>,
  length,
})

// The Workers runtime pipes the segments natively (IdentityTransformStream).
describe('[CF] segmentsBody', () => {
  it('runs on the native identity stream and pipes every segment into one body', async () => {
    expect(typeof (globalThis as { IdentityTransformStream?: unknown }).IdentityTransformStream).toBe('function')
    async function* segments(): AsyncGenerator<StreamSegment> {
      for (let i = 0; i < 8; i++) yield segment(1 << 20, i)
    }
    const { body, done } = segmentsBody(segments())
    const bytes = new Uint8Array(await new Response(body).arrayBuffer())
    await done
    expect(bytes.length).toBe(8 << 20)
    expect([bytes[0], bytes[(3 << 20) + 5], bytes[(8 << 20) - 1]]).toEqual([0, 3, 7])
  })

  it('ends the segments when the player goes away', async () => {
    let finished = false
    async function* endless(): AsyncGenerator<StreamSegment> {
      try {
        for (let i = 0; ; i++) yield segment(64 << 10, i % 256)
      } finally {
        finished = true
      }
    }
    const { body, done } = segmentsBody(endless())
    const reader = body.getReader()
    await reader.read()
    await reader.cancel()
    await done
    expect(finished).toBe(true)
  })
})
