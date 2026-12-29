import {describe, it} from 'vitest'
import {Server} from './harness'
import {audioExchange, pair, registered, workerToken} from './pair'

//  E2E_OLD_SRC=<a checkout of the version in production>: servers are updated one at a time.
describe.skipIf(!process.env.E2E_OLD_SRC)('together with the previous version', () => {
  it('works with an updated media server and a main not updated yet', async () => {
    const p = await pair({}, {main: process.env.E2E_OLD_SRC})
    await registered(p)
    const {a, b} = await audioExchange(p.port)
    a.c.close(); b.c.close()
    await p.stop()
  })
  it('connects again by itself once main has been restarted', async () => {
    const p = await pair({}, {main: process.env.E2E_OLD_SRC})
    await registered(p)
    await p.main.stop()
    const main = await Server.start('main', {httpPort: p.port, workerToken})
    await registered({main})
    const {a, b} = await audioExchange(p.port)
    a.c.close(); b.c.close()
    await Promise.all([main.stop(), p.media.stop()])
  }, 20000)
})
