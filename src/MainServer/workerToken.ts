import crypto from 'crypto'

const digest = (s: string) => crypto.createHash('sha256').update(s).digest()

//  A media server introduces itself with the same config.workerToken as main has.
//  Without one in main's config no media server is accepted.
export function isWorkerTokenValid(expected: unknown, given: unknown){
  if (typeof expected !== 'string' || !expected || typeof given !== 'string'){ return false }

  return crypto.timingSafeEqual(digest(expected), digest(given))
}
