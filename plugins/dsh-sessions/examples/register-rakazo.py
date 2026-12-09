#!/usr/bin/env python3
"""Register the dsh-sessions MCP endpoint as a server in Rakazo, through Rakazo's own RPC.

This is an integration example, not part of the plugin: it shows the one call a Rakazo operator
would otherwise make in Settings -> Integrations -> Add MCP server. Nothing here is required for
the plugin to work; any platform that speaks MCP over HTTP can reach the endpoint directly.

Run it with every value in the environment, so no site-specific literal lives in the file:

    export RAKAZO_API=http://127.0.0.1:3100
    export RAKAZO_EMAIL=operator@example.com
    export RAKAZO_PASSWORD=...            # or wrap the call with a credential runner
    export RAKAZO_SPACE=<space id>
    export MCP_ENDPOINT=https://dsh.example.com/plugin/dsh-sessions/mcp
    export MCP_TOKEN=...                  # the value of the plugin's authTokenEnv
    python3 register-rakazo.py

The account is the operator's own; the endpoint and token never leave this script except into
Rakazo's encrypted credential store.
"""
import json
import os
import urllib.error
import urllib.request


def rpc(path, body, headers, timeout=60):
    req = urllib.request.Request(
        os.environ["RAKAZO_API"] + path,
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as answer:
            return answer.status, json.loads(answer.read().decode() or "{}")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()[:800]


def main():
    status, login = rpc(
        "/api/auth/sign-in/email",
        {"email": os.environ["RAKAZO_EMAIL"], "password": os.environ["RAKAZO_PASSWORD"]},
        {"origin": "rakazo://"},
    )
    if status != 200:
        raise SystemExit(f"sign-in: {status} {login}")
    headers = {
        "authorization": f"Bearer {login['token']}",
        "x-rakazo-space-id": os.environ["RAKAZO_SPACE"],
    }
    config = {
        "json": {
            "slug": "dsh-sessions",
            "name": "DeepSeek Harness (sessions)",
            "description": "Live DSH sessions: search, create and post messages. Sessions are visible in the DSH Web GUI.",
            "enabled": True,
            "verbatimResults": False,
            "transport": "streamable_http",
            "endpoint": os.environ["MCP_ENDPOINT"],
            "headers": {"X-Auth-Token": os.environ["MCP_TOKEN"]},
        }
    }
    status, out = rpc("/rpc/mcp/servers/create", config, headers)
    print("create", status)
    print(json.dumps(out, ensure_ascii=False)[:800])


if __name__ == "__main__":
    main()
