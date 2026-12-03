#!/usr/bin/env node
// Tiny stdio<->TCP proxy for the magpie-devin MCP bridge. Devin's `devin acp`
// spawns this as an MCP server's `command`; it holds no state of its own.
// Usage: mcp-stdio-proxy.cjs <port> <token>
//
// On connect the proxy writes the token handshake line ITSELF — the MCP
// client speaking stdio never sees it — then forwards bytes both ways:
// every line on stdin goes to the bridge's loopback TCP port, every line
// the bridge sends back goes to stdout.
'use strict'
const net = require('node:net')

const port = Number(process.argv[2])
const token = process.argv[3]
if (!port || !token) {
  process.stderr.write('mcp-stdio-proxy: usage: mcp-stdio-proxy.cjs <port> <token>\n')
  process.exit(1)
}

const sock = net.connect(port, '127.0.0.1')

sock.on('connect', () => {
  // handshake first, before any client bytes
  sock.write(JSON.stringify({ magpie_bridge_token: token }) + '\n')
  // only start piping stdin once the handshake is on the wire
  process.stdin.on('data', (d) => {
    try {
      sock.write(d)
    } catch {}
  })
  process.stdin.on('end', () => {
    try {
      sock.end()
    } catch {}
  })
})

sock.on('data', (d) => {
  try {
    process.stdout.write(d)
  } catch {}
})
sock.on('close', () => process.exit(0))
sock.on('error', () => process.exit(1))
