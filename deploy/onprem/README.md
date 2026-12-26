# Aileron IDE: on-premise PoC runbook

This package runs a paid pilot of Aileron IDE inside your network. It holds one container image with `aileron-agent`, `aileron-ide`, `wingbox==0.29.1`, `git` and `ripgrep`, a read-only audit of your repository, and a scorecard that turns the pilot logs into a one-page decision memo.

The image contains no address of a hosted model service. The agent talks to one endpoint only: the OpenAI-compatible server you name in `LLM_BASE_URL` (vLLM, Ollama, LiteLLM or a gateway in your private cloud). `audit`, `ide`, `scorecard` and `doctor` run with `--network none`.

| File | Purpose |
|---|---|
| `Dockerfile`, `Dockerfile.dockerignore` | Image build: Bun stage, then Python 3.12 runtime, user `aileron` (uid 10001) |
| `entrypoint.sh` | Commands `audit`, `ide`, `agent`, `scorecard`, `doctor` |
| `docker-compose.yml`, `.env.example` | The same commands as compose services |
| `pilot-scorecard.ts`, `pilot-scorecard.test.ts` | Decision memo generator and its tests |
| `wheelhouse/` | Optional folder for a Wingbox wheel used by the image build |

## Requirements

- Docker 24 or later, with Compose v2.
- A model server that speaks the OpenAI chat completions protocol, reachable from the host that runs the agent.
- The repository of the pilot, as a local checkout.
- A machine with internet access for the first image build only. Transfer the image afterwards with `docker save` and `docker load`.

## 1. Build the image

Run from the repository root that holds `aileron-agent/` and `aileron-ide/`:

```bash
docker build -f deploy/onprem/Dockerfile -t aileron-onprem:pilot .
```

The image installs `wingbox==0.29.1` from PyPI, which includes `wingbox audit`. To test a local wheel instead, place it in `deploy/onprem/wheelhouse/` and pass `--build-arg WINGBOX_SPEC=/wheelhouse/<file>.whl`.

The image contains the working tree of `aileron-agent` and `aileron-ide` at build time. Build from a clean commit and tag the image with that commit for the pilot record.

For a network without internet:

```bash
docker save aileron-onprem:pilot | gzip > aileron-onprem-pilot.tar.gz
# on the target host
gunzip -c aileron-onprem-pilot.tar.gz | docker load
```

## 2. Configure

```bash
cd deploy/onprem
cp .env.example .env
```

Set `REPO_PATH`, `LLM_BASE_URL` and `LLM_MODEL` in `.env`. `LLM_API_KEY` stays empty when your server needs no key. The image refuses a `LLM_BASE_URL` that points at a public hosted service (`AILERON_ALLOW_PUBLIC_ENDPOINT=1` lifts that check) and ignores provider keys and base URLs that arrive through the environment.

On Linux, set `AILERON_UID` and `AILERON_GID` to the owner of `REPO_PATH` and `OUT_PATH`.

## 3. Check the installation

```bash
docker run --rm --network none aileron-onprem:pilot doctor
docker compose run --rm doctor-llm
```

`doctor` checks `git`, `rg`, `python`, `bun`, the pinned `wingbox` version, both bundles, the user, the network, the mounts and the model endpoint. It exits 1 on a failed check. A missing `LLM_BASE_URL` is a warning, because only the agent needs it; `doctor-llm` makes it a failure and tries to open a connection to the endpoint.

## 4. Audit the repository, read-only

```bash
mkdir -p out
docker run --rm --network none \
  -v /srv/repos/my-service:/repo:ro -v "$PWD/out":/out \
  aileron-onprem:pilot audit /repo --out /out
```

Replace `/srv/repos/my-service` with the path of the repository. With compose: `docker compose run --rm audit`.

The audit writes to `out/`:

- `index.html`: Executive Audit Report for the CTO and the architect. It shows the gate result per family (including `types` and PERF), the ten modules with the widest blast radius, the most changed files with the symbols no test reaches, and the estimated CI saving from affected-test selection. It opens from a file and loads nothing from a network.
- `map.html`: the architecture map.
- `gate.json`, `audit-summary.json`: the raw numbers.

Nothing is written to the repository; the container sees it read-only. Pass `--ci-minutes N` with the duration of your full test suite to see the saved minutes per run.

## 5. Run the pilot

The pilot compares two arms on the same tasks.

