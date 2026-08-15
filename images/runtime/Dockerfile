FROM node:24-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl file git iproute2 jq less openssh-client \
      patch procps python3 python3-pip python3-venv ripgrep tini unzip wget \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && install -d -m 0755 /workspace /workspace/.home

WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/bin/bash", "-lc", "trap : TERM INT; sleep infinity & wait"]
