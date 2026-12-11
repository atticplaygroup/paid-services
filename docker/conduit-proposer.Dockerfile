FROM node:22-bookworm-slim
COPY --from=oven/bun:1.4.2-debian /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY examples/realworld-papp/baseapp/package.json examples/realworld-papp/baseapp/bun.lock ./
RUN bun install --frozen-lockfile
COPY examples/realworld-papp/baseapp/ ./
RUN bun run build
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
