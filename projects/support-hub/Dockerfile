# Build the Vue application with pnpm run build before building this image.
ARG GO_IMAGE=golang:1.26-bookworm
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY *.go knowledge.json ./
COPY internal/ ./internal/
COPY dist/ ./dist/
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN test -s dist/index.html && test "$TARGETOS" = linux && \
    CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
    go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" -o /out/support-hub .

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/support-hub /support-hub
USER 65532:65532
ENV SUPPORT_ADDR=0.0.0.0:8080 SUPPORT_DEMO=0
EXPOSE 8080
ENTRYPOINT ["/support-hub"]
