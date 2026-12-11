#!/usr/bin/env bash
set -euo pipefail

archive=$1
cluster=$2
if [[ ${3:-} != --docker-loaded ]]; then
  docker image load --input "$archive"
fi
mapfile -t images < <(tar -xOf "$archive" manifest.json |
  python3 -c 'import json, sys; print(*dict.fromkeys(tag for item in json.load(sys.stdin) for tag in item.get("RepoTags") or []), sep="\n")')
if [[ ${#images[@]} == 0 || -z ${images[0]} ]]; then
  echo "The archive must contain tagged Docker images." >&2
  exit 1
fi
# The node image is used by Docker to create Kind, outside Kubernetes.
workload_images=()
for image in "${images[@]}"; do
  if [[ $image != kindest/node:* ]]; then
    workload_images+=("$image")
  fi
done
if (( ${#workload_images[@]} )); then
  kind load docker-image --name "$cluster" "${workload_images[@]}"
fi
