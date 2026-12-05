# WECOMMANDER marketplace demo device (MR-09).
# Build from the repository root:
#   docker build -f deploy/demo-device/Dockerfile -t wecommander-demo-device .
# A real agent with sample folders and logs for directory reviewers. No
# secrets in the image; the device token is written to the /state volume at
# first start. See deploy/demo-device/README.md.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p webrising-commender-agent

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates procps coreutils \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 demo \
 && useradd --system --uid 10001 --gid 10001 --create-home --home-dir /home/demo --shell /bin/bash demo \
 && mkdir -p /state /srv/demo && chown demo:demo /state /srv/demo
COPY --from=build /src/target/release/webrising-commender /usr/local/bin/webrising-commender
COPY deploy/demo-device/seed /opt/demo-seed
COPY deploy/demo-device/entrypoint.sh /usr/local/bin/demo-entrypoint
RUN chmod 0755 /usr/local/bin/demo-entrypoint && chmod -R a+rX,go-w /opt/demo-seed
USER demo
WORKDIR /home/demo
# The agent runs until the nightly reset hour (UTC), then exits; the restart
# policy starts it again on a fresh copy of the sample data.
ENV DEMO_RESET_HOUR_UTC=3
ENTRYPOINT ["/usr/local/bin/demo-entrypoint"]
