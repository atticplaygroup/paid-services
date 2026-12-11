FROM oven/bun:1.4.2
WORKDIR /app
COPY applications/client-auth/package.json applications/client-auth/bun.lock ./applications/client-auth/
COPY applications/cashier/package.json applications/cashier/bun.lock ./applications/cashier/
COPY applications/ipfs/package.json applications/ipfs/bun.lock ./applications/ipfs/
COPY applications/papp-gateway/package.json applications/papp-gateway/bun.lock ./applications/papp-gateway/
COPY applications/papp-sdk/package.json applications/papp-sdk/bun.lock ./applications/papp-sdk/
COPY applications/router/package.json applications/router/bun.lock ./applications/router/
RUN set -e; for package in client-auth cashier ipfs papp-gateway papp-sdk router; do \
      (cd "applications/$package" && bun install --frozen-lockfile --production); \
    done
COPY applications/client-auth/src ./applications/client-auth/src/
COPY applications/cashier/src ./applications/cashier/src/
COPY applications/ipfs/src ./applications/ipfs/src/
COPY applications/papp-gateway/src ./applications/papp-gateway/src/
COPY applications/papp-sdk/src ./applications/papp-sdk/src/
COPY applications/router/src ./applications/router/src/
ENTRYPOINT ["bun", "run", "applications/papp-gateway/src/server.ts"]
