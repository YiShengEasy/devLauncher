import { check } from './messages.mjs'

// ICE destinations are deployment constants, not addresses supplied by a client.
// Numeric plain TURN also works on networks with synthetic DNS responses.
export const relayIP = '192.0.2.10'
export const relayPort = port => Number.isInteger(port) && port >= 49160 && port <= 49259
const urls = [
  'turn:' + relayIP + ':3478?transport=udp',
  'turn:' + relayIP + ':3478?transport=tcp',
  'turns:turn.example.invalid:5349?transport=tcp',
]
export function iceLease(value) {
  const { expiresAt, username, credential } = value ?? {}
  check(Number.isSafeInteger(expiresAt) && expiresAt > Date.now() + 15000 &&
    expiresAt <= Date.now() + 310000 && typeof username === 'string' &&
    /^\d{10}:[0-9a-f]{32}$/.test(username) && Number(username.split(':')[0]) * 1000 === expiresAt &&
    typeof credential === 'string' && /^[A-Za-z0-9+/]{27}=$/.test(credential), '中继凭据不可用', 503)
  return { ice: { urls, username, credential }, expiresAt }
}
