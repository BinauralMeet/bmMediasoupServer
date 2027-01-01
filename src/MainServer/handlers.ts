import { google } from "googleapis";
import { googleServer } from "../GoogleServer/GoogleServer";
import { MSCheckAdminMessage, MSCloseProducerMessage, MSCloseTransportMessage,
   MSCreateTransportReply, MSMessage, MSMessageType, MSPeerMessage, MSProduceTransportReply,
    MSRemoteUpdateMessage, MSRoomMessage, MSAddAdminMessage, MSUploadFileMessage,
    MSWorkerUpdateMessage,
    MSServerStatusMessage,
    MSConsumeTransportMessage,
    MSStreamingStartMessage,
    MSSttResultMessage} from "../MediaServer/MediaMessages";
import { ingestSttResult } from "../DataServer/sttIngest";
import { findRoomLoginInfo, loginInfo, mayEnterRoom } from "./mainLogin";
import { closeTransportOnWorker, deletePeer, getPeer, getPeerAndWorker, handlersForPeer, handlersForWorker, leaveRoom, mainServer, remoteUpdated, resolveMessage, sendMSMessage } from "./mainServer";
import { Peer, toMSRemotePeer } from "./types";
import { consoleDebug, consoleError, stamp, userLog } from "./utils";

const config = require("../../config")

