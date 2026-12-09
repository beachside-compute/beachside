---
"beachside": minor
"@beachside/adapter": minor
---

Secrets for sandboxes. Wrap a create `env` value in `secret()` and Beachside never prints it, saves it in a recovery reference or puts it in an error message.

- **Plain:** `secret(value)` gives the sandbox the real value, for Tailscale, SSH, signing or decryption keys. It works wherever create `env` does, and on snapshot restores.
- **Provider-brokered:** `secret(value, { for: "anthropic" })` or `{ hosts: [...] }` keeps the value out of the sandbox: the sandbox sees a placeholder and the provider's egress proxy adds the value to HTTPS requests for those hosts. Adapters that cannot broker refuse before creating anything, never falling back to plain env. The type requires `for` or `hosts`. Presets: `anthropic`, `openai`, `github`, `github-api` and `npm`.
- **Capabilities:** `capabilities().secrets.brokered` reports how a connection brokers, or `null`.
- **Adapter authors:** `supports.secrets` declares brokered delivery (`header` or `placeholder`), Basic auth, wildcard hosts and a limit; `CreateInput.secrets` carries the bindings. Helpers: `secretHeadersByHost`, `envWithSecretPlaceholders`, `redactSecrets`.
