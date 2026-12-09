/**
 * dsh-sessions — MCP server that lets another agent platform drive real DeepSeek Harness sessions.
 *
 * Why: an agent running outside DSH (a task router, a chat bot) needs to search the operator's
 * sessions, open new ones and post messages into them, and the human must see those sessions in
 * the DSH Web GUI as ordinary conversations they can continue themselves. Editing session files
 * directly would bypass conflict checks, projections and persistence, so this plugin talks to the
 * live `dsh web` process over its Remote API instead, authenticated the way a client is: the
 * per-process launch token is exchanged for an operator cookie on `/connect`.
 *
 * The plugin runs inside the Host process but is deliberately not an in-process caller of the
 * session services: the Remote API is the stable surface, and a deployment that serves it behind
 * HTTPS works unchanged. Every environment fact (API address, session directory, default working
 * directory, permission preset, the unit whose journal holds the launch token) comes from the
 * plugin Config, so the package carries only public defaults and environment variable names.
 *
 * Routes: `POST <mount>` speaks MCP over HTTP (`initialize`, `tools/list`, `tools/call`, `ping`);
 * `GET <mount>` answers a small JSON card for a human. When `authTokenEnv` resolves to a non-empty
 * value, every request must carry it in `authHeader`; leaving it empty opens the route, which is
 * only fit for a loopback mount behind a private front.
 *
 * @module dsh-sessions
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'

/** Default mount: a Host plugin route, distinct from the API carrier under `/api`. */
const DEFAULT_MOUNT = '/plugin/dsh-sessions/mcp'
/** Default header carrying the bridge token. */
const DEFAULT_AUTH_HEADER = 'X-Auth-Token'
/** Default permission preset for sessions this bridge creates. */
const DEFAULT_PERMISSIONS = 'workspace-write'
/** Session ids are minted here; the controller adopts an explicit id for a new session. */
const SESSION_ID_PREFIX = 'session-'
/** Hard ceiling for `wait_seconds`, below the usual 30 s client timeout for one tool call. */
const MAX_WAIT_S = 25
/** Longest transcript or tool answer carried in one MCP result. */
const MAX_TEXT_CHARS = 20_000
/** How many sessions one content search may inspect. */
const MAX_SEARCH_SESSIONS = 200
/** Parallel log readers while searching. */
const SEARCH_CONCURRENCY = 8
/** MCP protocol revision answered to clients that pin none. */
const MCP_PROTOCOL = '2025-06-18'
/** Largest MCP request body accepted, bytes. */
const MAX_BODY_BYTES = 4 * 1024 * 1024
/** Attempts to read a fresh session summary after a write before returning what is there. */
const SETTLE_ATTEMPTS = 8
/** Pause between summary reads, ms. */
const SETTLE_DELAY_MS = 350
/** Session names every bridge mints; also the file-name prefix the store uses. */
const LOG_FILE = 'session.v4.jsonl.zstd'

export const name = 'dsh-sessions'

/** Only the HTTP route is required; everything else is a Config field. */
export const inject = ['webServer']

const decompress = promisify(zstdDecompress)
const run = promisify(execFile)

/**
 * Mount the MCP route.
 * @param ctx - plugin context.
 * @param config - plugin row from `cordis.patch.yml`; every field is optional.
 */
export function apply(ctx, config = {}) {
  const settings = normalize(config)
  const bridge = createBridge(settings)
  const mount = settings.mount

  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: mount,
    handler: async (request, response) => {
      const rejection = authorize(request, settings)
      if (rejection !== undefined) {
        respond(response, 401, { error: rejection })
        return
      }
      if (request.method === 'GET') {
        respond(response, 200, card(settings))
        return
      }
      if (request.method !== 'POST') {
        respond(response, 405, { error: 'method not allowed' }, { allow: 'GET, POST' })
        return
      }
      let message
      try {
        message = JSON.parse(await body(request))
      } catch (error) {
        respond(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: messageOf(error) } })
        return
      }
      const reply = await handle(bridge, settings, message)
      if (reply === undefined) {
        response.writeHead(202).end()
        return
      }
      respond(response, 200, reply)
    },
  })
  ctx.effect(() => () => dispose(), 'dsh-sessions: MCP route')
}

