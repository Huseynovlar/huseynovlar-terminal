# Persistent self-hosted GitHub Actions Runner image for MAIN.
# Includes all system dependencies for .NET Runner.Listener, SSH deploy transfer,
# SHA256 verification, and optional self-hosted fallback checks.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    RUNNER_ALLOW_RUNASROOT=1 \
    RUNNER_WORKDIR=/actions-runner

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    coreutils \
    curl \
    git \
    gnupg \
    gzip \
    jq \
    libicu74 \
    libkrb5-3 \
    libsqlite3-0 \
    libssl3 \
    openssh-client \
    procps \
    python3 \
    tar \
    util-linux \
    zlib1g \
    && install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/runner-autostart.sh
RUN chmod 0755 /usr/local/bin/runner-autostart.sh

WORKDIR /actions-runner
ENTRYPOINT ["/usr/local/bin/runner-autostart.sh"]
