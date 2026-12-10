import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {RoomStore, Rooms} from '../Stores'
import {authorized, closeLeftovers, listSessions, logUtterance, readSession, rememberPeerEmail, resetForTest,
  tick, TRANSCRIPT_PROP} from '../transcriptLog'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const config = require('../../../config')
const saved = config.transcriptLog
let dir = ''

function roomWith(id: string, people: {pid: string, name: string}[]){
  const room = new RoomStore(id)
  for (const p of people){
    const ps = {id: p.pid, storedMessages: new Map([['p_info', {t: 'p_info', v: JSON.stringify({name: p.name})}]])}
    room.participantsMap.set(p.pid, ps as any)
    room.participants.push(ps as any)
  }

  return room
}
const flush = () => new Promise(r => setTimeout(r, 50))

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlog-'))
  config.transcriptLog = {rooms: ['haselab'], dir, token: 'secret', idleCloseMs: 600000, retainDays: 30}
  resetForTest()
})
afterEach(() => {
  config.transcriptLog = saved
  fs.rmSync(dir, {recursive: true, force: true})
})

describe('transcriptLog', () => {
  it('marks only listed rooms with the property', () => {
    const rooms = new Rooms()
    expect(rooms.getOrCreate('haselab').properties.get(TRANSCRIPT_PROP)).toBe('1')
    expect(rooms.getOrCreate('other').properties.has(TRANSCRIPT_PROP)).toBe(false)
  })

  it('writes final utterances with name and verified email, only for listed rooms', async () => {
    const room = roomWith('haselab', [{pid: 'p1', name: 'Taro'}])
    rememberPeerEmail('p1', 'taro@example.org')
    logUtterance(room, 'p1', {ts: 1, lang: 'ja', text: 'こんにちは'}, 1000)
    logUtterance(room, 'p1', {ts: 2, lang: 'ja', text: '二つ目'}, 2000)
    logUtterance(roomWith('other', [{pid: 'p1', name: 'x'}]), 'p1', {ts: 3, lang: 'ja', text: 'no'}, 2000)
    await flush()
    const list = (await listSessions('haselab'))!
    expect(list).toHaveLength(1)
    expect(list[0].closed).toBe(false)
    const lines = (await readSession('haselab', list[0].id))!.trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.text)).toEqual(['こんにちは', '二つ目'])
    expect(lines[0]).toMatchObject({name: 'Taro', email: 'taro@example.org', pid: 'p1'})
    expect(await listSessions('other')).toBeUndefined()
    expect(fs.existsSync(path.join(dir, 'other'))).toBe(false)
  })

  it('closes a meeting only after the room has been empty for idleCloseMs', async () => {
    const room = roomWith('haselab', [{pid: 'p1', name: 'Taro'}])
    const get = () => room
    logUtterance(room, 'p1', {ts: 1, lang: 'ja', text: 'a'}, 0)
    await tick(get, 20 * 60000)              //  still occupied
    expect((await listSessions('haselab'))![0].closed).toBe(false)
    room.participants.length = 0
    await tick(get, 25 * 60000)
    expect((await listSessions('haselab'))![0].closed).toBe(false)
    await tick(get, 31 * 60000)               //  empty since 20 min (last seen occupied) + 10
    const list = (await listSessions('haselab'))!
    expect(list[0].closed).toBe(true)
    //  the next utterance starts a new meeting
    logUtterance(room, 'p1', {ts: 2, lang: 'ja', text: 'b'}, 40 * 60000)
    await flush()
    expect((await listSessions('haselab'))!).toHaveLength(2)
  })

  it('closes files left open by a restart', async () => {
    fs.mkdirSync(path.join(dir, 'haselab'))
    fs.writeFileSync(path.join(dir, 'haselab', '20261214T014500Z.open.jsonl'), '{}\n')
    await closeLeftovers()
    const list = (await listSessions('haselab'))!
    expect(list).toEqual([expect.objectContaining({id: '20261214T014500Z', closed: true,
      start: Date.UTC(2026, 11, 14, 1, 45, 0)})])
  })

  it('checks the bearer token and rejects odd ids', async () => {
    expect(authorized('Bearer secret')).toBe(true)
    expect(authorized('Bearer wrong')).toBe(false)
    expect(authorized(undefined)).toBe(false)
    config.transcriptLog = {...config.transcriptLog, token: undefined}
    expect(authorized('Bearer ')).toBe(false)
    expect(await readSession('haselab', '../x')).toBeUndefined()
  })
})
