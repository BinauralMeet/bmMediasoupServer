//  Keeps a server-side log of what was said in rooms listed in `config.transcriptLog.rooms`, so a
//  meeting can be summarised after it ends (the lab meeting minutes: bm workspace doc
//  `transcript-log`). Only final utterances are kept -- never interim text, chat or translations.
//
//  One file per meeting: `<dir>/<room>/<start>.open.jsonl` while people are in the room, renamed
//  to `<start>.jsonl` once the room has been empty for `idleCloseMs`. A server restart closes
//  every open file (the summariser merges the sessions of one day), so no state survives a restart
//  and nothing has to be recovered.
//
//  The room carries the property `transcriptLog` = '1' (set by the server when the room is
//  created, and clients cannot change it): clients use it to transcribe everybody and to show that
//  the meeting is being recorded.
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type {RoomStore} from './Stores'
import {consoleLog, consoleError} from '../MainServer/utils'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const config = require('../../config')

export const TRANSCRIPT_PROP = 'transcriptLog'

export interface TranscriptLogConfig{
  rooms: string[]
  dir: string
  token?: string          //  Bearer token for the REST API; no token = API off
  retainDays?: number     //  closed files older than this are deleted (default 30)
  idleCloseMs?: number    //  room empty this long = meeting over (default 10 min)
}

export interface TranscriptLine{
  ts: number              //  when the speech ended (server clock, ms)
  durationMs?: number
  pid: string
  name: string
  email?: string
  lang: string
  text: string
}

export interface TranscriptSession{
  id: string              //  file stem, e.g. 20261214T014512Z
  closed: boolean
  start: number
  end: number             //  last write
  bytes: number
}

function conf(): TranscriptLogConfig|undefined{
  const c = config.transcriptLog as TranscriptLogConfig|undefined
  return c && Array.isArray(c.rooms) && c.rooms.length && c.dir ? c : undefined
}

export function isLoggedRoom(room: string){
  return !!conf()?.rooms.includes(room)
}

//  Room names come from clients: only names listed in the config ever reach the file system,
//  and this check keeps a strange listed name from escaping the directory too.
function roomDir(room: string){
  const c = conf()
  if (!c || !c.rooms.includes(room) || !/^[\w.-]+$/.test(room) || room.startsWith('.')){ return undefined }

  return path.join(c.dir, room)
}