| Arm | Setting | Meaning |
|---|---|---|
| baseline | `AILERON_MODULES=none` | The agent without IDE intelligence and gates |
| verified | `AILERON_MODULES=ts,shell,impact,arch,inspect` (default) | The agent with the compiler, graph, architecture and test-selection checks of `aileron-ide` and `wingbox` |

```bash
# one task, verified arm
docker compose run --rm agent "Fix the failing test in src/invoice.ts"
# the same task, baseline arm
docker compose run --rm -e AILERON_MODULES=none agent "Fix the failing test in src/invoice.ts"
```

Start every task from the same commit, for example in a fresh checkout per task and arm. The agent edits the files of `REPO_PATH`.

`docker compose run --rm -T ide` starts the IDE intelligence MCP server on stdio for an MCP client on the same host.

## 6. Record the logs

Write one entry per task and arm into `baseline.json` and `verified.json`, in the directory `PILOT_IN_PATH` points to:

```json
{
  "schema": "aileron-pilot-log/1",
  "arm": "verified",
  "tasks": [
    {
      "id": "PRJ-101",
      "accepted": true,
      "architecture_violations": 0,
      "security_violations": 0,
      "agent_retries": 1,
      "reviewer_active_minutes": 14,
      "tests_selected": 12,
      "tests_total": 480,
      "input_tokens": 91000,
      "output_tokens": 6200,
      "wall_seconds": 380
    }
  ]
}
```

| Field | Source |
|---|---|
| `accepted` | The reviewer merged the change |
| `architecture_violations`, `security_violations` | Findings of `wingbox gate --checks arch,security` on the produced patch |
| `agent_retries` | Restarts of the task after a failed check or a rejected result |
| `reviewer_active_minutes` | Time the reviewer spent reading and correcting the change, rejected tasks included |
| `tests_selected`, `tests_total` | Test files from `wingbox affected-tests` and all test files; leave both out in the baseline when it ran the full suite |
| `input_tokens`, `output_tokens`, `wall_seconds` | The final metrics line of `aileron-agent --json` |

## 7. Generate the decision memo

```bash
docker compose run --rm scorecard
```

or without compose:

```bash
docker run --rm --network none -v "$PWD/pilot":/in:ro -v "$PWD/out":/out \
  aileron-onprem:pilot scorecard --title "Pilot decision memo, service X"
```

`out/` receives `pilot-decision-memo.html` and `pilot-decision-memo.md`. Outside the image: `bun deploy/onprem/pilot-scorecard.ts --baseline baseline.json --verified verified.json --out out`.

The memo compares five metrics:

1. Architecture and security violations per task.
2. Agent retries per task.
3. Reviewer active minutes per accepted task.
4. Share of tests selected as affected. A baseline without a recorded selection counts as a full run (100 percent).
5. Tokens and wall time per accepted task.

A change of 10 percent counts as improved or regressed. For tokens and wall time a rise up to 25 percent is tolerated.

| Decision | Condition |
|---|---|
| Pause | No accepted task in the verified arm (also an empty log); or violations per task rose by 10 percent or more; or the acceptance rate fell by 20 points or more |
| Expand | At least 3 metrics improved, none regressed, and each arm has at least 5 tasks (`--min-tasks`) |
| Refine | Everything else: mixed results, a sample below the minimum, or a baseline without an accepted task |

A log with zero accepted tasks gives Pause and shows `n/a` for the values that need an accepted task. Run `bun test deploy/onprem/pilot-scorecard.test.ts` to see every case.

## Data handling

- The repository leaves the host only inside prompts that the agent sends to `LLM_BASE_URL`. `audit`, `ide`, `scorecard` and `doctor` open no connection.
- The image sets `DO_NOT_TRACK=1`.
- Reports and memos are plain files in `OUT_PATH`; delete the folder to remove them.
- Containers run as a non-root user with a read-only root filesystem, no added capabilities and `no-new-privileges`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `doctor` reports `/out is not writable` | On Linux pass `--user "$(id -u):$(id -g)"` or set `AILERON_UID` and `AILERON_GID` |
| `agent` stops with `LLM_BASE_URL is not set` | Set it in `.env`, or pass `-e LLM_BASE_URL=...` |
| The agent cannot reach a server on the host | Use `host.docker.internal` as the host name; compose maps it to the host gateway |
| TLS error against a private CA | With `docker run`, pass `-e NODE_EXTRA_CA_CERTS=/certs/ca.pem` and mount the file |
| `types` family shows `unavailable` in the audit report | The image has no type checker. Run `wingbox gate --checks types` on a host where the checker of the project is installed |
