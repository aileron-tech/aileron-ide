# Aileron IDE on-premise pilot image: aileron-agent, aileron-ide, wingbox, git and ripgrep.
#
# Build from the root of the repository (the context is trimmed by Dockerfile.dockerignore):
#
#   docker build -f deploy/onprem/Dockerfile -t aileron-onprem:pilot .
#
# The image holds no endpoint of a hosted model service. The agent runs only against the server named in
# LLM_BASE_URL at run time (vLLM, Ollama, LiteLLM, a private cloud gateway).
#
ARG BUN_VERSION=1.4.5
ARG PYTHON_VERSION=3.12
ARG WINGBOX_VERSION=0.29.1
# Optional override: place a wheel in deploy/onprem/wheelhouse/ and pass --build-arg WINGBOX_SPEC=/wheelhouse/<file>.whl.
ARG WINGBOX_SPEC=

# ---- Stage 1: install the dependencies from the lockfiles and bundle both TypeScript packages ----
FROM oven/bun:${BUN_VERSION}-debian AS build
WORKDIR /build
COPY aileron-ide/package.json aileron-ide/bun.lock aileron-ide/
COPY aileron-agent/package.json aileron-agent/bun.lock aileron-agent/
RUN cd aileron-ide && bun install --frozen-lockfile \
    && cd ../aileron-agent && bun install --frozen-lockfile
COPY aileron-ide/tsconfig.json aileron-ide/
COPY aileron-ide/src aileron-ide/src
COPY aileron-agent/tsconfig.json aileron-agent/
COPY aileron-agent/src aileron-agent/src
RUN mkdir /bundle \
    && cd aileron-agent && bun build src/cli.ts --target=bun --outfile=/bundle/aileron-agent.mjs \
    && cd ../aileron-ide && bun build src/mcp-server.ts --target=bun --outfile=/bundle/aileron-ide-mcp.mjs \
    && cp /build/aileron-agent/package.json /bundle/aileron-agent.package.json \
    && cp /build/aileron-ide/package.json /bundle/aileron-ide.package.json

# ---- Stage 2: runtime ----
FROM python:${PYTHON_VERSION}-slim AS runtime
ARG WINGBOX_VERSION
ARG WINGBOX_SPEC
LABEL org.opencontainers.image.title="aileron-onprem" \
      org.opencontainers.image.description="Aileron IDE on-premise pilot: agent, IDE intelligence and Wingbox, no default cloud endpoint"

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ripgrep ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*' \
    && useradd --uid 10001 --user-group --create-home --shell /usr/sbin/nologin aileron \
    && mkdir -p /repo /out /in /opt/aileron \
    && chown aileron:aileron /repo /out /in

COPY deploy/onprem/wheelhouse/ /wheelhouse/
RUN pip install --no-cache-dir "${WINGBOX_SPEC:-wingbox==${WINGBOX_VERSION}}" && rm -rf /wheelhouse

COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /bundle/ /opt/aileron/
COPY deploy/onprem/pilot-scorecard.ts deploy/onprem/entrypoint.sh /opt/aileron/
RUN chmod 0755 /opt/aileron/entrypoint.sh

# No LLM_BASE_URL, no provider key and no model name here: they come from the customer at run time.
ENV WINGBOX_EXPECTED_VERSION=${WINGBOX_VERSION} \
    PYTHONDONTWRITEBYTECODE=1 \
    DO_NOT_TRACK=1 \
    AILERON_IDE_WINGBOX=1 \
    AILERON_IDE_LSP=0

USER aileron
WORKDIR /repo
ENTRYPOINT ["/opt/aileron/entrypoint.sh"]
CMD ["help"]
