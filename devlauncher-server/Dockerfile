FROM node:24-slim AS frontend
WORKDIR /web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM golang:1.26-bookworm AS backend
WORKDIR /src
COPY connect/go.mod connect/go.sum ./
RUN go mod download
COPY connect/*.go ./
COPY connect/admin/ admin/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /connect .

FROM certbot/certbot:v5.4.0
COPY --from=backend /connect /usr/local/bin/connect
COPY --from=frontend /web/dist/ /web/
COPY gateway/renew.py gateway/server.py /opt/devlauncher/
EXPOSE 80 443
ENTRYPOINT ["python3","-u","/opt/devlauncher/server.py"]
