import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {request} from 'http'
import {gzipSync} from 'zlib'
import {Client, Server, freePort, until} from './harness'

const loginInfo = {rooms: [
  {roomName: 'members', emailSuffixes: ['@example.org'], admins: ['boss@example.org']},
  {roomName: 'team*', emailSuffixes: ['@example.org'], admins: []},
  {roomName: 'hosted', emailSuffixes: [], admins: ['boss@example.org']},
]}
const ME = 'me@example.org'
let port = 0
let main: Server
const open: Client[] = []
const keep = <T extends {c: Client}>(r: T) => { open.push(r.c); return r }

beforeAll(async () => {
  port = await freePort()
  main = await Server.start('main', {httpPort: port, workerToken: 'x'}, {E2E_LOGIN_INFO: JSON.stringify(loginInfo)})
  await until('login info', async () => {
    const {c, login} = await Client.connect(port, 'members', 'probe').catch(() => ({c: undefined, login: false}))
    c?.close()
    return login
  })
})
afterAll(() => main.stop())
beforeEach(() => { open.splice(0).forEach(c => c.close()) })

const data = async (connectRoom: string, room: string, email?: string) => {
  const c = await Client.data(port, connectRoom, room, 'd1', email)
  open.push(c)
  return c
}
const answered = (c: Client) => c.next('req_all', m => Array.isArray(m) && m.some(x => x.t === 'req_all'))

describe('entering a room', () => {
  it('works for a room without login, and participants see each other', async () => {
    const a = keep(await Client.enter(port, 'lobby', 'a'))
    const b = keep(await Client.enter(port, 'lobby', 'b'))
    expect(a.login).toBe(false)
    expect(b.remotes.map(r => r.peer).sort()).toEqual([a.peer, b.peer].sort())
    expect(Object.keys(b.remotes[0]).sort()).not.toContain('authRoom')
  })
  it('works for a room with login for its members only', async () => {
    expect((await keep(await Client.connect(port, 'members', 'a'))).login).toBe(true)
    expect(keep(await Client.connect(port, 'members', 'a')).error).toBeTruthy()
    expect(keep(await Client.connect(port, 'members', 'a', 'me@elsewhere.net')).error).toBeTruthy()
    const {c} = keep(await Client.connect(port, 'lobby', 'a'))
    c.close()
    expect(keep(await Client.enter(port, 'members', 'a', ME)).remotes).toHaveLength(1)
    expect(keep(await Client.enter(port, 'team-1', 'a', ME)).remotes).toHaveLength(1)
  })
  it('answers when the token belongs to somebody else', async () => {
    const c = await Client.open(port)
    open.push(c)
    await c.request({type: 'preConnect', room: 'members'})
    expect((await c.request({type: 'connect', room: 'members', peer: 'a', email: ME,
      token: 'token-of:other@example.org'})).error).toBeTruthy()
  })
  it.each([['lobby', undefined], ['lobby', 'me@elsewhere.net'], ['members', ME]])(
    'needs a connection made for that room (connected for %s as %s)', async (first, email) => {
      const x = keep(await Client.enter(port, first, 'x', email))
      x.c.send({type: 'join', room: 'team-1', peer: x.peer})
      await x.c.whenClosed()
      const inside = keep(await Client.enter(port, 'team-1', 'm', ME))
      expect(inside.remotes).toHaveLength(1)
    })
  it('works for moving on: leave, then a new connection for the next room', async () => {
    const stay = keep(await Client.enter(port, 'lobby', 's'))
    const x = await Client.enter(port, 'lobby', 'x')
    x.c.send({type: 'leave'})
    await stay.c.next('remoteLeft', m => m.type === 'remoteLeft' && m.remotes[0] === x.peer)
    expect(keep(await Client.enter(port, 'members', 'x', ME)).remotes).toHaveLength(1)
    expect(keep(await Client.enter(port, 'lobby', 'x')).remotes).toHaveLength(2)
  })
  it('works for moving between rooms without login on one connection', async () => {
    const stay = keep(await Client.enter(port, 'lobby', 's'))
    const x = keep(await Client.enter(port, 'lobby', 'x'))
    x.c.send({type: 'join', room: 'garden', peer: x.peer})
    expect((await x.c.next('remoteUpdate', m => m.type === 'remoteUpdate')).remotes).toHaveLength(1)
    await stay.c.next('remoteLeft', m => m.type === 'remoteLeft' && m.remotes[0] === x.peer)
  })
  it('replaces the previous connection of the same participant', async () => {
    const x = keep(await Client.enter(port, 'lobby', 'x'))
    const again = keep({c: await Client.open(port)})
    await again.c.request({type: 'preConnect', room: 'lobby'})
    expect((await again.c.request({type: 'connect', room: 'lobby', peer: 'x', peerJustBefore: x.peer})).peer).toBe(x.peer)
    await x.c.whenClosed()
  })
})

