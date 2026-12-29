//  Runs main and media as separate processes, laid out like dist/, each with its own config.
import {ChildProcess, spawn} from 'child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import ts from 'typescript'
import {WebSocket} from 'ws'

const repo = path.resolve(__dirname, '..')

export function freePort(){
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const {port} = s.address() as net.AddressInfo
      s.close(() => resolve(port))
    })
  })
}

export async function until<T>(what: string, get: () => T|undefined|false|Promise<T|undefined|false>, ms = 8000){
  const end = Date.now() + ms
  while (Date.now() < end){
    const v = await get()
    if (v){ return v }
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const MEDIA_CODECS = [
  {kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2},
  {kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: {}},
]

//  Servers of a test that failed half-way do not outlive the test run.
const running = new Set<ChildProcess>()
process.on('exit', () => { running.forEach(p => p.kill()) })

export class Server{
  output = ''
  exited: number|null|undefined = undefined
  private constructor(private proc: ChildProcess, private dir: string){
    const add = (d: Buffer) => { this.output += d.toString() }
    proc.stdout!.on('data', add)
    proc.stderr!.on('data', add)
    running.add(proc)
    proc.on('exit', code => { this.exited = code; running.delete(proc) })
  }
  get running(){ return this.exited === undefined }

  static async start(entry: 'main'|'media', config: object, env: Record<string, string> = {}, from = process.env.E2E_SRC || repo){
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bm-e2e-${entry}-`))
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(from, rel), {withFileTypes: true})){
        const p = path.join(rel, e.name)
        if (e.isDirectory()){
          if (e.name !== '__tests__'){ walk(p) }
        }else if (p.endsWith('.ts') && !p.endsWith('.d.ts')){
          const {outputText} = ts.transpileModule(fs.readFileSync(path.join(from, p), 'utf8'), {compilerOptions:
            {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016, esModuleInterop: true}})
          const out = path.join(dir, p.replace(/\.ts$/, '.js'))
          fs.mkdirSync(path.dirname(out), {recursive: true})
          fs.writeFileSync(out, outputText)
        }
      }
    }
    walk('src')
    fs.symlinkSync(path.join(from, 'node_modules'), path.join(dir, 'node_modules'))
    fs.writeFileSync(path.join(dir, 'credentials.json'), '{"client_id":"x","private_key":"x","loginFileID":"x"}')
    fs.writeFileSync(path.join(dir, 'config.js'), `module.exports = ${JSON.stringify({
      websocketTimeout: 60000, workerWebsocketTimeout: 1500, useHttp: true, httpIp: '127.0.0.1',
      googleOAuth2Config: './credentials.json',
      mediasoup: {
        worker: {logLevel: 'warn', logTags: [], rtcMinPort: 45000, rtcMaxPort: 45999},
        router: {mediaCodecs: MEDIA_CODECS},
        webRtcTransport: {listenIps: [{ip: '127.0.0.1', announcedIp: null}], initialAvailableOutgoingBitrate: 800000},
        plainTransport: {listenIp: {ip: '127.0.0.1', announcedIp: null}, rtcpMux: true, comedia: false},
      },
      stt: {backends: []},
      ...config})}`)
    const proc = spawn(process.execPath, ['-r', path.join(repo, 'e2e/googleStub.cjs'), path.join(dir, 'src', `${entry}.js`)],
      {cwd: dir, env: {...process.env, E2E_FAKE_AXIOS: '1', ...env}, stdio: ['ignore', 'pipe', 'pipe']})

    return new Server(proc, dir)
  }
  async stop(){
    if (this.running){
      this.proc.kill('SIGTERM')
      await until('exit', () => !this.running)
    }
    fs.rmSync(this.dir, {recursive: true, force: true})
  }
}

export class Client{
  received: any[] = []
  closed = false
  private sn = 0
  private constructor(public ws: WebSocket){
    ws.on('message', d => { this.received.push(JSON.parse(d.toString())) })
    ws.on('close', () => { this.closed = true })
    ws.on('error', () => {})
  }
  static open(port: number){
    return new Promise<Client>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const c = new Client(ws)
      ws.on('open', () => resolve(c))
      ws.on('error', reject)
    })
  }
  send(msg: any){ this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  next(what: string, pred: (m: any) => boolean){
    return until(what, () => {
      const i = this.received.findIndex(pred)
      return i >= 0 ? this.received.splice(i, 1)[0] : undefined
    })
  }
  request(msg: any){
    const sn = ++this.sn
    this.send({...msg, sn})
    return this.next(`reply to ${msg.type}`, m => m.sn === sn && m.type === msg.type)
  }
  whenClosed(){ return until('close', () => this.closed) }
  close(){ this.ws.terminate() }

  //  The same steps as the client's preEnter() and enter().
  static async connect(port: number, room: string, name: string, email?: string){
    const c = await Client.open(port)
    const pre = await c.request({type: 'preConnect', room})
    const reply = await c.request({type: 'connect', room, peer: name, email, token: email && `token-of:${email}`})
    return {c, login: pre.login as boolean, error: reply.error as string|undefined, peer: reply.peer as string}
  }
  static async enter(port: number, room: string, name: string, email?: string){
    const r = await Client.connect(port, room, name, email)
    if (r.error){ throw new Error(r.error) }
    r.c.send({type: 'join', room, peer: r.peer})
    const {remotes} = await r.c.next('remoteUpdate', m => m.type === 'remoteUpdate')
    return {...r, remotes: remotes as any[]}
  }
  static async data(port: number, connectRoom: string, room: string, peer: string, email?: string){
    const c = await Client.open(port)
    c.send({type: 'dataConnect', room: connectRoom, peer, email, token: email && `token-of:${email}`})
    await until('dataConnect', () => c.closed || c.received.length)
    if (!c.closed){
      c.received = []
      c.send([{t: 'req_all', v: '{}', r: room, p: peer}])
    }
    return c
  }
}
