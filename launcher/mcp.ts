// `grove mcp`: an MCP server over stdio for local agents (Claude Code and
// the like), which joins the agent to the Grove running on this profile
// (host/agents.ts serves the tools). Grove starts if it isn't running.
//
//   claude mcp add --scope user grove -- grove mcp
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { agentSocket } from '../host/agents.ts'

const connectTo = (path: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = connect(path)
    const onConnect = (): void => {
      socket.off('error', onError)
      resolve(socket)
    }
    const onError = (e: Error): void => {
      socket.off('connect', onConnect)
      reject(e)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })

// start: how to start Grove ({ cmd, args }).
export async function mcpShim(profile: string, start: { cmd: string; args: string[] }): Promise<void> {
  const path = agentSocket(profile)
  let socket = await connectTo(path).catch(() => undefined)
  if (!socket) {
    process.stderr.write('grove mcp: starting Grove\n')
    const child = spawn(start.cmd, start.args, { detached: true, stdio: 'ignore', env: process.env })
    child.on('error', (e: Error) => {
      process.stderr.write(`grove mcp: couldn't start Grove: ${e.message}\n`)
      process.exit(1)
    })
    child.unref()
    for (let i = 0; i < 150 && !socket; i++) {
      await new Promise((r) => setTimeout(r, 200))
      if (process.platform === 'win32' || existsSync(path)) socket = await connectTo(path).catch(() => undefined)
    }
    if (!socket) {
      process.stderr.write(`grove mcp: Grove didn't open ${path}\n`)
      process.exit(1)
    }
  }
  process.stdout.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') process.exit(0)
    process.stderr.write(`grove mcp: ${e.message}\n`)
    process.exit(1)
  })
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  socket.on('close', () => process.exit(0))
  socket.on('error', (e: Error) => {
    process.stderr.write(`grove mcp: ${e.message}\n`)
    process.exit(1)
  })
  process.stdin.on('end', () => socket.end())
  // Until the agent or Grove goes.
  await new Promise<never>(() => {})
}
