FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go schema.sql workbench.html ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /logistics .

FROM scratch
COPY --from=build /logistics /logistics
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/logistics"]