describe('after main restarted', () => {
  //  Like the client: whenever the connection closes, connect again naming the previous id.
  class Returning{
    c!: Client
    peer = ''
    connects = 0
    constructor(private port: number, private name: string){}
    async enter(){
      const c = await Client.open(this.port)
      open.push(c)
      await c.request({type: 'preConnect', room: 'lobby'})
      const {peer} = await c.request({type: 'connect', room: 'lobby', peer: this.name, peerJustBefore: this.peer || undefined})
      c.send({type: 'join', room: 'lobby', peer})
      await c.next('remoteUpdate', m => m.type === 'remoteUpdate')
      this.c = c
      this.peer = peer
      this.connects++
    }
  }
  it.each([['first', [0, 1, 2]], ['last', [2, 1, 0]], ['in between', [1, 0, 2]]])(
    'participants of the same name all come back under their ids, the oldest one %s', async (_order, order) => {
      const p = await freePort()
      const config = {httpPort: p, workerToken: 'x'}
      let server = await Server.start('main', config)
      try{
        await until('main', () => Client.open(p).then(c => { c.close(); return true }, () => false))
        const all = [0, 1, 2].map(() => new Returning(p, 'same'))
        for (const r of all){ await r.enter() }
        const ids = all.map(r => r.peer)
        expect(new Set(ids).size).toBe(3)

        await server.stop()
        await Promise.all(all.map(r => r.c.whenClosed()))
        server = await Server.start('main', config)
        await until('main', () => Client.open(p).then(c => { c.close(); return true }, () => false))
        for (const i of order){ await all[i].enter() }
        //  Those who were disconnected again try again, a few rounds.
        for (let round = 0; round < 5; ++round){
          await new Promise(r => setTimeout(r, 100))
          for (const r of all.filter(x => x.c.closed)){ await r.enter() }
        }
        expect(all.map(r => r.connects)).toEqual([2, 2, 2])
        expect(all.map(r => r.peer)).toEqual(ids)
        const watcher = keep(await Client.enter(p, 'lobby', 'w'))
        expect(watcher.remotes.map(r => r.peer).sort()).toEqual([...ids, watcher.peer].sort())
      }finally{
        await server.stop()
      }
    })
})

describe('a client that is back before the media servers', () => {
  it('gets its rtpCapabilities once a media server registers', async () => {
    const p = await freePort()
    const server = await Server.start('main', {httpPort: p, workerToken: 'x'})
    try{
      await until('main', () => Client.open(p).then(c => { c.close(); return true }, () => false))
      const gone = keep(await Client.enter(p, 'lobby', 'gone'))
      gone.c.send({type: 'rtpCapabilities', peer: gone.peer, sn: 1})
      gone.c.send({type: 'leave'})
      await gone.c.whenClosed()
      const a = keep(await Client.enter(p, 'lobby', 'a'))
      a.c.send({type: 'rtpCapabilities', peer: a.peer, sn: 7})
      const media = keep({c: await Client.open(p)}).c
      media.send({type: 'workerAdd', peer: 'w', workerToken: 'x'})
      const asked = await media.next('rtpCapabilities', m => m.type === 'rtpCapabilities')
      expect(asked).toMatchObject({peer: a.peer, sn: 7})
      media.send({...asked, rtpCapabilities: {codecs: []}})
      expect(await a.c.next('rtpCapabilities', m => m.type === 'rtpCapabilities')).toMatchObject({sn: 7})
      expect(media.received.filter(m => m.type === 'rtpCapabilities')).toEqual([])
    }finally{
      await server.stop()
    }
  })
})

