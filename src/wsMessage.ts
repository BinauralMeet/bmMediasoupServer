import websocket from 'ws'

//  Reads one websocket message that has to be a JSON object (or an array, for the data channel).
//  Anything else is reported and answered with undefined, so one odd message costs only itself.
export function parseMessage<T extends object>(ev: {data: websocket.Data}, from: string): T|undefined{
  try{
    const parsed = JSON.parse(ev.data.toString())
    if (typeof parsed === 'object' && parsed !== null){ return parsed as T }
  }catch{ /* reported below */ }
  console.warn(`Message from ${from} is not a JSON object, ignored.`)

  return undefined
}