/**
 * Fill every unset Config field with its default.
 * @param config - raw plugin row.
 * @returns the complete settings object.
 */
function normalize(config) {
  const sessionsDir = nonEmpty(config.sessionsDir) ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')
  return {
    mount: normalizeMount(nonEmpty(config.mount) ?? DEFAULT_MOUNT),
    apiUrl: stripTrailingSlash(nonEmpty(config.apiUrl) ?? `http://127.0.0.1:${process.env.DSH_WEB_PORT ?? '3080'}`),
    launchTokenEnv: nonEmpty(config.launchTokenEnv) ?? 'DSH_WEB_TOKEN',
    journalUnit: nonEmpty(config.journalUnit) ?? 'dsh-web',
    sessionsDir,
    defaultCwd: nonEmpty(config.defaultCwd) ?? (nonEmpty(process.env.DSH_DEFAULT_CWD) ?? process.cwd()),
    defaultPermissions: nonEmpty(config.defaultPermissions) ?? DEFAULT_PERMISSIONS,
    waitSeconds: clampInt(config.waitSeconds, 0, MAX_WAIT_S, 0),
    timeZone: nonEmpty(config.timeZone) ?? 'UTC',
    authHeader: nonEmpty(config.authHeader) ?? DEFAULT_AUTH_HEADER,
    authTokenEnv: nonEmpty(config.authTokenEnv) ?? 'DSH_SESSIONS_TOKEN',
    rpcTimeoutMs: clampInt(config.rpcTimeoutMs, 1_000, 600_000, 120_000),
  }
}

/**
 * Accept only absolute, slash-rooted mount paths.
 * @param value - requested mount.
 * @returns the mount without a trailing slash.
 */
function normalizeMount(value) {
  const mounted = value.startsWith('/') ? value : `/${value}`
  return mounted.length > 1 ? mounted.replace(/\/+$/, '') : mounted
}

/**
 * @param message - failure or arbitrary value.
 * @returns a one-line description.
 */
function messageOf(message) {
  return message instanceof Error ? message.message : String(message)
}

/**
 * @param value - candidate string.
 * @returns the trimmed value, or undefined when blank or not a string.
 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * @param value - number or numeric string.
 * @param min - inclusive lower bound.
 * @param max - inclusive upper bound.
 * @param fallback - value for anything unparsable.
 * @returns a whole number inside the bounds.
 */
