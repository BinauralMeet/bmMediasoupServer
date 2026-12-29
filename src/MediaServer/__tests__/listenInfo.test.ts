import {describe, expect, it} from 'vitest'
import {plainTransportOptions, webRtcListenInfos} from '../listenInfo'

describe('listenInfo', () => {
  it('offers every address over UDP, then over TCP', () => {
    expect(webRtcListenInfos([{ip: '10.0.0.1', announcedIp: null}, {ip: '10.0.0.2', announcedIp: '192.0.2.1'}])).toEqual([
      {protocol: 'udp', ip: '10.0.0.1'}, {protocol: 'udp', ip: '10.0.0.2', announcedAddress: '192.0.2.1'},
      {protocol: 'tcp', ip: '10.0.0.1'}, {protocol: 'tcp', ip: '10.0.0.2', announcedAddress: '192.0.2.1'}])
  })
  it('gives RTCP its own port only when rtcpMux is false', () => {
    const listenIp = {ip: '0.0.0.0', announcedIp: null}
    const info = {protocol: 'udp', ip: '0.0.0.0'}
    expect(plainTransportOptions({listenIp, rtcpMux: true, comedia: false})).toEqual(
      {listenInfo: info, comedia: false, enableBwe: false})
    expect(plainTransportOptions({listenIp: '0.0.0.0', rtcpMux: false}).rtcpListenInfo).toEqual(info)
  })
})
