#!/usr/bin/env node
// Tiny stdio<->TCP proxy. Devin's `devin acp` spawns this as an MCP server's
// `command`; it has no state of its own and does no JSON parsing — every
// line on stdin goes to the bridge's loopback TCP port, every line the
// bridge sends back goes to stdout. The port is passed as argv[2].
'use strict'
const net = require('node:net')
const port = Number(process.argv[2])
if (!port) {
  process.stderr.write('mcp-stdio-proxy: missing port argument\n')
  process.exit(1)
}
const sock = net.connect(port, '127.0.0.1')
process.stdin.on('data', (d) => {
  try {
    sock.write(d)
  } catch {}
})
sock.on('data', (d) => {
  try {
    process.stdout.write(d)
  } catch {}
})
sock.on('close', () => process.exit(0))
sock.on('error', () => process.exit(1))
process.stdin.on('end', () => {
  try {
    sock.end()
  } catch {}
})
