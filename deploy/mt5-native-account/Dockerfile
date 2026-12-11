FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS build
ARG TARGETOS
ARG TARGETARCH
ARG VERSION=development
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off
WORKDIR /src
COPY mt5_native/*.go mt5_native/go.mod ./
COPY mt5_native/internal/ ./internal/
COPY mt5_native/cmd/account-gateway/ ./cmd/account-gateway/
RUN GOOS="$TARGETOS" GOARCH="$TARGETARCH" go build -mod=readonly -trimpath -buildvcs=false \
    -ldflags="-s -w -buildid= -X main.version=$VERSION" -o /out/native-account-gateway ./cmd/account-gateway

FROM build AS probe-build
COPY mt5_native/cmd/account-probe/ ./cmd/account-probe/
RUN GOOS="$TARGETOS" GOARCH="$TARGETARCH" go build -mod=readonly -trimpath -buildvcs=false \
    -ldflags="-s -w -buildid=" -o /out/account-probe ./cmd/account-probe

FROM scratch AS probe-artifact
COPY --from=probe-build /out/account-probe /account-probe

FROM scratch AS worker
ARG VERSION=development
LABEL org.opencontainers.image.title="Huseynovlar Native MT5 Account Gateway" \
      org.opencontainers.image.revision="$VERSION" \
      org.opencontainers.image.licenses="MIT"
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/native-account-gateway /native-account-gateway
COPY mt5_native/LICENSE /licenses/mtapi-MIT
USER 10001:10001
ENTRYPOINT ["/native-account-gateway"]
