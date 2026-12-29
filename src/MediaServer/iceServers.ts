export interface TurnAccount{
  username?: string
  credential?: string
}

//  The TURN entries handed to clients. The account is the one in coturn's configuration and lives
//  in config.js (`turn`); without it clients connect directly, with no TURN server.
export function iceServers(host: string, account?: TurnAccount){
  if (!account?.username || !account?.credential){ return [] }
  const {username, credential} = account

  return [
    {urls: `turn:${host}`, username, credential},
    {urls: `turns:${host}:443`, username, credential},
  ]
}