function clampInt(value, min, max, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

/**
 * @param value - URL text.
 * @returns the same address without trailing slashes.
 */
function stripTrailingSlash(value) {
  return value.replace(/\/+$/, '')
}

/**
 * Enforce the optional shared token.
 * @param request - incoming HTTP request.
 * @param settings - plugin settings.
 * @returns a rejection message, or undefined when the request may proceed.
 */
function authorize(request, settings) {
  const token = nonEmpty(process.env[settings.authTokenEnv])
  if (token === undefined) return undefined
  const supplied = request.headers[settings.authHeader.toLowerCase()]
  const text = Array.isArray(supplied) ? supplied[0] : supplied
  return text === token ? undefined : 'unauthorized'
}

/**
 * Read the request body with a size ceiling.
 * @param request - incoming HTTP request.
 * @returns the body text.
 */
async function body(request) {
  const chunks = []
  let received = 0
  for await (const chunk of request) {
    received += chunk.length
    if (received > MAX_BODY_BYTES) throw new RangeError('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Write a JSON answer.
 * @param response - server response.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 * @param headers - extra headers.
 */
function respond(response, status, payload, headers = {}) {
  const text = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  })
  response.end(text)
}

/**
 * Answer the human-facing GET card: what this endpoint is and which tools it carries.
 * @param settings - plugin settings.
 * @returns the JSON card.
 */
function card(settings) {
  return {
    plugin: 'dsh-sessions',
    description: 'MCP bridge to live DeepSeek Harness sessions: search, create and write.',
    transport: 'MCP over HTTP (POST this URL as JSON-RPC 2.0)',
    auth: settings.authHeader,
    authConfigured: nonEmpty(process.env[settings.authTokenEnv]) !== undefined,
    tools: TOOLS.map((tool) => tool.name),
  }
}

// ---------------------------------------------------------------------------
// Remote API client for the live `dsh web` process.

/**
 * One bridge instance: cookie cache, launch token cache and log lookups.
 * @param settings - plugin settings.
 * @returns the operations the MCP methods call.
 */
function createBridge(settings) {
  /** Operator cookie from `/connect`, or undefined before the first exchange. */
  let cookie
  /** Launch token from Config's environment or the service journal. */
  let launchToken

  /**
   * Read the launch token named by Config, else the last one the unit printed to its journal.
   * @returns the token, or undefined when neither source has one.
   */
  async function readLaunchToken() {
    const configured = nonEmpty(process.env[settings.launchTokenEnv])
    if (configured !== undefined) return configured
    if (launchToken !== undefined) return launchToken
    try {
      const { stdout } = await run(
        'journalctl',
        ['-u', settings.journalUnit, '--no-pager', '-o', 'cat'],
        { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
      )
      const matches = stdout.match(/token=([A-Za-z0-9_-]{20,})/g)
      launchToken = matches === null ? undefined : matches[matches.length - 1].slice('token='.length)
    } catch {
      launchToken = undefined
    }
    return launchToken
  }

  /**
   * Exchange the launch token for an operator cookie, cached until shortly before expiry.
   * @param force - ignore the cache, e.g. after a 401.
   * @returns the cookie value.
   */
  async function ensureCookie(force = false) {
    if (!force && cookie !== undefined && cookie.expiresAt > Date.now() + 60_000) return cookie.value
    const token = await readLaunchToken()
    if (token === undefined) throw new Error(`no launch token: set ${settings.launchTokenEnv} or run the unit once`)
    const answer = await fetch(`${settings.apiUrl}/connect?token=${encodeURIComponent(token)}&interactions=none`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    if (answer.status !== 302) throw new Error(`/connect answered ${answer.status}`)
    const header = answer.headers.get('set-cookie')
    if (header === null) throw new Error('/connect returned no cookie')
    const value = header.split(';', 1)[0]
    const expires = /Expires=([^;]+)/.exec(header)
    const expiresAt = expires === null ? Date.now() + 3_600_000 : Date.parse(expires[1])
    cookie = { value, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 3_600_000 }
    return cookie.value
  }

  /**
   * Call one Remote method on the live process.
   * @param method - `<namespace>/<method>`, e.g. `session/create`.
   * @param args - named wire arguments.
   * @param retry - exchange the cookie again on a 401; internal.
   * @returns the method value.
   */
  async function call(method, args, retry = true) {
    const current = await ensureCookie()
    const envelope = JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method,
      payload: { args },
    })
    const answer = await fetch(`${settings.apiUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: current },
      body: envelope,
      signal: AbortSignal.timeout(settings.rpcTimeoutMs),
    })
    if (answer.status === 401 && retry) {
      await ensureCookie(true)
      return call(method, args, false)
    }
    if (answer.status !== 200) throw new Error(`${method}: HTTP ${answer.status}`)
    const envelopeReply = await answer.json()
    const result = envelopeReply?.result
    if (result === undefined) throw new Error(`${method}: empty response envelope`)
    if (result.ok !== true) {
      const failure = result.error ?? {}
      const error = new Error(`${failure.code ?? 'error'}: ${failure.message ?? 'call failed'}`)
      error.code = failure.code
      throw error
    }
    return result.value
  }

  /**
   * Summarize every session the live process knows.
   * @returns session summaries, newest first.
   */
  async function allSessions() {
    const value = await call('session/list', { _request: {} })
    return Array.isArray(value?.items) ? value.items : []
  }

  /**
   * Drop sessions whose journal is gone: the live process keeps a removed session in its memory
   * for a while, and a bridge that lists it would invite writes into a session nobody can open.
   * @param sessions - raw session summaries.
   * @returns summaries with an existing journal.
   */
  async function livingSessions(sessions) {
    const living = []
    for (const session of sessions) {
      if (await logPath(session) !== undefined) living.push(session)
    }
    return living
  }

  /**
   * Locate a session's journal.
   * @param session - raw session summary.
   * @returns the journal path, or undefined when the file is gone.
   */
  async function logPath(session) {
    const cwd = session.cwd ?? session.projections?.values?.workingDirectory
    const directory = join(settings.sessionsDir, slugOf(cwd), session.sessionId, LOG_FILE)
    try {
      const file = await readFile(directory, { encoding: null, flag: 'r' })
      return file.length > 0 ? directory : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Read and parse a session journal.
   * @param session - raw session summary.
   * @returns parsed records, or undefined when the journal cannot be read.
   */
  async function readLog(session) {
    const file = await logPath(session)
    if (file === undefined) return undefined
    try {
      const text = (await decompress(await readFile(file))).toString('utf8')
      const records = []
      for (const line of text.split('\n')) {
        if (line !== '') {
          try {
            records.push(JSON.parse(line))
          } catch {
            // A torn last line is expected while a session is being written.
          }
        }
      }
      return records
    } catch {
      return undefined
    }
  }

  /**
   * Read one session summary by id.
   * @param sessionId - session id.
   * @returns the described summary, or undefined.
   */
  async function sessionState(sessionId) {
    const sessions = await allSessions()
    const found = sessions.find((session) => session.sessionId === sessionId)
    return found === undefined ? undefined : describe(found)
  }

  /**
   * Wait for a freshly accepted prompt to start and finish.
   * @param sessionId - session id.
   * @param seconds - budget, capped at the configured maximum.
   * @param before - summary read right after the prompt was accepted.
   * @returns the last summary observed.
   */
  async function waitForTurn(sessionId, seconds, before) {
    const budget = Math.min(MAX_WAIT_S, clampInt(seconds, 0, MAX_WAIT_S, settings.waitSeconds))
    const deadline = Date.now() + budget * 1_000
    let seen = false
    let state = await sessionState(sessionId)
    while (Date.now() < deadline) {
      const shifted = state !== undefined && before !== undefined &&
        (state.running || state.updatedAt > before.updatedAt || state.title !== before.title)
      if (shifted) seen = true
      if (seen && state !== undefined && !state.running) break
      if (!seen && Date.now() > deadline - 2_000) break
      await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS))
      state = await sessionState(sessionId)
    }
    return state
  }

  /**
   * Read a summary that has settled after a write, so a title or permission applied a moment
   * ago is not reported as missing.
   * @param sessionId - session id.
   * @returns the last summary observed.
   */
  async function settle(sessionId) {
    let state = await sessionState(sessionId)
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
      if (state !== undefined && state.title !== UNTITLED && !state.running) return state
      await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS))
      state = await sessionState(sessionId)
    }
    return state
  }

  /**
   * Post one prompt as the operator.
   * @param sessionId - target session.
   * @param text - message text.
   * @param mode - `queue` or `steer`.
   */
  async function prompt(sessionId, text, mode) {
    const value = await call('session/prompt', {
      request: {
        requestId: randomUUID(),
        sessionId,
        mode: mode === 'steer' ? 'steer' : 'queue',
        content: [{ type: 'text', text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    })
    if (value?.accepted !== true) throw new Error('prompt was not accepted')
  }

  /**
   * Run one slash command in a session.
   * @param sessionId - target session.
   * @param line - complete slash-command line.
   * @returns the command's report text.
   */
  async function command(sessionId, line) {
    const value = await call('commands/execute', { agentId: sessionId, line, submittedAttachments: [] })
    if (value === undefined) throw new Error(`command "${line}" did not resolve`)
    if (value.result?.kind === 'error') throw new Error(value.result.text ?? 'command failed')
    return value.result?.text ?? ''
  }

  /**
   * Create a session, apply its settings, then post the first message.
   * @param input - request fields.
   * @returns the new session id and its settled summary.
   */
  async function create(input) {
    const sessionId = `${SESSION_ID_PREFIX}${randomUUID()}`
    await call('session/create', { request: { sessionId, cwd: input.cwd } })
    if (input.permissions !== '') {
      try {
        await command(sessionId, `/permission ${input.permissions}`)
      } catch (error) {
        console.warn(`dsh-sessions: permission preset not applied: ${messageOf(error)}`)
      }
    }
    if (input.title !== '') {
      try {
        await call('session/rename', { request: { sessionId, title: input.title } })
      } catch (error) {
        console.warn(`dsh-sessions: rename failed: ${messageOf(error)}`)
      }
    }
    if (input.model !== '') {
      const [provider, model] = input.model.split('/', 2)
      if (provider !== undefined && model !== undefined) {
        try {
          await call('session/selectModel', { request: { sessionId, provider, model } })
        } catch (error) {
          console.warn(`dsh-sessions: model not selected: ${messageOf(error)}`)
        }
      }
    }
    await prompt(sessionId, input.message, 'queue')
    const before = await sessionState(sessionId)
    const state = input.waitSeconds > 0
      ? await waitForTurn(sessionId, input.waitSeconds, before)
      : await settle(sessionId)
    return { sessionId, state: state ?? (await sessionState(sessionId)) }
  }

  /**
   * Find sessions by title, then by message text across their journals.
   * @param query - text to find, case-insensitive.
   * @param limit - result ceiling.
   * @param titlesOnly - skip the journal scan.
   * @returns matching summaries with a snippet.
   */
  async function search(query, limit, titlesOnly) {
    const needle = query.toLowerCase().trim()
    if (needle === '') throw new Error('query is required')
    const sessions = await livingSessions(await allSessions())
    const hits = []
    const byTitle = sessions.filter((session) => describe(session).title.toLowerCase().includes(needle))
    for (const session of byTitle) {
      const summary = describe(session)
      hits.push({ ...summary, match: 'title', snippet: summary.title })
    }
    if (!titlesOnly) {
      const rest = sessions.filter((session) => !byTitle.includes(session)).slice(0, MAX_SEARCH_SESSIONS)
      for (let start = 0; start < rest.length && hits.length < limit; start += SEARCH_CONCURRENCY) {
        const batch = rest.slice(start, start + SEARCH_CONCURRENCY)
        const found = await Promise.all(batch.map(async (session) => {
          const records = await readLog(session)
          if (records === undefined) return undefined
          const messages = messagesOf(records)
          const hit = messages.find((message) => message.text.toLowerCase().includes(needle))
          if (hit === undefined) return undefined
          const at = hit.text.toLowerCase().indexOf(needle)
          const snippet = `${at > 160 ? '…' : ''}${hit.text.slice(Math.max(0, at - 160), at + 260).replace(/\s+/g, ' ')}…`
          return { ...describe(session), match: hit.role, snippet }
        }))
        for (const hit of found) if (hit !== undefined) hits.push(hit)
      }
    }
    return hits.slice(0, Math.min(50, Math.max(1, limit)))
  }

  /**
   * Read the last messages of a session.
   * @param sessionId - session id.
   * @param limit - message ceiling.
   * @returns the summary and the messages.
   */
  async function read(sessionId, limit) {
    const sessions = await allSessions()
    const session = sessions.find((candidate) => candidate.sessionId === sessionId)
    if (session === undefined) throw new Error(`no session ${sessionId}`)
    const records = await readLog(session)
    if (records === undefined) throw new Error(`session ${sessionId} has no readable journal`)
    return { state: describe(session), messages: messagesOf(records).slice(-Math.min(100, Math.max(1, limit))) }
  }

  return {
    call,
    allSessions,
    livingSessions,
    sessionState,
    settle,
    waitForTurn,
    prompt,
    create,
    search,
    read,
  }
}

/** Title reported before the live process has titled a session. */
const UNTITLED = '(untitled)'

/**
 * Explain one raw session summary for tool output.
 * @param session - raw summary from `session/list`.
 * @returns plain fields the tools print.
 */
function describe(session) {
  // A summary that already went through describe() is returned as is: tools chain it.
  if (session !== undefined && typeof session?.title === 'string' && typeof session?.updatedAt === 'number') return session
  const values = session?.projections?.values ?? {}
  const model = values.modelSelection?.next
  return {
    sessionId: session.sessionId,
    title: typeof values.title === 'string' && values.title !== '' ? values.title : UNTITLED,
    cwd: values.workingDirectory ?? session.cwd ?? '',
    running: Boolean(session.running),
    updatedAt: session.updatedAt ?? 0,
    model: model === undefined || model === null ? '' : `${model.provider}/${model.model}`,
    permissions: values.permissions?.currentValue ?? '',
  }
}

/**
 * Directory name the session store gives one working directory: separators and dots become
 * dashes and the result is wrapped in a dash pair, so `/srv/app.v2` lives under
 * `--srv-app-v2--` and the root directory `/` under `----`.
 * @param cwd - session working directory.
 * @returns the slug, or an empty slug when the directory is unknown.
 */
function slugOf(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return ''
  const body = cwd.replace(/[/.]/g, '-').replace(/^-+|-+$/g, '')
  return `--${body}--`
}

/**
 * Keep the conversation a human wrote and the agent answered, without harness preambles.
 * @param records - parsed journal lines.
 * @returns ordered messages with role, time and text.
 */
function messagesOf(records) {
  const messages = []
  for (const record of records) {
    if (record.type === 'user/message') {
      const text = textOf(record.data?.content)
      if (text.trim() === '' || isPreamble(text)) continue
      messages.push({ role: 'user', time: record.time, text })
    } else if (record.type === 'assistant/message') {
      const text = textOf(record.data?.message?.content)
      if (text.trim() !== '') messages.push({ role: 'assistant', time: record.time, text })
    }
  }
  return messages
}

/**
 * @param content - message content blocks.
 * @returns the text blocks joined.
 */
function textOf(content) {
  return Array.isArray(content)
    ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
    : ''
}

/**
 * Harness bookkeeping is persisted as user messages; it must never look like the operator wrote it.
 * @param text - message text.
 * @returns whether the text is a harness preamble.
 */
function isPreamble(text) {
  const trimmed = text.trim()
  return /^<system-reminder>/.test(trimmed) ||
    /^Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\./.test(trimmed) ||
    /^Time sampled while preparing turn \d+, step \d+:/.test(trimmed) ||
    /^Your parent agent id is\b/.test(trimmed)
}

/**
 * @param value - text.
 * @param limit - character ceiling.
 * @returns the text, cut with a note when longer.
 */
function clip(value, limit = MAX_TEXT_CHARS) {
  const text = String(value)
  return text.length > limit ? `${text.slice(0, limit)}\n… (${text.length} characters total)` : text
}

/**
 * @param millis - epoch milliseconds.
 * @returns a readable time, or `?` when unknown.
 */
function timeOf(settings, millis) {
  if (typeof millis !== 'number' || millis <= 0) return '?'
  try {
    return new Date(millis).toLocaleString('en-GB', { timeZone: settings.timeZone, hour12: false })
  } catch {
    return new Date(millis).toISOString()
  }
}

/**
 * One session as tools print it.
 * @param session - described session.
 * @param extra - optional suffix per line.
 * @returns the multi-line card.
 */
function renderSession(settings, session, extra = '') {
  return [
    session.sessionId,
    `  ${session.title}${extra}`,
    `  ${session.running ? 'running' : 'idle'} | ${timeOf(settings, session.updatedAt)} | ${session.cwd || '?'}` +
      (session.permissions === '' ? '' : ` | ${session.permissions}`),
  ].join('\n')
}

/**
 * @param messages - conversation messages.
 * @returns the transcript block for a tool result.
 */
function renderMessages(settings, messages) {
  if (messages.length === 0) return '(no messages)'
  return messages
    .map((message) => {
      const who = message.role === 'user' ? 'operator' : message.role === 'assistant' ? 'DSH agent' : message.role
      return `[${timeOf(settings, message.time)}] ${who}:\n${clip(message.text.trim())}`
    })
    .join('\n\n')
}

/**
 * @param session - described session.
 * @returns the one-line state.
 */
function renderState(settings, session) {
  if (session === undefined) return 'state unknown'
  return `${session.title} | ${session.running ? 'running' : 'idle'} | ${session.cwd || '?'}` +
    (session.permissions === '' ? '' : ` | ${session.permissions}`)
}

/** MCP tool catalog. Descriptions are what another agent reads before choosing a tool. */
const TOOLS = [
  {
    name: 'list_sessions',
    description:
      'Recent DeepSeek Harness sessions, newest first: id, title, running state, time, working directory, ' +
      'permission preset. These are the sessions the operator sees in the DSH Web GUI.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'How many sessions, default 20.' } },
    },
  },
  {
    name: 'search_sessions',
    description:
      'Find sessions by title or by message text, scanning the journals on disk. Returns the session id ' +
      'and a snippet; read further with read_session or post with send_message.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to find: a topic or a key phrase.' },
        limit: { type: 'number', description: 'Result ceiling, default 10.' },
        titles_only: { type: 'boolean', description: 'Skip the message scan and match titles only.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_session',
    description:
      'Open a new DSH session and post the first message as the operator. The session appears in the ' +
      'DSH Web GUI as an ordinary conversation the operator can continue. Returns the session id, title ' +
      'and state. The agent answer arrives later: read it with read_session, or wait with wait_seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'First message: the task for the DSH agent.' },
        title: { type: 'string', description: 'Session title; the first message titles the session when omitted.' },
        cwd: { type: 'string', description: 'Working directory, the plugin default when omitted.' },
        permissions: {
          type: 'string',
          description: 'Permission preset: workspace-write, danger-full-access, read-only, auto. Plugin default when omitted.',
        },
        model: { type: 'string', description: 'Model as provider/model (optional).' },
        wait_seconds: { type: 'number', description: 'How long to wait for the agent, at most 25; 0 returns a receipt.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'send_message',
    description:
      'Post a message into an existing DSH session as the operator, exactly as they would type it in the ' +
      'DSH Web GUI. queue keeps it for the next turn; steer injects it into the running turn.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session id from list_sessions or search_sessions.' },
        message: { type: 'string', description: 'Message text.' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue by default.' },
        wait_seconds: { type: 'number', description: 'How long to wait for the turn, at most 25; 0 returns a receipt.' },
      },
      required: ['session_id', 'message'],
    },
  },
  {
    name: 'read_session',
    description: 'Read the last messages of a DSH session: the operator messages, the agent answers and the state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session id.' },
        limit: { type: 'number', description: 'How many last messages, default 20.' },
      },
      required: ['session_id'],
    },
  },
]

/**
 * Dispatch one MCP method.
 * @param bridge - bridge operations.
 * @param settings - plugin settings.
 * @param message - decoded JSON-RPC message.
 * @returns the JSON-RPC answer, or undefined for a notification.
 */
async function handle(bridge, settings, message) {
  if (message === null || typeof message !== 'object') {
    return failure(null, -32600, 'invalid request')
  }
  const { id, method } = message
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        protocolVersion: nonEmpty(message.params?.protocolVersion) ?? MCP_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dsh-sessions', version: '0.1.0' },
        instructions:
          'Bridge to live DeepSeek Harness sessions. Sessions created here are visible to the operator ' +
          'in the DSH Web GUI and they can continue them. Answer in the language of the request.',
      },
    }
  }
  if (method === 'notifications/initialized' || id === undefined) return undefined
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'tools/call') {
    const call = message.params ?? {}
    const name = typeof call.name === 'string' ? call.name : ''
    const args = call.arguments ?? {}
    try {
      return toolResult(id, await runTool(bridge, settings, name, args))
    } catch (error) {
      return toolResult(id, messageOf(error), true)
    }
  }
  return failure(id, -32601, `method not found: ${String(method)}`)
}

/**
 * Execute one tool.
 * @param bridge - bridge operations.
 * @param settings - plugin settings.
 * @param name - tool name.
 * @param args - tool arguments.
 * @returns the text the client receives.
 */
async function runTool(bridge, settings, name, args) {
  switch (name) {
    case 'list_sessions': {
      const limit = clampInt(args.limit, 1, 100, 20)
      const sessions = (await bridge.livingSessions(await bridge.allSessions())).slice(0, limit)
      return sessions.length === 0 ? 'no sessions' : sessions.map((session) => renderSession(settings, describe(session))).join('\n')
    }
    case 'search_sessions': {
      const hits = await bridge.search(String(args.query ?? ''), clampInt(args.limit, 1, 50, 10), args.titles_only === true)
      if (hits.length === 0) return `nothing found for "${String(args.query ?? '')}"`
      return hits
        .map((hit) => `${hit.sessionId}\n  ${hit.title}\n  ${hit.running ? 'running' : 'idle'} | ${timeOf(settings, hit.updatedAt)} | match: ${hit.match}\n  ${hit.snippet}`)
        .join('\n\n')
    }
    case 'create_session': {
      const message = String(args.message ?? '').trim()
      if (message === '') throw new Error('message is required')
      const { sessionId, state } = await bridge.create({
        message,
        title: String(args.title ?? '').trim(),
        cwd: nonEmpty(args.cwd) ?? settings.defaultCwd,
        permissions: nonEmpty(args.permissions) ?? settings.defaultPermissions,
        model: String(args.model ?? '').trim(),
        waitSeconds: clampInt(args.wait_seconds, 0, MAX_WAIT_S, settings.waitSeconds),
      })
      const summary = state === undefined ? undefined : describe(state)
      return [
        `created session ${sessionId}`,
        summary === undefined ? '' : `  ${renderState(settings, summary)}`,
        '  the operator sees it in the DSH Web GUI and can continue the conversation.',
        clampInt(args.wait_seconds, 0, MAX_WAIT_S, settings.waitSeconds) > 0 ? '' : '  the agent answer was not awaited; read it with read_session.',
      ].filter((line) => line !== '').join('\n')
    }
    case 'send_message': {
      const sessionId = String(args.session_id ?? '').trim()
      const message = String(args.message ?? '').trim()
      if (sessionId === '' || message === '') throw new Error('session_id and message are required')
      const before = await bridge.sessionState(sessionId)
      if (before === undefined) throw new Error(`no session ${sessionId}`)
      await bridge.prompt(sessionId, message, args.mode)
      const seconds = clampInt(args.wait_seconds, 0, MAX_WAIT_S, settings.waitSeconds)
      const state = seconds > 0 ? await bridge.waitForTurn(sessionId, seconds, before) : undefined
      const summary = describe(state ?? (await bridge.sessionState(sessionId)) ?? before)
      let tail = ''
      if (seconds > 0 && !summary.running) {
        const read = await bridge.read(sessionId, 4)
        tail = `\n\nlast messages:\n${renderMessages(settings, read.messages)}`
      }
      return `message accepted in ${sessionId}\n  ${renderState(settings, summary)}${tail}`
    }
    case 'read_session': {
      const read = await bridge.read(String(args.session_id ?? '').trim(), clampInt(args.limit, 1, 100, 20))
      return `${read.state.sessionId}\n${renderState(settings, read.state)}\n\n${renderMessages(settings, read.messages)}`
    }
    default:
      throw new Error(`unknown tool ${name}`)
  }
}

/**
 * @param id - request id.
 * @param text - result text.
 * @param isError - mark the tool result as a failure.
 * @returns the MCP tools/call answer.
 */
function toolResult(id, text, isError = false) {
  return {
    jsonrpc: '2.0',
    id,
    result: { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] },
  }
}

/**
 * @param id - request id.
 * @param code - JSON-RPC error code.
 * @param message - error text.
 * @returns the JSON-RPC error answer.
 */
function failure(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}
