#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
bash testing/routing/build.sh
docker build -t "$IMAGE_PREFIX/mysql-tools:$IMAGE_TAG" -f docker/mysql-tools.Dockerfile .
docker build --build-arg "PAPP_BROWSER=${PAPP_BROWSER:-all}" -t "$IMAGE_PREFIX/realworld-papp:$IMAGE_TAG" -f testing/realworld-papp/Dockerfile .
if [[ ${PAPP_BROWSER:-chrome} == chrome ]]; then
  docker build -t "$IMAGE_PREFIX/papp-gateway:$IMAGE_TAG" -f docker/papp-gateway.Dockerfile .
fi
