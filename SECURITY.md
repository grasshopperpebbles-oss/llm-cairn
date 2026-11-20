# Security policy

## Reporting a vulnerability

Please report security problems through GitHub private vulnerability reporting:
https://github.com/grasshopperpebbles-oss/llm-cairn/security/advisories/new

Do not open a public issue for a vulnerability. Include the version, what you did, and what happened. You will get a reply on the advisory thread.

## Supported versions

Only the latest release gets security fixes.

## Running the gateway safely

- Gateway keys are bearer secrets. Use random strings of 32 or more characters, one per caller, and keep them out of logs and source control.
- Put the gateway behind TLS (a reverse proxy or your platform's load balancer). The server itself speaks plain HTTP.
- Set `LLM_CAIRN_SELF=0` on any deployed instance. Self mode is for local development only.
- Provider keys live in the gateway's environment. Callers do not need them.
