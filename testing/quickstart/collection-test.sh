#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the existing Kind cluster}"
bash testing/shared/load-image.sh "$IMAGE_PREFIX/quickstart-collection:$IMAGE_TAG"
bash testing/quickstart/collection-setup.sh
provider=$(helm get values quickstart -n quickstart -a -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["provider"]["env"]["validAudience"])')
kubectl -n quickstart-index delete job quickstart-index-advertise --ignore-not-found --wait=true
kubectl -n quickstart-index create job quickstart-index-advertise --from=cronjob/quickstart-index-client
bash testing/routing/wait-job.sh quickstart-index quickstart-index-advertise
kubectl -n quickstart delete job quickstart-collection-publish --ignore-not-found --wait=true
kubectl -n quickstart apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: quickstart-collection-publish }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: publisher
        image: $IMAGE_PREFIX/quickstart-collection:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        command: [bun, testing/quickstart/collection-publish.ts]
        env:
        - { name: QUICKSTART_PROVIDER_PRINCIPAL, value: '$provider' }
        volumeMounts: [{ name: tls, mountPath: /tls, readOnly: true }]
      volumes:
      - name: tls
        secret: { secretName: quickstart-proxy-tls }
YAML
bash testing/routing/wait-job.sh quickstart quickstart-collection-publish
