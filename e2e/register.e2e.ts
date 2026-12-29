import {describe, expect, it} from 'vitest'
import {until} from './harness'
import {pair, registered, workerToken} from './pair'

describe('registering a media server', () => {
  it('is accepted with the token, which is passed on to nobody', async () => {
    const p = await pair()
    await registered(p)
    await until('workerId', () => /workerId: \S+_\d+/.test(p.media.output))
    expect(p.main.output + p.media.output).not.toContain(workerToken)
    await p.stop()
  })
  it('is refused with another token, without one, and when main has none', async () => {
    const ps = await Promise.all([pair({media: {workerToken: 'e2e-tokeN'}}), pair({media: {workerToken: undefined}}),
      pair({main: {workerToken: undefined}, media: {workerToken: undefined}}), pair({main: {workerToken: ''}, media: {workerToken: ''}})])
    await Promise.all(ps.map(p => until('refusal', () => p.main.output.includes('refused'))))
    for (const p of ps){
      expect(p.main.output).not.toContain('addWorker ')
      expect(p.main.running && p.media.running).toBe(true)
    }
    await Promise.all(ps.map(p => p.stop()))
  }, 30000)
})
