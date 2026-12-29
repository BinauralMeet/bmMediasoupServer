//  Preloaded (node -r) into the server under test: Google's APIs answered locally, so that the
//  tests need neither an account nor the network. A token 'token-of:<email>' belongs to <email>.
const Module = require('module')
const {Readable} = require('stream')

const googleapis = {
  google: {
    auth: {JWT: class { async authorize(){ return {} } }},
    drive: () => ({files: {
      get: async () => ({data: Readable.from([process.env.E2E_LOGIN_INFO || '{"rooms":[]}'])}),
      update: async () => ({}),
      create: async () => ({data: {id: 'uploaded'}}),
    }}),
  },
}
const axiosGet = async (_url, opt) => {
  const token = `${opt?.headers?.Authorization ?? ''}`.replace('Bearer ', '')
  if (!token.startsWith('token-of:')){ throw new Error('401') }
  return {data: {email: token.slice('token-of:'.length)}}
}
const load = Module._load
Module._load = function(request, ...rest){
  if (request === 'googleapis'){ return googleapis }
  if (request === 'axios' && process.env.E2E_FAKE_AXIOS){ return {get: axiosGet} }
  return load.call(this, request, ...rest)
}
