---
title: Secrets
description: Give a sandbox an API key, token or private key, keep the value out of logs and state, and, where the provider can, out of the sandbox itself.
---

Wrap a credential in `secret()`. There are two kinds, and the call tells them apart:

```ts
import { secret } from "beachside";

const box = await beachside.sandboxes.create({
  env: {
    NODE_ENV: "test",
    // Plain: the sandbox gets the real value.
    TS_AUTHKEY: secret(process.env.TS_AUTHKEY!),
    // Provider-brokered: the sandbox gets a placeholder; the provider adds the key on the way out.
    GH_TOKEN: secret(process.env.GH_TOKEN!, { hosts: ["api.github.com"] }),
  },
});
```

## Plain secrets

`secret(value)` puts the real value in the sandbox environment, so any tool can use it: a Tailscale auth key, an SSH or signing key, a decryption key, a database password. Beachside never prints it, never writes it to recovery references, and keeps it out of error messages. Code running in the sandbox can read it.

Plain secrets work wherever create-time `env` does. A plain secret that a setup step writes to disk is in the sandbox's files from then on, and a snapshot captures it. Keep plain secrets in the environment, or remove the file before you snapshot. Snapshot restores accept plain secrets in `env` like any other value.

## Provider-brokered secrets

`secret(value, { for })` or `secret(value, { hosts })` keeps the value out of the sandbox. The variable holds a placeholder, and the provider's egress proxy puts the real value on HTTPS requests to the hosts you named. Code in the sandbox, an agent included, can call the API but cannot read or leak the key, and tools call the real hostname, so nothing needs a different base URL.

On a provider that cannot broker the secret, `create()` fails with `UnsupportedFeatureError` before anything is created. Beachside never falls back to a plain secret. The compiler refuses `secret(value, {})`: a brokered secret needs `for` or `hosts`. Snapshot restores refuse brokered secrets; create a new sandbox with them instead.

`(await beachside.capabilities()).secrets.brokered` reports what the connection can do, or `null` when it cannot broker:

| Field           | Meaning                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------- |
| `delivery`      | `placeholder`: the provider swaps its own placeholder; `header`: the proxy sets the header    |
| `basicAuth`     | Can broker Basic auth, which git over HTTPS needs                                             |
| `wildcardHosts` | Accepts `*.example.com`                                                                       |
| `maxSecrets`    | Most brokered secrets one sandbox can carry                                                   |
| `shared`        | The provider names secrets after the variable, so sandboxes using the same name share a value |

### Presets and hosts

`for` names a service. The preset knows its hosts and how the value is sent:

| Preset       | Hosts                          | Header                                                                |
| ------------ | ------------------------------ | --------------------------------------------------------------------- |
| `anthropic`  | `api.anthropic.com`            | `x-api-key: <value>`                                                  |
| `openai`     | `api.openai.com`               | `Authorization: Bearer <value>`                                       |
| `github-api` | `api.github.com`               | `Authorization: Bearer <value>`                                       |
| `github`     | `api.github.com`, `github.com` | Bearer for the API; Basic `x-access-token:<value>` for git over HTTPS |
| `npm`        | `registry.npmjs.org`           | `Authorization: Bearer <value>`                                       |

For anything else, list `hosts` (exact names or `*.example.com`). They default to `Authorization: Bearer <value>`; set `header` and `format` (`raw`, `bearer`, or `basic` with `username`) to change that. `for` and `hosts` can be combined.

Only HTTPS traffic carries the value, and clients that pin certificates or bring their own CA bundle fail against brokered hosts.

## Provider-brokered secrets or the credential broker

Beachside has two ways to keep a key out of a sandbox. The call you write decides which one you get:

|                       | `secret(value, { hosts })`                  | `grant: broker.sandbox(...)` or `--grant`                     |
| --------------------- | ------------------------------------------- | ------------------------------------------------------------- |
| Who brokers           | The sandbox provider's egress proxy         | Your [credential broker](/docs/credential-broker/)            |
| In the sandbox        | A placeholder, useless anywhere else        | A short-lived grant token and a base URL                      |
| Tools                 | Unchanged: requests go to the real hostname | Must use the broker URL (git and `gh` are configured for you) |
| Revoke, audit, limits | Per provider                                | Revocation, audit log, rate limits and canaries               |
| Providers             | Those that report `secrets.brokered`        | Any provider whose sandbox can reach the broker               |

Use the credential broker for model providers and GitHub when you want central revocation and limits. Use provider-brokered secrets for any other HTTPS API, for tools that can't change their base URL, or when you don't run a broker.

## From the CLI: env sets

In an env set (in `beachside.json` under `env`, or on your org's Config page), a `ref` value is a plain secret: the CLI resolves the reference and puts the value in the sandbox environment. Add `for` (a preset) or `hosts` to have the provider broker it instead:

```json
{
  "env": {
    "agent-keys": {
      "values": {
        "OPENAI_API_KEY": { "kind": "ref", "ref": "op://Dev/openai/key", "for": "openai" },
        "INTERNAL_TOKEN": {
          "kind": "ref",
          "ref": "env:INTERNAL_TOKEN",
          "hosts": ["api.internal.example.com"]
        },
        "DATABASE_URL": { "kind": "ref", "ref": "op://Dev/db/url" }
      }
    }
  }
}
```

`beachside create --env-set agent-keys` then fails before anything is created if the provider cannot broker, and `beachside inspect` shows how each variable arrives: `plain`, `brokered by <provider>`, or for a `--grant`, `brokered by Beachside`. A setup that builds a cache cannot carry brokered secrets, because the cached sandbox is a restore; pass `--no-cache` for those creates. Beachside Cloud stores only the reference and the hosts, never the value.

## Provider support

This follows each provider's documentation; brokered secrets are not yet checked against the live services.

| Provider    | Brokered secrets                                                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| boxd        | Yes, with the default image. A host-bound boxd secret: the machine holds a `bxds_` placeholder and your program sends the header itself. Names are shared across your sandboxes. No Basic auth.                                                      |
| Freestyle   | Yes, with `network: "internet"`. Egress TLS rules set the header per host; the VM holds `beachside:<NAME>`. Beachside points `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` at the system CA bundle, which trusts Freestyle's edge. |
| Archil      | Yes, on paid plans with `network: "internet"`. Egress rules set the header per host; the sandbox holds `beachside:<NAME>` and trusts Archil's egress CA.                                                                                             |
| Daytona     | Yes. One Daytona secret per variable: the sandbox holds a `dtn_secret_` placeholder and your program sends the header itself. Basic auth works.                                                                                                      |
| E2B         | Yes, when the sandbox can reach the hosts. Write-only E2B secrets referenced from network rules; the sandbox holds `beachside:<NAME>`. Basic auth works.                                                                                             |
| Upstash Box | Not yet                                                                                                                                                                                                                                              |
| Vercel      | Not yet                                                                                                                                                                                                                                              |
| Modal       | Not yet                                                                                                                                                                                                                                              |
| exe.dev     | No                                                                                                                                                                                                                                                   |
| Boat        | No                                                                                                                                                                                                                                                   |
| Render      | No                                                                                                                                                                                                                                                   |

## What Beachside records

Recovery references and error messages never contain secret values. `String(secret)` and `JSON.stringify` show `[secret]`, and `console.log` shows `Secret(plain)` or `Secret(brokered)`.
