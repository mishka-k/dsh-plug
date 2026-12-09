# dsh-sessions

MCP server that lets another agent platform drive real sessions of the DeepSeek Harness running
this plugin: search the operator's conversations, open new ones and post messages into them. The
sessions are not a side channel — they appear in the DSH Web GUI as ordinary conversations, and
the operator can continue any of them by hand.

The typical caller is an agent outside DSH (a task router, a chat bot) that already has a channel
to the operator and needs the operator's coding agent to do the real work on the machine.

## Tools

| Tool | What it does |
|---|---|
| `list_sessions` | Recent sessions, newest first: id, title, running state, time, working directory, permission preset |
| `search_sessions` | Find sessions by title or by message text, scanning the journals on disk; returns a snippet |
| `create_session` | Create a session and post the first message as the operator; optional title, working directory, permission preset, model, `wait_seconds` |
| `send_message` | Post into an existing session as the operator: `queue` for the next turn, `steer` into the running one |
| `read_session` | Last messages of a session: the operator messages, the agent answers, the state |

The endpoint speaks MCP over HTTP: `POST <mount>` with a JSON-RPC 2.0 body (`initialize`,
`tools/list`, `tools/call`, `ping`), `GET <mount>` for a small JSON card. Answers are
`application/json`; a client that only streams SSE gets a plain JSON body, which the official
StreamableHTTP client accepts.

## Install

```
plugin_manager install_bundle target=/absolute/path/to/dsh-plug/plugins/dsh-sessions
```

The bundle row appears in the profile as `dsh-sessions` with an empty config, so every default
applies. A deployment overrides a field by targeting that id in its own
`cordis.patch.yml`:

```yaml
- id: dsh-sessions
  config:
    apiUrl: 'https://dsh.example.com'
    defaultCwd: '/home/operator/project'
    timeZone: 'Europe/Samara'
```

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `mount` | `/plugin/dsh-sessions/mcp` | Route the MCP endpoint is served on |
| `apiUrl` | `http://127.0.0.1:$DSH_WEB_PORT` (3080) | Base URL of the live DSH Web API |
| `launchTokenEnv` | `DSH_WEB_TOKEN` | Environment variable holding the process launch token; when unset the token is read from the unit journal |
| `journalUnit` | `dsh-web` | Unit whose journal carries the launch token |
| `sessionsDir` | `$DSH_HOME/sessions` | Where the session store writes journals |
| `defaultCwd` | `$DSH_DEFAULT_CWD`, else the process working directory | Working directory for sessions created without one |
| `defaultPermissions` | `workspace-write` | Permission preset for created sessions (`danger-full-access`, `read-only`, `auto` also work) |
| `waitSeconds` | `0` | Default wait for an agent answer, 0 to 25 |
| `timeZone` | `UTC` | Zone used to print timestamps in tool answers |
| `authHeader` | `X-Auth-Token` | Header carrying the shared token |
| `authTokenEnv` | `DSH_SESSIONS_TOKEN` | Environment variable holding that token; an empty value leaves the route open and fits only a loopback mount behind a private front |
| `rpcTimeoutMs` | `120000` | Timeout of one call to the live API |

## How it works

The plugin runs inside the Host process but is deliberately not an in-process caller of the
session services: it talks to the live `dsh web` process over its Remote API, the same surface the
browser uses. That keeps the contract stable and lets a deployment serve the API behind HTTPS.

1. The launch token comes from `launchTokenEnv`, else from the last `token=` line the unit printed
   to its journal. It is exchanged once for an operator cookie: `GET <apiUrl>/connect?token=…&interactions=none`.
2. Every call is `POST <apiUrl>/api/<method>` with `{type: 'client-request', rpcId, method, payload: {args}}`
   and that cookie. A `401` re-exchanges the token once.
3. `session/create` adopts the client-minted id, then `/permission <preset>` and `session/rename`
   are applied through `commands/execute`, and `session/prompt` posts the first message.
4. Search and transcripts read the journals in `sessionsDir` (`zstd`-compressed JSONL), because the
   Harness session-query index may be disabled; the list of sessions always comes from
   `session/list`, so only sessions the live process knows are offered.
5. Sessions whose journal is gone are filtered out: the live process keeps a removed session in
   memory for a while, and writing into it would target a conversation nobody can open.

## Verify

```sh
curl -sS http://127.0.0.1:3080/plugin/dsh-sessions/mcp | python3 -m json.tool
TOKEN=...
curl -sS -X POST http://127.0.0.1:3080/plugin/dsh-sessions/mcp \
  -H 'content-type: application/json' -H "X-Auth-Token: $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_sessions","arguments":{"limit":3}}}'
```

For a full round trip, call `create_session` with `wait_seconds: 15`: the answer carries the new
session id, the DSH Web GUI shows the conversation, and `read_session` returns both messages.

## Integrate another platform

The endpoint is plain MCP over HTTP, so any client that can send a JSON-RPC body with a header can
use it. `examples/register-rakazo.py` shows the one call Rakazo needs (its own
`mcp/servers/create` RPC with the endpoint and the token as `X-Auth-Token`); everything
site-specific arrives in environment variables.

## Security

- The route is unauthenticated when `authTokenEnv` resolves to an empty value. Publish it only
  through a private front (a TLS proxy on a VPN address, a firewall rule for the caller's subnet)
  and set the token.
- The bridge can write into any session and create sessions with any permission preset the caller
  names. Treat the token as write access to the machine's working directories and keep the
  default preset at `workspace-write`.
- No secrets live in this package: the token and the launch token are read from environment
  variables at request time.

## Known limits

- Tool answers are capped at 25 s of waiting, below the usual 30 s client timeout; the agent
  answer is available later through `read_session`.
- `search_sessions` reads at most 200 journals per call, eight at a time.
- Multi-line answers are clipped at 20 000 characters per message with a note on the total.
