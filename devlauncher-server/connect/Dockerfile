FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/usr/local/bin/connect . \
    && install -d -m 0700 -o 65532 -g 65532 /out/data

FROM scratch
COPY --from=build /out/ /
USER 65532:65532
EXPOSE 17863
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD ["/usr/local/bin/connect", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/connect"]
CMD ["-listen", "0.0.0.0:17863", "-db", "/data/devices.db", "-turn-key", "/run/devlauncher-connect/turn_secret", "-desktop-routes"]
