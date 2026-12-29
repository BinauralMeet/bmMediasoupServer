import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {Client, until} from './harness'
import {audioExchange, pair, registered, turn} from './pair'

describe('media', () => {
  let p: Awaited<ReturnType<typeof pair>>
  beforeAll(async () => { p = await pair(); await registered(p) })
  afterAll(() => p.stop())

  it('goes from one participant to another in the same room', async () => {
    const {a, b, send} = await audioExchange(p.port)
    expect(send.iceServers).toEqual([
      {urls: 'turn:turn.example', ...turn}, {urls: 'turns:turn.example:443', ...turn}])
    expect((await a.c.request({type: 'restartIce', peer: a.peer, transport: send.transport})).iceParameters).toBeTruthy()
    a.c.close()
    await b.c.next('remoteLeft', m => m.type === 'remoteLeft' && m.remotes[0] === a.peer)
    b.c.close()
  })

  it('stays within the room', async () => {
    const {a, b, produced, caps} = await audioExchange(p.port, 'inside')
    const o = await Client.enter(p.port, 'outside', 'o')
    const recv = await o.c.request({type: 'createTransport', peer: o.peer, remote: a.peer, dir: 'receive'})
    const consume = {type: 'consumeTransport', remote: a.peer, transport: recv.transport,
      producer: produced.producer, rtpCapabilities: caps}
    expect((await o.c.request({...consume, peer: o.peer})).error).toBeTruthy()
    expect((await o.c.request({...consume, peer: b.peer})).error).toBeTruthy()
    o.c.send({type: 'streamingStart', peer: o.peer, id: 'x', producers: [produced.producer]})
    await until('refusal', () => p.main.output.includes('streamingStart from'))
    expect(p.media.output).not.toContain('createProcess')
    for (const x of [a, b, o]){ x.c.close() }
  })

  it('keeps running through requests that make no sense', async () => {
    const o = await Client.enter(p.port, 'odd', 'o')
    const t = await o.c.request({type: 'createTransport', peer: o.peer, dir: 'send'})
    const ask = (m: object) => o.c.request({peer: o.peer, transport: t.transport, ...m})
    expect((await ask({type: 'connectTransport'})).error).toBeTruthy()
    expect((await ask({type: 'connectTransport', dtlsParameters: 7})).error).toBeTruthy()
    expect((await ask({type: 'produceTransport', kind: 'audio'})).error).toBeTruthy()
    expect((await ask({type: 'consumeTransport', producer: 'none'})).error).toBeTruthy()
    for (const m of [{type: 'streamingStart', id: 's'}, {type: 'streamingStart', id: 's', producers: ['none']},
      {type: 'streamingStart', producers: [null]}, {type: 'sttStart'}, {type: 'sttStart', producers: 5},
      {type: 'closeProducer'}, {type: 'closeConsumer'}, {type: 'resumeConsumer'}, {type: 'restartIce'}]){
      o.c.send({peer: o.peer, ...m})
    }
    await new Promise(r => setTimeout(r, 300))
    expect(p.main.running && p.media.running).toBe(true)
    o.c.close()
    const {a, b} = await audioExchange(p.port, 'after')
    a.c.close(); b.c.close()
  })
})
