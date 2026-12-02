# Isolated environment for VS Code integration tests: VS Code runs here on a virtual
# display, with a throw-away HOME — the host's VS Code and ~/.claude are never visible.
FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxshmfence1 libsecret-1-0 \
      libdrm2 libxkbfile1 libatk-bridge2.0-0 libcups2 procps rsync ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1500 tester && mkdir -p /cache /work && chown tester:tester /cache /work
USER tester
WORKDIR /work