function stamp(t: number){
  return new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

//  Verified login emails by peer id, remembered when the main server authorises a connection.
//  Display names are whatever people typed; the email is what tells the summariser who spoke.
const peerEmails = new Map<string, string>()
export function rememberPeerEmail(peer: string, email: string|undefined){
  if (email){ peerEmails.set(peer, email) }
}
export function forgetPeerEmail(peer: string){ peerEmails.delete(peer) }

interface OpenSession{ id: string, file: string, start: number, lastWrite: number, lastOccupied: number,
  chain: Promise<void> }
const open = new Map<string, OpenSession>()   //  key = room

function participantName(room: RoomStore, pid: string){
  const info = room.participantsMap.get(pid)?.storedMessages.get('p_info')
  if (info){
    try{
      const name = JSON.parse(info.v)?.name
      if (typeof name === 'string' && name){ return name }
    }catch(e){ /* fall through */ }
  }

  return pid
}

export function logUtterance(room: RoomStore, pid: string, u: {ts: number, durationMs?: number, lang: string,
  text: string}, now = Date.now()){
  const dir = roomDir(room.id)
  if (!dir){ return }
  let s = open.get(room.id)
  if (!s){
    const id = stamp(now)
    s = {id, file: path.join(dir, `${id}.open.jsonl`), start: now, lastWrite: now, lastOccupied: now,
      chain: fs.promises.mkdir(dir, {recursive: true, mode: 0o700}).then(() => undefined)}
    open.set(room.id, s)
    consoleLog(`transcriptLog: started ${room.id}/${id}`)
  }
  s.lastWrite = now
  s.lastOccupied = now
  const line: TranscriptLine = {ts: u.ts, durationMs: u.durationMs, pid, name: participantName(room, pid),
    email: peerEmails.get(pid), lang: u.lang, text: u.text}
  const file = s.file
  //  Chained so lines land in order; a failed write is reported and the next one still tries.
  s.chain = s.chain.then(() => fs.promises.appendFile(file, `${JSON.stringify(line)}\n`, {mode: 0o600}))
    .catch((e) => consoleError(`transcriptLog: write failed ${file}: ${e}`))
}

async function closeSession(room: string, s: OpenSession){
  open.delete(room)
  await s.chain
  const closed = s.file.replace(/\.open\.jsonl$/, '.jsonl')
  try{
    await fs.promises.rename(s.file, closed)
    consoleLog(`transcriptLog: closed ${room}/${s.id}`)
  }catch(e){
    consoleError(`transcriptLog: close failed ${s.file}: ${e}`)
  }
}

//  Called every minute (and by tests with a fake `now`): closes meetings whose room has been
//  empty long enough, and deletes old closed files.
export async function tick(getRoom: (id: string) => RoomStore|undefined, now = Date.now()){
  const c = conf()
  if (!c){ return }
  const idle = c.idleCloseMs ?? 10 * 60 * 1000
  for (const [room, s] of Array.from(open.entries())){
    if ((getRoom(room)?.participants.length ?? 0) > 0){
      s.lastOccupied = now
    }else if (now - s.lastOccupied >= idle){
      await closeSession(room, s)
    }
  }
  const keepMs = (c.retainDays ?? 30) * 24 * 3600 * 1000
  for (const room of c.rooms){
    const dir = roomDir(room)
    if (!dir){ continue }
    let names: string[] = []
    try{ names = await fs.promises.readdir(dir) }catch(e){ continue }
    for (const n of names){
      if (!n.endsWith('.jsonl') || n.endsWith('.open.jsonl')){ continue }
      const f = path.join(dir, n)
      try{
        const st = await fs.promises.stat(f)
        if (now - st.mtimeMs > keepMs){ await fs.promises.unlink(f) }
      }catch(e){ /* gone already */ }
    }
  }
}

//  At start-up nothing is open in memory, so any `.open.jsonl` is from before a restart.
export async function closeLeftovers(){
  const c = conf()
  if (!c){ return }
  for (const room of c.rooms){
    const dir = roomDir(room)
    if (!dir){ continue }
    let names: string[] = []
    try{ names = await fs.promises.readdir(dir) }catch(e){ continue }
    for (const n of names.filter(n => n.endsWith('.open.jsonl'))){
      const f = path.join(dir, n)
      await fs.promises.rename(f, f.replace(/\.open\.jsonl$/, '.jsonl')).catch(() => undefined)
    }
  }
}

export function resetForTest(){
  open.clear()
  peerEmails.clear()
}

let timer: NodeJS.Timeout|undefined
export function startTranscriptLog(getRoom: (id: string) => RoomStore|undefined){
  if (!conf() || timer){ return }
  closeLeftovers().catch(e => consoleError(`transcriptLog: ${e}`))
  timer = setInterval(() => { tick(getRoom).catch(e => consoleError(`transcriptLog: ${e}`)) }, 60 * 1000)
  timer.unref()
  consoleLog(`transcriptLog: on for ${conf()!.rooms.join(', ')}`)
}

//----------------------------------------------------------------------
//  REST API (rest.ts): GET /transcripts/<room> and /transcripts/<room>/<id>

export function authorized(header: string|undefined){
  const token = conf()?.token
  if (!token || !header?.startsWith('Bearer ')){ return false }
  const a = crypto.createHash('sha256').update(header.substring(7)).digest()
  const b = crypto.createHash('sha256').update(token).digest()

  return crypto.timingSafeEqual(a, b)
}

export async function listSessions(room: string): Promise<TranscriptSession[]|undefined>{
  const dir = roomDir(room)
  if (!dir){ return undefined }
  let names: string[] = []
  try{ names = await fs.promises.readdir(dir) }catch(e){ return [] }
  const rv: TranscriptSession[] = []
  for (const n of names.filter(n => n.endsWith('.jsonl')).sort()){
    const closed = !n.endsWith('.open.jsonl')
    const id = n.replace(/(\.open)?\.jsonl$/, '')
    const st = await fs.promises.stat(path.join(dir, n)).catch(() => undefined)
    if (!st){ continue }
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id)
    const start = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : st.birthtimeMs
    rv.push({id, closed, start, end: st.mtimeMs, bytes: st.size})
  }

  return rv
}

export async function readSession(room: string, id: string): Promise<string|undefined>{
  const dir = roomDir(room)
  if (!dir || !/^\d{8}T\d{6}Z$/.test(id)){ return undefined }
  for (const n of [`${id}.jsonl`, `${id}.open.jsonl`]){
    try{ return await fs.promises.readFile(path.join(dir, n), 'utf8') }catch(e){ /* next */ }
  }

  return undefined
}
