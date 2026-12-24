FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /direct-check . \
    && install -d -m 0700 -o 10001 -g 10001 /data

FROM scratch
COPY --from=build /direct-check /direct-check
COPY --from=build --chown=10001:10001 /data /data
WORKDIR /data
USER 10001:10001
EXPOSE 17868/tcp 49258/udp 49259/udp
ENTRYPOINT ["/direct-check"]