export function initHandlers(){
  //  handlers for peer
  handlersForPeer.set('join',(base, peer)=>{
    const join = base as MSRoomMessage;
    if (typeof join.room !== 'string' || !mayEnterRoom(join.room, peer.authRoom)){
      console.warn(`${peer.peer} connected for room '${peer.authRoom}' asked to join '${join.room}', closed.`)
      peer.ws.close()
      return
    }
    //  The role was given for the room of the connection, or by checkAdmin for the current one.
    if (join.room !== peer.authRoom || (peer.room && peer.room.id !== join.room)){ peer.isAdmin = false }
    if (peer.room && peer.room.id !== join.room){ leaveRoom(peer) }
    let room = mainServer.rooms.get(join.room);
    if (room?.peers) {
      room.peers.add(peer)
    }else{
      room = {
        id: join.room,
        roomName: join.room,
        peers: new Set<Peer>([peer]), // <--- The list of users in the Room
      }

      mainServer.rooms.set(room.id, room);
      userLog.log(`${stamp()}: room ${join.room} created: ${JSON.stringify(Array.from(mainServer.rooms.keys()))}`);
    }

    peer.room = room;
    userLog.log(`${stamp()}: ${peer.peer} joined to room '${join.room}' ${room.peers.size}`);
    //  Notify (reply) the room's remotes
    const remoteUpdateMsg:MSRemoteUpdateMessage = {
      type:'remoteUpdate',
      remotes: Array.from(peer.room.peers).map(peer => toMSRemotePeer(peer))
    };
    peer.lastSent = Date.now()
    sendMSMessage(remoteUpdateMsg, peer.ws);
  })
  handlersForPeer.set('leave', (_base, peer)=>{
    userLog.log(`${stamp()}: ${peer.peer} left from room '${peer.room?.id}' ${peer.room?.peers.size?peer.room?.peers.size-1:'not exist'}`)
    //console.log(`${stamp()}: ${peer.peer} left from room '${peer.room?.id}' ${peer.room?.peers.size?peer.room?.peers.size-1:'not exist'}`)
    if (peer.interval){
      clearInterval(peer.interval)
      peer.interval = undefined
    }
    deletePeer(peer)
  })
  handlersForPeer.set('leave_error', (base, peer)=>{
    const msg = base as any
    console.warn(`Peer ${peer.peer} left by error. RTC websocket closed. code:${msg.code} reason:${msg.reason}`)
    if (peer.interval){
      clearInterval(peer.interval)
      peer.interval = undefined
    }
    //console.log('delete peer', peer)
    deletePeer(peer)
  })
  handlersForPeer.set('pong', (_base)=>{})

  //  The client is done with one of its transports -- in practice the receive transport for a
  //  remote that left, which otherwise stayed open on that remote's worker until this peer itself
  //  left. Only the peer's own transports.
  handlersForPeer.set('closeTransport', (base, peer)=>{
    const msg = base as MSCloseTransportMessage
    const idx = peer.transports.indexOf(msg.transport)
    if (idx < 0){ return }
    peer.transports.splice(idx, 1)
    closeTransportOnWorker(peer.peer, msg.transport)
  })

  //  What a client saw happen to its connections since its last join, plus which browser it is
  //  (binaural-meet ConnectionLog.ts). One line per join in main_user.log, next to the join
  //  itself, so a disconnect seen here can be read together with what the client saw.
  handlersForPeer.set('clientLog', (base, peer)=>{
    const msg = base as any
    const events = Array.isArray(msg.events) ? msg.events.slice(-40) : []
    const line = JSON.stringify({ua: `${msg.ua ?? ''}`.slice(0, 300), online: msg.online, net: msg.net, events})
    userLog.log(`${stamp()}: clientLog ${peer.peer} room '${peer.room?.id ?? ''}' ${line.slice(0, 6000)}`)
  })

  //  Gyazo OAuth: the client brings the authorization code it got back from Gyazo, and this
  //  trades it for that user's own access token -- the exchange needs the app's client_secret,
  //  which must never reach a browser. The token goes back to that client only; uploads are then
  //  made by the client itself, into the user's own Gyazo (bm workspace doc `binaural-meet-image-upload`).
  handlersForPeer.set('gyazoToken', (base, peer)=>{
    const msg = base as any
    const reply = (fields: {token?: string, error?: string}) =>
      sendMSMessage({type: 'gyazoToken', sn: msg.sn, ...fields} as any, peer.ws)
    const gyazo = config.gyazo
    if (!gyazo?.clientId || !gyazo?.clientSecret){ reply({error: 'gyazo is not configured on this server'}); return }
    if (typeof msg.code !== 'string' || !msg.code){ reply({error: 'no code'}); return }
    const body = new URLSearchParams({client_id: gyazo.clientId, client_secret: gyazo.clientSecret,
      redirect_uri: msg.redirectUri || gyazo.redirectUri, code: msg.code, grant_type: 'authorization_code'})
    fetch('https://gyazo.com/oauth/token', {method: 'POST', body}).then(async (res) => {
      const json: any = await res.json().catch(() => ({}))
      if (res.ok && typeof json.access_token === 'string'){
        userLog.log(`${stamp()}: ${peer.peer} connected Gyazo`)
        reply({token: json.access_token})
      }else{
        console.warn(`Gyazo token exchange failed for ${peer.peer}: ${res.status} ${JSON.stringify(json).slice(0, 200)}`)
        reply({error: `gyazo refused (${res.status})`})
      }
    }).catch((e) => {
      console.warn(`Gyazo token exchange failed for ${peer.peer}: ${e?.message}`)
      reply({error: 'gyazo unreachable'})
    })
  })

  // handle user upload image to google drive, return the file id
  handlersForPeer.set('uploadFile', (base, peer)=>{
    const msg = base as MSUploadFileMessage
    googleServer.login().then((logined) => {
      googleServer.uploadFile(msg.file, msg.fileName).then((result) => {
        if (result == 'upload error'){
          msg.error = 'upload error'
          msg.fileID = ''
          sendMSMessage(msg ,peer.ws)
        }
        else{
          msg.fileID = result as string
          sendMSMessage(msg ,peer.ws)
        }
      }).catch((e) => {
        console.warn(`uploadFile from ${peer.peer} failed: ${e?.message}`)
        msg.error = 'upload error'
        msg.fileID = ''
        sendMSMessage(msg ,peer.ws)
      })
    })
  })

  // check if the user is admin
  handlersForPeer.set('checkAdmin', (base, peer)=>{
    consoleDebug(`checkAdmin called ${JSON.stringify(base)}`)
    const msg = base as MSCheckAdminMessage
    let room = mainServer.rooms.get(msg.room);
    if (!room || peer.room !== room){
      console.warn(`Room '${msg.room}' or peer '${peer.peer}' not found in 'checkAdmin' handler`)
      return
    }
    //  Check login info
    const roomLoginInfo = findRoomLoginInfo(room.roomName)
    if (roomLoginInfo && roomLoginInfo.admins.length){
      //  Room has admins and need auth needed.
      const admin = roomLoginInfo.admins.find((admin)=>admin === msg.email)
      if (admin){
        if (msg.token && msg.email){
          googleServer.authorizeRoom(room.roomName, msg.token, msg.email, loginInfo).then(()=>{
            if (peer.room !== room){ msg.result = 'reject'; return }
            peer.isAdmin = true
            msg.result = 'approve'
            msg.loginInfo = roomLoginInfo
            consoleDebug(`checkAdmin approve ${JSON.stringify(roomLoginInfo)}`)
          }).catch(()=>{
            msg.result = 'reject'
            consoleDebug(`checkAdmin rejected ${JSON.stringify(roomLoginInfo)}`)
          }).finally(()=>{
            sendMSMessage(msg ,peer.ws)
          })
          return
        }
      }
    }else{
      //  Room has no admins and everybody can be admin
      if (room.peers.has(peer)){
        peer.isAdmin = true
        msg.result = 'approve'
        msg.loginInfo = roomLoginInfo
        sendMSMessage(msg ,peer.ws)
        return
      }
    }
    msg.result = 'reject'
    sendMSMessage(msg ,peer.ws)
    return
  })

  function saveLoginFile(){
    googleServer.login().then(()=>{
      googleServer.saveLoginFile(JSON.stringify(loginInfo))
    }).catch((e)=>{
      console.warn(`googleServer.login() failed ${JSON.stringify(e)}`)
    })
  }
  const MINIMUM_NEW_ROOM_NAME_LENGTH = 7
  // addAdmin and save loginFile to google drive.
  handlersForPeer.set('addAdmin', (base, peer)=>{
    const msg = base as MSAddAdminMessage
    //  console.log("addAdmin called")
    if (peer.isAdmin && peer.room){
      let modifed = false
      let roomLoginInfo = findRoomLoginInfo(peer.room.roomName)
      if (!roomLoginInfo && peer.room.roomName.length >= MINIMUM_NEW_ROOM_NAME_LENGTH){
        modifed = true
        roomLoginInfo = {
          roomName:peer.room.roomName,
          emailSuffixes:[],
          admins:[]
        }
        loginInfo.rooms.push(roomLoginInfo)
      }
      if (roomLoginInfo){
        const admin = roomLoginInfo.admins.find(admin=>admin===msg.email)
        if (!admin){
          modifed = true
          roomLoginInfo.admins.push(msg.email)
        }
      }
      if (modifed) saveLoginFile()
      if (roomLoginInfo){
        msg.result = 'approve'
        msg.loginInfo = roomLoginInfo
        sendMSMessage(msg, peer.ws)
        return
      }
    }
    msg.result = 'reject'
    sendMSMessage(msg, peer.ws)
  })
  handlersForPeer.set('removeAdmin', (base, peer)=>{
    const msg = base as MSAddAdminMessage
    //  console.log("removeAdmin called")
    if (peer.isAdmin && peer.room){
      let roomLoginInfo = findRoomLoginInfo(peer.room.roomName)
      if (roomLoginInfo){
        const index = roomLoginInfo.admins.findIndex(admin=>admin===msg.email)
        if (index >= 0){
          roomLoginInfo.admins.splice(index, 1)
          saveLoginFile()
          msg.result = 'approve'
          msg.loginInfo = roomLoginInfo
          sendMSMessage(msg, peer.ws)
        }
      }
    }
    msg.result = 'reject'
    sendMSMessage(msg, peer.ws)
  })
  handlersForPeer.set('addLogin', (base, peer)=>{
    const msg = base as MSAddAdminMessage
    //  console.log("addLogin called")
    if (peer.isAdmin && peer.room){
      let modifed = false
      let roomLoginInfo = findRoomLoginInfo(peer.room.roomName)
      if (!roomLoginInfo && peer.room.roomName.length >= MINIMUM_NEW_ROOM_NAME_LENGTH){
        modifed = true
        roomLoginInfo = {
          roomName:peer.room.roomName,
          emailSuffixes:[],
          admins:[]
        }
        loginInfo.rooms.push(roomLoginInfo)
      }
      if (roomLoginInfo){
        const suffix = roomLoginInfo.emailSuffixes.find(suffix=>suffix===msg.email)
        if (!suffix){
          modifed = true
          roomLoginInfo.emailSuffixes.push(msg.email)
        }
        if (modifed) saveLoginFile()
        msg.result = 'approve'
        msg.loginInfo = roomLoginInfo
        sendMSMessage(msg, peer.ws)
        return
      }
    }
    msg.result = 'reject'
    sendMSMessage(msg, peer.ws)
  })
  handlersForPeer.set('removeLogin', (base, peer)=>{
    const msg = base as MSAddAdminMessage
    //  console.log("removeLogin called")
    if (peer.isAdmin && peer.room){
      let roomLoginInfo = findRoomLoginInfo(peer.room.roomName)
      if (roomLoginInfo){
        const index = roomLoginInfo.emailSuffixes.findIndex(suffix=>suffix===msg.email)
        if (index >= 0){
          roomLoginInfo.emailSuffixes.splice(index, 1)
          saveLoginFile()
          msg.result = 'approve'
          msg.loginInfo = roomLoginInfo
          sendMSMessage(msg, peer.ws)
        }
      }
    }
    msg.result = 'reject'
    sendMSMessage(msg, peer.ws)
  })

  //-------------------------------------------------------
  //  handlers for worker
  handlersForWorker.set('workerDelete',(base, ws)=>{
    const msg = base as MSPeerMessage
    mainServer.workers.delete(msg.peer)
  })
  handlersForWorker.set('workerUpdate',(base, ws)=>{
    const msg = base as MSWorkerUpdateMessage
    const worker = mainServer.workers.get(msg.peer)
    if (worker){
      worker.stat.load = msg.load
    }
  })
  handlersForWorker.set('serverStatus',(base, ws)=>{
    const msg = base as MSServerStatusMessage
    resolveMessage(msg)
  })

  //-------------------------------------------------------
  //  bridging(peer->worker / worker->peer) handlers
  function relayPeerToWorker(base: MSMessage){
    const msg = base as MSPeerMessage
    //  A request about an existing transport goes to the worker that holds it. Guessing from the
    //  peer instead sent restartIce for a receive transport -- which lives on the *remote's*
    //  worker, and the client does not say which remote -- to the requester's own worker, where it
    //  always failed and left that remote silent.
    const transport = (msg as any).transport as string|undefined
    const holder = transport ? mainServer.transportWorkers.get(transport) : undefined
    //  A remote that just left is routine (others still close their consumers of it): only the
    //  warning below, not also getPeerAndWorker's error.
    const target = msg.remote || msg.peer
    const worker = holder ?? (mainServer.peers.has(target) ? getPeerAndWorker(target)?.worker : undefined)
    if (worker){
      consoleDebug(`P=>W ${msg.type} from ${msg.peer} relayed to ${worker.id}`)
      const {remote, ...msg_} = msg
      sendMSMessage(msg_, worker.ws)
      return
    }
    const peer = mainServer.peers.get(msg.peer)
    if (msg.type === 'rtpCapabilities' && peer && !mainServer.workers.size){
      //  A client's connect is complete only when this is answered, and after a restart it can be
      //  back before any media server is. Keep it until one registers (relayWaitingRequests).
      consoleDebug(`P=>W ${msg.type} from ${msg.peer} waits for a worker.`)
      peer.waitingForWorker = msg
    }else{
      //  Not answered: the client gives up on its own (RtcConnection's reply timeout).
      console.warn(`P=>W ${msg.type} from ${msg.peer} dropped: no worker for ${msg.remote ?? msg.peer}.`)
    }
  }
  //  Media is exchanged within a room. A producer nobody has any more is left to the media server,
  //  which knows best how to answer.
  function isProducerInOtherRoom(producer: string, peer: Peer){
    for (const owner of mainServer.peers.values()){
      if (owner.producers.some(p => p.id === producer)){ return !peer.room || owner.room !== peer.room }
    }
    return false
  }
  function relayWorkerToPeer(base: MSMessage){
    const msg = base as MSPeerMessage
    const peer = mainServer.peers.get(msg.peer)
    if (peer){
      consoleDebug(`W=>P ${msg.type} from ${peer.worker?.id} relayed to ${peer.peer}`)
      peer.lastSent = Date.now()
      sendMSMessage(msg, peer.ws)
    }
  }
  function setRelayHandlers(mt: MSMessageType){
    handlersForPeer.set(mt, relayPeerToWorker)
    handlersForWorker.set(mt, relayWorkerToPeer)
  }

  //-------------------------------------------------------
  //  handlers for both
  setRelayHandlers('rtpCapabilities')
  handlersForPeer.set('createTransport', relayPeerToWorker)
  handlersForWorker.set('createTransport', (base, worker)=>{
    const msg = base as MSCreateTransportReply
    const peer = getPeer(msg.peer)
    if (!peer){
      consoleError(`peer '${msg.peer}' not found.`)
      if (msg.transport){
        const cmsg: MSCloseTransportMessage= {
          type: 'closeTransport',
          peer: msg.peer,
          transport: msg.transport,
        }
        if (worker?.ws){
          sendMSMessage(cmsg, worker.ws)
        }
      }
      return
    }
    if (msg.transport){
      peer.transports.push(msg.transport)
      mainServer.transportWorkers.set(msg.transport, worker)
    }
    peer.lastSent = Date.now()
    sendMSMessage(base, peer.ws)
  })

  setRelayHandlers('connectTransport')
  setRelayHandlers('restartIce')

  handlersForPeer.set('produceTransport', relayPeerToWorker)
  handlersForWorker.set('produceTransport', (base, worker)=>{
    const msg = base as MSProduceTransportReply
    const peer = getPeer(msg.peer)
    if (!peer){
      consoleError(`peer '${msg.peer}' not found.`)
      if (msg.producer){
        const cmsg: MSCloseProducerMessage= {
          type: 'closeProducer',
          peer: msg.peer,
          producer: msg.producer,
        }
        if (worker?.ws){
          sendMSMessage(cmsg, worker.ws)
        }
      }
      return
    }
    if (msg.producer){
      if (peer.producers.find(p => p.role === msg.role && p.kind === msg.kind)){
        consoleError(`A producer for the same role "${msg.role}" and kind "${msg.kind}" already exists for peer "${peer.peer}".`)
      }else{
        consoleDebug(`new producer, role "${msg.role}" and kind "${msg.kind}" created for peer "${peer.peer}".`)
      }
      peer.producers.push({id:msg.producer, kind: msg.kind, role: msg.role})
    }
    peer.lastSent = Date.now()
    sendMSMessage(base, peer.ws)
    remoteUpdated([peer], peer.room!)
  })
  handlersForPeer.set('closeProducer', (base)=>{
    const msg = base as MSCloseProducerMessage
    const peer = mainServer.peers.get(msg.peer)
    if (peer){
      peer.producers = peer.producers.filter(pr => pr.id !== msg.producer)
      consoleDebug(`Close producer ${msg.producer}` +
        `remains:[${peer.producers.map(rp => rp.id).reduce((prev, cur)=>`${prev} ${cur}`, '')}]`)
      remoteUpdated([peer], peer.room!)
    }
    relayPeerToWorker(base)
  })
  handlersForWorker.set('closeProducer', relayWorkerToPeer)

  setRelayHandlers('consumeTransport')
  handlersForPeer.set('consumeTransport', (base, peer) => {
    const {rtpCapabilities, ...msg} = base as MSConsumeTransportMessage
    if (isProducerInOtherRoom(msg.producer, peer)){
      sendMSMessage({...msg, error: `consume for ${msg.producer} failed`} as MSMessage, peer.ws)
      return
    }
    relayPeerToWorker(base)
  })
  setRelayHandlers('resumeConsumer')
  setRelayHandlers('closeConsumer')
  setRelayHandlers('streamingStart')
  handlersForPeer.set('streamingStart', (base, peer) => {
    const msg = base as MSStreamingStartMessage
    if (!Array.isArray(msg.producers) || msg.producers.some(p => isProducerInOtherRoom(p, peer))){
      console.warn(`streamingStart from ${peer.peer} ignored: not producers of its room.`)
      return
    }
    relayPeerToWorker(base)
  })
  setRelayHandlers('streamingStop')

  //  Speech-to-text (bm workspace doc: `stt-translation`). Start/stop are plain relays like
  //  streaming, but the results go the other way: instead of being forwarded to the requesting
  //  peer, they are injected into the room's data channel as messages from the speaker, so every
  //  participant receives them through the same path as any other SPEECH_*/chat message.
  setRelayHandlers('sttStart')
  setRelayHandlers('sttStop')
  handlersForWorker.set('sttResult', (base) => {
    ingestSttResult(base as MSSttResultMessage)
  })
}

