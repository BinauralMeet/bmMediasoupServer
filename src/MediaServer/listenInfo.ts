import * as mediasoup from 'mediasoup'

//  config.js describes addresses as {ip, announcedIp}; mediasoup takes one TransportListenInfo per
//  protocol. Converted here, so the servers' own config.js files stay as they are.
export type ListenIp = string | {ip: string, announcedIp?: string|null}

export interface PlainTransportConfig{
  listenIp: ListenIp
  rtcpMux?: boolean     //  false: RTCP on a port of its own
  comedia?: boolean
}

function listenInfo(protocol: 'udp'|'tcp', listenIp: ListenIp): mediasoup.types.TransportListenInfo{
  const {ip, announcedIp} = typeof listenIp === 'string' ? {ip: listenIp, announcedIp: undefined} : listenIp

  return announcedIp ? {protocol, ip, announcedAddress: announcedIp} : {protocol, ip}
}

//  UDP first: the order is the order of preference in ICE.
export function webRtcListenInfos(listenIps: ListenIp[]){
  return (['udp', 'tcp'] as const).flatMap(protocol => listenIps.map(ip => listenInfo(protocol, ip)))
}

//  For the RTP that goes to ffmpeg on this host: nothing to estimate the bandwidth of.
export function plainTransportOptions(conf: PlainTransportConfig): mediasoup.types.PlainTransportOptions{
  const info = listenInfo('udp', conf.listenIp)

  return {listenInfo: info, ...(conf.rtcpMux === false ? {rtcpListenInfo: info} : {}),
    comedia: !!conf.comedia, enableBwe: false}
}
