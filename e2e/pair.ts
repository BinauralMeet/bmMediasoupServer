import {expect} from 'vitest'
import {Client, Server, freePort, until} from './harness'
import {dtls, opusProducer} from './rtp'

export const workerToken = 'e2e-token'
export const turn = {username: 'e2e-user', credential: 'e2e-credential'}

export async function pair(over: {main?: object, media?: object} = {}, from: {main?: string, media?: string} = {}){
  const port = await freePort()
  const main = await Server.start('main', {httpPort: port, workerToken, ...over.main}, {}, from.main)
  await until('main', () => main.output.includes('listening on'))
  const media = await Server.start('media', {mainServer: `ws://127.0.0.1:${port}`, workerToken, turn,
    turnHost: 'turn.example', ...over.media}, {}, from.media)

  return {port, main, media, stop: () => Promise.all([main.stop(), media.stop()])}
}
export const registered = (p: {main: Server}) => until('workerAdd', () => p.main.output.includes('addWorker '))

//  What entering a room does up to receiving another participant's audio.
export async function audioExchange(port: number, room = 'talk'){
  const a = await Client.enter(port, room, 'a')
  const b = await Client.enter(port, room, 'b')
  const caps = (await b.c.request({type: 'rtpCapabilities', peer: b.peer})).rtpCapabilities
  const send = await a.c.request({type: 'createTransport', peer: a.peer, dir: 'send'})
  expect(send.error).toBeUndefined()
  expect(send.iceCandidates.map((c: any) => c.protocol).sort()).toEqual(['tcp', 'udp'])
  expect((await a.c.request({type: 'connectTransport', peer: a.peer, transport: send.transport,
    dtlsParameters: dtls})).error).toBeFalsy()
  const produced = await a.c.request({type: 'produceTransport', peer: a.peer, transport: send.transport,
    ...opusProducer(1000 + Math.floor(Math.random() * 1e6))})
  expect(produced.error).toBeUndefined()
  const update = await b.c.next('producer of a', m => m.type === 'remoteUpdate'
    && m.remotes.some((r: any) => r.peer === a.peer && r.producers.length))
  expect(update.remotes[0].producers[0].id).toBe(produced.producer)
  const recv = await b.c.request({type: 'createTransport', peer: b.peer, remote: a.peer, dir: 'receive'})
  const consumed = await b.c.request({type: 'consumeTransport', peer: b.peer, remote: a.peer,
    transport: recv.transport, producer: produced.producer, rtpCapabilities: caps})
  expect(consumed.error).toBeUndefined()
  expect(consumed.kind).toBe('audio')
  expect((await b.c.request({type: 'resumeConsumer', peer: b.peer, remote: a.peer,
    consumer: consumed.consumer})).error).toBeUndefined()

  return {a, b, send, recv, produced, caps}
}
