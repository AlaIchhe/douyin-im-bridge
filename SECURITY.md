# Security Policy

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities, credential leaks, or authentication bypasses.

Instead, report vulnerabilities privately through GitHub Security Advisories:
- https://github.com/AlaIchhe/douyin-im-bridge/security/advisories/new

## Operational Security Guidelines

- **Never expose Chrome CDP (`33818`) or noVNC (`6080`) directly to the public internet.** Keep ports bound to `127.0.0.1` and access remote instances over SSH tunnels or authenticated VPN/Tailscale networks.
- **Always configure strong `adapters.webhook.token` and `adapters.onebot11.accessToken`** when enabling network listeners.
- **Restrict `allowedUserIds` / `allowedOpenIds`** on Telegram, Discord, OneBot, and Feishu adapters so unauthorized users in shared chats cannot issue `/to` or `/spark` commands.
- **Keep `data/`, `config.json`, and browser profiles strictly private** (`chmod 600` / `0700`).
