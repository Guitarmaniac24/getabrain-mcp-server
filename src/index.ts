#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createClient } from './client'
import { createServer } from './server'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

// `npx -y @getabrain/mcp-server@latest login`: connect this project through the person's own browser (OAuth 2.1 with
// PKCE and a loopback redirect). They sign up or log in and press Allow; a revocable key lands in ./.env, never printed.
const WAIT_MS = 600_000

function openBrowser(url: string): void {
  const custom = process.env.BROWSER // 'none' = just print the link; a .js file runs under node; anything else is a command
  if (custom === 'none') return
  const win = process.platform === 'win32'
  const [cmd, args] = custom
    ? /\.[cm]?js$/.test(custom) ? [process.execPath, [custom, url]] : [custom, [url]]
    : win ? ['cmd', ['/c', 'start', '""', url.replaceAll('&', '^&')]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]]
  spawn(cmd, args, { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: !custom }).on('error', () => {})
}

// Keeps every other line of the file; replaces only our two names.
function saveKey(key: string, secret: string): void {
  const old = existsSync('.env') ? readFileSync('.env', 'utf8') : ''
  const kept = old.split('\n').filter((l) => !/^GETABRAIN_API_(KEY|SECRET)=/.test(l)).join('\n').trimEnd()
  writeFileSync('.env', `${kept ? `${kept}\n` : ''}GETABRAIN_API_KEY=${key}\nGETABRAIN_API_SECRET=${secret}\n`)
  const ignore = existsSync('.gitignore') ? readFileSync('.gitignore', 'utf8') : ''
  if (!/^\/?\.env\*?\s*$/m.test(ignore)) writeFileSync('.gitignore', `${ignore && !ignore.endsWith('\n') ? `${ignore}\n` : ignore}.env\n`)
}

async function login(): Promise<void> {
  const origin = new URL(process.env.GETABRAIN_BASE_URL || 'https://www.getabrain.ai').origin
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  const server = createHttpServer()
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cb`
  const post = async (path: string, body: string | URLSearchParams, headers?: Record<string, string>) =>
    (await fetch(origin + path, { method: 'POST', body, headers })).json() as Promise<Record<string, string>>

  const client = await post('/api/oauth/register', JSON.stringify({ client_name: 'My agent', redirect_uris: [redirect] }), { 'Content-Type': 'application/json' })
  if (!client.client_id) throw new Error(`could not register: ${client.error ?? 'no client id'}`)
  const code_challenge = createHash('sha256').update(verifier).digest('base64url')
  const url = `${origin}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge, code_challenge_method: 'S256', state, mode: 'test' })}`
  console.log(`Approve in your browser: ${url}`)
  openBrowser(url)

  const code = await new Promise<string>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('timed out after 10 minutes')), WAIT_MS)
    server.on('request', (req, res) => {
      const u = new URL(req.url ?? '/', redirect)
      if (u.pathname !== '/cb' || u.searchParams.get('state') !== state) return void res.writeHead(404).end()
      const got = u.searchParams.get('code')
      clearTimeout(timer)
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' }).end(got ? 'Connected. Go back to your agent.' : 'Not approved. Nothing was connected.', () => (got ? ok(got) : fail(new Error('not approved'))))
    })
  }).finally(() => server.close())

  const token = await post('/api/oauth/token', new URLSearchParams({ grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier }))
  if (!token.access_token) throw new Error(`token exchange failed: ${token.error ?? 'no token'}`)
  const [key, secret] = token.access_token.split('.')
  saveKey(key, secret)
  console.log('Connected. Key saved to .env (not shown). A new account must click the verification link in its email before the $5 test credit works.')
}

async function main(): Promise<void> {
  if (process.argv[2] === 'login') return login()
  const client = createClient()
  const server = createServer(client)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  // Server now runs over stdio until the transport closes.
}

main().catch((e) => {
  console.error(`getabrain-mcp failed to start: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
