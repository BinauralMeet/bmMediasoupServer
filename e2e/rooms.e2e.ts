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
