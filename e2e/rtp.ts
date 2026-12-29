//  RTP parameters as a browser would send them; no media flows in these tests.
export const opusProducer = (ssrc: number) => ({
  kind: 'audio', role: 'avatar', paused: false,
  rtpParameters: {
    mid: `${ssrc}`,
    codecs: [{mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: []}],
    headerExtensions: [],
    encodings: [{ssrc}],
    rtcp: {cname: `c${ssrc}`, reducedSize: true},
  },
})
export const dtls = {role: 'client', fingerprints: [{algorithm: 'sha-256',
  value: Array.from({length: 32}, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')}]}
