---
name: aileron-twin
description: Local behavioral verification via ailerond warm daemon, live .aileron/ workspace contour, State_{n+1} designer, and NDJSON streaming CLI.
---

# Aileron Twin CLI

Run local, zero-network checks via the warm `ailerond` daemon (`--daemon --stream` emits `stage1 -> witness* -> summary`).

## Workspace Contour (Zero-Config)

1. Extract `State_0` into `.aileron/` and start live watcher:
   `bun src/twin-cli.ts workspace init --daemon --stream --root <dir> --watch`
2. Design `State_{n+1}` contract into `.aileron/active-delta.json`:
   `bun src/twin-cli.ts workspace design --daemon --stream --root <dir> --task "<intent>" [--file <rel>] [--forbid <port>] [--allow <port>] [--require <port>] --persist`
3. Check a file or pre-write candidate against invariants and active delta (exit `0` pass, `1` violation):
   `bun src/twin-cli.ts workspace check --daemon --stream --root <dir> --file <relPath>`
4. Inspect live status or promote approved invariants:
   `bun src/twin-cli.ts workspace status --daemon --root <dir>`
   `bun src/twin-cli.ts workspace promote --daemon --stream --root <dir> --file <relPath>`

## v1 & v2 Delta Commands

- `bun src/twin-cli.ts audit --daemon --stream --root <dir> <paths...>`
- `bun src/twin-cli.ts diff --daemon --stream --root <dir> --before <old> --after <new>`
- `bun src/twin-cli.ts gate --pre-write --daemon --stream --root <dir> --file <rel> --after <new>`
- `bun src/twin-cli.ts what-if --daemon --stream --root <dir> --pool-max 10 --burst 40`
- `bun src/twin-cli.ts delta validate --daemon --stream --state .aileron/state_next.json --delta .aileron/delta.json --file <tsPath>`
- `bun src/twin-cli.ts drift check --state .aileron/state_next.json --spans <live.jsonl> --stream`

## Rules

- Pass `--daemon --stream` to reuse the warm RAM cache, AST Merkle cache, and watcher.
- Fix all violations (`UNAUTHORIZED_PORT_CALL`, `SEQUENTIAL_N_PLUS_ONE`, `MISSING_REQUIRED_EFFECT`, `INVARIANT_REGRESSION`) before finishing.
