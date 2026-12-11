#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
bash testing/shared/load-image.sh "$IMAGE_PREFIX/papp-gateway:$IMAGE_TAG"
bash testing/shared/load-image.sh envoyproxy/envoy:v1.33.0
kubectl create namespace realworld-gateway --dry-run=client -o yaml | kubectl apply -f -
helm dependency build charts/papp-gateway
helm upgrade --install realworld-gateway charts/papp-gateway -n realworld-gateway \
  --set domain=paid.localhost --set "image.repository=$IMAGE_PREFIX/papp-gateway,image.tag=$IMAGE_TAG" \
  --set image.pullPolicy=IfNotPresent --wait --timeout 5m
kubectl -n realworld-gateway apply -f - <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata: { name: realworld-gateway-envoy }
data:
  envoy.yaml: |
    static_resources:
      listeners:
      - name: ingress
        address: { socket_address: { address: 0.0.0.0, port_value: 8080 } }
        filter_chains:
        - filters:
          - name: envoy.filters.network.http_connection_manager
            typed_config:
              "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
              stat_prefix: gateway
              route_config:
                virtual_hosts:
                - name: gateway
                  domains: ["*"]
                  routes:
                  - match: { prefix: "/" }
                    route: { cluster: gateway, timeout: 0s }
              http_filters:
              - name: envoy.filters.http.router
                typed_config: { "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router }
      clusters:
      - name: gateway
        connect_timeout: 5s
        type: STRICT_DNS
        load_assignment:
          cluster_name: gateway
          endpoints:
          - lb_endpoints:
            - endpoint: { address: { socket_address: { address: realworld-gateway, port_value: 3003 } } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: realworld-gateway-envoy }
spec:
  replicas: 1
  selector: { matchLabels: { app: realworld-gateway-envoy } }
  template:
    metadata: { labels: { app: realworld-gateway-envoy } }
    spec:
      containers:
      - name: envoy
        image: envoyproxy/envoy:v1.33.0
        args: ["-c", "/etc/envoy/envoy.yaml"]
        readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 2 }
        volumeMounts: [{ name: config, mountPath: /etc/envoy }]
      volumes: [{ name: config, configMap: { name: realworld-gateway-envoy } }]
---
apiVersion: v1
kind: Service
metadata: { name: realworld-gateway-envoy }
spec:
  selector: { app: realworld-gateway-envoy }
  ports: [{ port: 8080, targetPort: 8080 }]
YAML
kubectl -n realworld-gateway rollout status deployment/realworld-gateway-envoy --timeout=120s