describe('the administrator role', () => {
  it('belongs to the room it was given for', async () => {
    const x = keep(await Client.enter(port, 'lobby', 'x'))
    expect((await x.c.request({type: 'checkAdmin', room: 'lobby', peer: x.peer})).result).toBe('approve')
    x.c.send({type: 'join', room: 'hosted', peer: x.peer})
    await x.c.next('remoteUpdate', m => m.type === 'remoteUpdate')
    expect((await x.c.request({type: 'addAdmin', email: 'x@elsewhere.net'})).result).toBe('reject')
    const boss = keep(await Client.enter(port, 'members', 'b', 'boss@example.org'))
    expect((await boss.c.request({type: 'addAdmin', email: 'vice@example.org'})).result).toBe('approve')
    const member = keep(await Client.enter(port, 'members', 'm', ME))
    expect((await member.c.request({type: 'addAdmin', email: ME})).result).toBe('reject')
  })
})

describe('the data connection', () => {
  it('serves the room it was made for', async () => {
    await answered(await data('lobby', 'lobby'))
    await answered(await data('members', 'members', ME))
  })
  it('needs the login of the room', async () => {
    expect((await data('members', 'members')).closed).toBe(true)
    await (await data('lobby', 'members')).whenClosed()
    await (await data('members', 'team-1', ME)).whenClosed()
  })
})

describe('a pasted image', () => {
  it('is taken in one large message', async () => {
    const x = keep(await Client.enter(port, 'lobby', 'x'))
    const file = 'data:image/png;base64,' + Buffer.alloc(20e6, 7).toString('base64')
    expect((await x.c.request({type: 'uploadFile', file, fileName: 'a.png'})).fileName).toBe('a.png')
  })
})

describe('messages that make no sense', () => {
  const odd = ['', 'hello', '{', 'null', '5', '[]', '[null]', '{}', '{"type":5}', '{"type":"preConnect"}',
    '{"type":"preConnect","room":{}}', '{"type":"dataConnect"}', '{"type":"connect"}', '{"type":"join"}',
    '{"type":"workerAdd"}', '{"type":"workerAdd","workerToken":{}}']
  const alive = async () => {
    await new Promise(r => setTimeout(r, 150))
    expect(main.exited).toBeUndefined()
    keep(await Client.enter(port, 'lobby', 'alive'))
  }
  it('are survived as the first message', async () => {
    for (const m of odd){
      const c = await Client.open(port)
      open.push(c)
      c.send(m)
    }
    await alive()
  })
  it('are survived before connect, from a participant and on the data connection', async () => {
    const pre = await Client.open(port)
    open.push(pre)
    await pre.request({type: 'preConnect', room: 'lobby'})
    const {c, peer} = keep(await Client.enter(port, 'lobby', 'x'))
    const d = await data('lobby', 'lobby')
    for (const m of [...odd, '{"type":"connect","room":5,"peer":"x"}', '{"type":"connect","room":"members","peer":null}']){
      pre.send(m)
    }
    for (const type of ['join', 'uploadFile', 'checkAdmin', 'addAdmin', 'removeLogin', 'gyazoToken', 'clientLog',
      'closeTransport', 'createTransport', 'produceTransport', 'closeProducer', 'consumeTransport', 'nothing']){
      c.send({type, peer})
    }
    for (const m of odd){ c.send(m) }
    for (const m of [...odd, '[{"t":"room_prop"}]', '[{"t":"req_range","v":"1"}]', '[{"t":"p_pose","v":"{"}]',
      '[{"t":"req_all","r":{},"p":"x"}]']){
      d.send(m)
    }
    await alive()
  })
  it('are survived when they are not even websocket frames or valid http bodies', async () => {
    const c = await Client.open(port)
    ;(c.ws as any)._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]))
    await c.whenClosed()
    const post = (body: Buffer|string, headers = {}) => new Promise<number>((resolve, reject) => {
      const r = request({port, path: '/load', method: 'POST', headers: {'content-type': 'application/json', ...headers}},
        res => { res.resume(); resolve(res.statusCode!) })
      r.on('error', reject)
      r.end(body)
    })
    const gz = {'content-encoding': 'gzip'}
    expect(await post('{"a":')).toBe(400)
    expect(await post(gzipSync('{"a":1}'), gz)).toBe(404)     //  read, then no such POST
    await post(Buffer.concat([gzipSync('{"a":1}'), Buffer.from('tail')]), gz)
    expect(await post('not gzip', gz)).toBe(400)
    await alive()
  })
})
