import express from 'express';
import {dataServer} from './DataServer/Stores'
import {mainServer, sendMSMessage, sendWithPromise} from './MainServer/mainServer'
import {takeMessageLoad} from './messageLoop';
import {performance} from 'perf_hooks'
import { MSServerStatusMessage, MSMessage, MSServerStatusStream } from './MediaServer/MediaMessages';
import { MedServer } from './MainServer/types';
import {authorized, listSessions, readSession} from './DataServer/transcriptLog'

export const restApp = express();
const cors = require('cors');
restApp.use(express.json()); // for parsing restApplication/json
restApp.use(cors()); // enable CORS

// Let's create the regular HTTP request and response
restApp.get('/room', function(req, res) {
  //console.log(`get /room  req:${req.path}`)
  let ids = Array.from(mainServer.rooms.keys())
  ids.push(... Array.from(dataServer.rooms.rooms.keys()))
  ids = ids.filter((id, index, self) => self.indexOf(id) === index) //  Make ids unique
  const rv = ids.map(id => {
    const data = dataServer.rooms.rooms.get(id)
    const main = mainServer.rooms.get(id)
    let nVideoTracks = 0
    let nAudioTracks = 0
    if (main){
      const peers = Array.from(main?.peers.values())
      for(const peer of peers){
        for(const producer of peer.producers){
          if (producer.kind === 'video') nVideoTracks ++
          if (producer.kind === 'audio') nAudioTracks ++
        }
      }
    }
    return {
      nPeers: main?.peers.size,
      nParticipants: data?.participants.length,
      nVideoTracks,
      nAudioTracks
    }
  })
  res.json(rv)
})

restApp.get(/\/room\/.+/g , function(req, res) {
  const roomId = req.path.substring(6)
  //console.log(`get /\/room\/.+/g req: ${req.path} room:${roomId}`)

  const droom = dataServer.rooms.rooms.get(roomId)
  const rroom = mainServer.rooms.get(roomId)
  const contentKeys = droom?.contents.keys()
  const contentIds = contentKeys ? Array.from(contentKeys) : []
  //  Counts only -- peer/participant ids are derived from users' display names,
  //  and this endpoint has no auth, so it must not reveal who is in a room.
  res.json({
    nPeers: rroom?.peers.size ?? 0,
    nParticipants: droom?.participants.length ?? 0,
    contents:contentIds
  })
})

//  Meeting transcripts of rooms in config.transcriptLog (bm workspace doc `transcript-log`).
//  Bearer token only; rooms not in the config answer 404 the same as unknown ones.
restApp.get('/transcripts/:room', async function(req, res) {
  if (!authorized(req.headers.authorization)){ res.status(401).end(); return }
  const list = await listSessions(req.params.room)
  if (!list){ res.status(404).end(); return }
  res.json(list)
})
restApp.get('/transcripts/:room/:id', async function(req, res) {
  if (!authorized(req.headers.authorization)){ res.status(401).end(); return }
  const text = await readSession(req.params.room, req.params.id)
  if (text === undefined){ res.status(404).end(); return }
  res.type('application/x-ndjson').send(text)
})

restApp.get('/load', function(req, res) {
  //console.log(`get /load  req:${req.path}`)
  const utilization = performance.eventLoopUtilization()
  //console.log(`Process load: ${messageLoad.toPrecision(2)} utilization: ${JSON.stringify(utilization)}`)
  const rv = {...utilization, messageLoad: takeMessageLoad()}
  res.json(rv)
})

restApp.get('/peer', function(req, res) {
  //console.log(`get /peer  req:${req.path}`)
  const peers = Array.from(mainServer.peers.values())
  const obj = peers.map(p => {
    const {peer, ws, room, interval, worker, authRoom, ...rest} = p
    const peerData = rest as any
    peerData.worker = worker?.id
    peerData.wsState = ws.readyState
    return peerData
  })
  res.json(obj)
})

restApp.get('/server/streams', function(req, res) {
  //console.log(`get /server/streams  req:${req.path}`)

  // The resolve function for SendWithPromise() to all servers
  interface Arg {
    numMServ: number
  }
  const arg:Arg = {
    numMServ:mainServer.workers.size
  }
  interface OneStatus{
    workerId: string
    status: MSServerStatusStream
  }
  const allStatus = Array<OneStatus>()
  function resolve(worker: MedServer, base: MSMessage, a:any){
    const arg = a as Arg
    const msg = base as MSServerStatusMessage
    const one:OneStatus = {
      workerId: worker.id,
      status: msg.status!
    }
    allStatus.push(one)
    arg.numMServ--
    if (arg.numMServ === 0){
      //  Answer to rest requst
      res.json(allStatus)
    }
  }
  function reject(){
  }

  //  Send request to all Media Servers
  const msg:MSServerStatusMessage = {
    type:'serverStatus',
    statusType:'streams'
  }
  mainServer.workers.forEach(worker => {
    sendWithPromise(worker, msg, resolve, reject, arg)
  })
})
