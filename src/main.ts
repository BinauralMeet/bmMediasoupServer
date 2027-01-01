import websocket from 'ws'
import https from 'https'
import http from 'http'
import fs from 'fs'
import debugModule from 'debug'
import {MSConnectMessage, MSPeerMessage, MSPreConnectMessage} from './MediaServer/MediaMessages'
import {mainServer, sendMSMessage, processPeer, processWorker,
  addConnectListener, addWorkerListener, makeUniqueId,
  relayWaitingRequests} from './MainServer/mainServer'
import {MedServer} from './MainServer/types'
import {addDataListener, checkDataLogin, DataSocket, processData} from './DataServer/dataServer'
import {dataServer} from './DataServer/Stores'
import {addPositionListener} from './PositionServer/positionServer'
import {restApp} from './rest'
import {findRoomLoginInfo, startObserveConfigOnGoogleDrive} from './MainServer/mainLogin'
import {consoleDebug, consoleError, consoleLog} from './MainServer/utils'
import {kickMessageLoop, setMessageProcessor} from './messageLoop'
import {startTranscriptLog} from './DataServer/transcriptLog'
import {parseMessage} from './wsMessage'
import {isWorkerTokenValid} from './MainServer/workerToken'

const err = debugModule('bmMsM:ERROR');
const config = require('../config');



//  workerToken is between the two servers only, so it is not in the messages shared with clients.
type MSWorkerAddMessage = MSPeerMessage & {workerToken?: string}

//--------------------------------------------------
//  First websocket message handler
//  After connection, this handler judge kind of the websocket and add appropriate handlers.
function onFirstMessage(messageData: websocket.MessageEvent){
  const ws = messageData.target
  const msg = parseMessage<MSConnectMessage>(messageData, 'a new connection')
  if (!msg){ ws.close(); return }
  consoleDebug(`PeerMsg ${msg.type} from ${msg.peer}`)

  if(msg.type === 'preConnect'){
    const preConnect = msg as MSPreConnectMessage
    if (typeof preConnect.room !== 'string'){ ws.close(); return }
    // check with google drive json file
    const loginRoom = findRoomLoginInfo(preConnect.room)
    preConnect.login = loginRoom?.emailSuffixes?.length ? true : false
    sendMSMessage(preConnect, ws)
    ws.removeEventListener('message', onFirstMessage)
    addConnectListener(ws)
  }else if (msg.type === 'dataConnect'){
    if (typeof msg.room !== 'string'){ ws.close(); return }
    const room = msg.room
    consoleDebug(`dataConnect checkDataLogin.`)
    checkDataLogin(msg).then(()=>{
      consoleDebug(`dataConnect accepted.`)
      ws.removeEventListener('message', onFirstMessage)
      const ds:DataSocket = {ws, lastReceived:Date.now(), authRoom: room}
      addDataListener(ds)
      consoleDebug(`dataConnect accepted and send msg.`)
      ws.send(JSON.stringify(msg))
    }).catch(() => {
      consoleDebug(`dataConnect rejected.`)
      ws.close()
    })
  }else if (msg.type === 'positionConnect'){
    ws.removeEventListener('message', onFirstMessage)
    addPositionListener(ws, msg.peer)
  }else if (msg.type === 'workerAdd'){
    const {workerToken, ...info} = msg as MSWorkerAddMessage
    if (!isWorkerTokenValid(config.workerToken, workerToken)){
      console.warn(`workerAdd from ${`${msg.peer}`.slice(0, 80)} refused: config.workerToken ` +
        (config.workerToken ? 'differs.' : 'is not set on this server.'))
      ws.close()
      return
    }
    const unique = makeUniqueId(msg.peer, mainServer.workers)
    info.peer = unique
    sendMSMessage(info, ws)
    const {type, peer, ...msg_} = info
    const worker:MedServer = {...msg_, id:unique, ws, stat:{load:0}, pongWait: 0}
    mainServer.workers.set(unique, worker)
    consoleLog(`addWorker ${unique}`)
    ws.removeEventListener('message', onFirstMessage)
    addWorkerListener(worker)
    relayWaitingRequests()
  }else{
    console.warn(`invalid first message ${JSON.stringify(msg).slice(0, 200)} received.`)
  }
}


function main() {
  Object.assign(global, {d:{mainServer, dataServer}})
  // start http(s) server
  consoleLog('starting wss server');
  try {
    //  config.useHttp: for local/dev setups sitting behind a TLS-terminating reverse
    //  proxy that only speaks plain HTTP to the backend (e.g. this sandbox's aigw
    //  proxy). Not used for real deploys, which terminate TLS here.
    const useHttp = !!config.useHttp
    const server = useHttp ? http.createServer() : https.createServer({
      cert: fs.readFileSync(config.sslCrt),
      key: fs.readFileSync(config.sslKey),
    });
    server.on('error', (e:any) => {
      consoleError(`${useHttp ? 'http' : 'https'} server error,`, e.message);
    });

    const wss = new websocket.Server({server})
    server.on('request', (req, res) =>{
      //console.log(`request: ${JSON.stringify(req.headers)}`)
      restApp(req, res)
    })
    wss.on('connection', ws => {
      consoleDebug(`onConnection() `)
      //  ws closes the socket itself after an error; without a listener the error would be thrown.
      ws.on('error', e => { consoleLog(`websocket error: ${e.message}`) })
      ws.addEventListener('message', onFirstMessage)
    })

    return new Promise<void>((resolve) => {
      server.listen(config.httpPort, config.httpIp, () => {
        consoleLog(`server is running and listening on ` +
                    `${useHttp ? 'http' : 'https'}://${config.httpIp}:${config.httpPort}`);
        //  Handle queued messages as they arrive (messageLoop.ts): data first, then workers, then peers.
        setMessageProcessor(() => processData() || processWorker() || processPeer())
        kickMessageLoop()
        if (!config.workerToken){
          consoleError('config.workerToken is not set: no media server can register.')
        }
        startTranscriptLog(id => dataServer.rooms.rooms.get(id))

        if (config.googleOAuth2Config){
          startObserveConfigOnGoogleDrive()   //  Load and observe auth related config file on google drive
        }

        resolve();
      });
    })
  } catch (e :any) {
    if (e.code === 'ENOENT') {
      consoleError('no certificates found (check config.js)');
      consoleError('  could not start https server ... trying http');
    } else {
      err('could not start https server', e);
    }
  }
}

main()
