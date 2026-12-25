ARG RUNTIME_IMAGE=debian:trixie-slim
FROM node:24-slim AS frontend
WORKDIR /web
COPY web/package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM golang:1.26-bookworm AS backend
WORKDIR /src
COPY connect/go.mod connect/go.sum ./
ARG GOPROXY=https://proxy.golang.org,direct
RUN go mod download
COPY connect/*.go ./
COPY connect/admin/ admin/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /connect .

FROM ${RUNTIME_IMAGE}
ARG DEBIAN_MIRROR
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN --mount=from=backend,source=/etc/ssl/certs/ca-certificates.crt,target=/tmp/build-ca.crt \
    if [ -n "$DEBIAN_MIRROR" ]; then sed -i "s|http://deb.debian.org/|$DEBIAN_MIRROR/|g" /etc/apt/sources.list.d/debian.sources; fi \
 && apt-get -o Acquire::https::CAInfo=/tmp/build-ca.crt update && apt-get -o Acquire::https::CAInfo=/tmp/build-ca.crt install -y --no-install-recommends python3-venv ca-certificates media-types \
 && rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/venv/bin:${PATH}"
RUN python3 -m venv /opt/venv && pip install --no-cache-dir certbot==5.4.0 acme==5.4.0 \
 && certbot --version
COPY --from=backend /connect /usr/local/bin/connect
COPY --from=frontend /web/dist/ /web/
COPY gateway/renew.py gateway/server.py /opt/devlauncher/
EXPOSE 80 443
ENTRYPOINT ["python3","-u","/opt/devlauncher/server.py"]
