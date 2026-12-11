#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
helm dependency build charts/exchange >/dev/null
helm template limit-fixture charts/exchange -f testing/realworld/payment-exchange-values.yaml \
  --set identitySecret=fixture --set databaseURL=postgres://fixture \
  --set tokenIssuer=https://exchange.example --set 'env.accountDomains[0]=account.example' \
  --set fundingRateLimit.requestsPerMinute=1 --set fundingRateLimit.xffNumTrustedHops=1 \
  --show-only templates/configmaps/envoy-config.yaml > "$work/render.yaml"
python3 - "$work/render.yaml" "$work/envoy.yaml" <<'PY'
import sys
from pathlib import Path
text = Path(sys.argv[1]).read_text()
marker = '  envoy.yaml: |\n'
if marker not in text:
    raise SystemExit('Envoy configuration not found')
lines = text.split(marker, 1)[1].splitlines()
Path(sys.argv[2]).write_text('\n'.join(line[4:] if line.startswith('    ') else line for line in lines) + '\n')
PY
container=$(docker create -p 127.0.0.1::8080 envoyproxy/envoy:v1.38.3 -c /tmp/envoy.yaml --log-level error)
# The Docker daemon may run outside the CI job container, where its /tmp is
# different. Copy the rendered configuration instead of bind-mounting it.
docker cp "$work/envoy.yaml" "$container:/tmp/envoy.yaml"
docker start "$container" >/dev/null
port=$(docker port "$container" 8080/tcp | head -n 1 | awk -F: '{print $NF}')
if ! python3 - "$port" <<'PY'
import http.client, sys, time
port = int(sys.argv[1])
def request(path, address):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    conn.request('POST', path, body=b'', headers={'x-forwarded-for': address})
    response = conn.getresponse()
    status = response.status
    response.read()
    conn.close()
    return status
for attempt in range(100):
    try:
        first = request('/exchange.v1.ExchangeService/GetChallenge', '192.0.2.1')
        break
    except OSError:
        time.sleep(.1)
else:
    raise SystemExit('Envoy fixture did not start')
second = request('/exchange.v1.ExchangeService/GetChallenge', '192.0.2.1')
other = request('/exchange.v1.ExchangeService/GetChallenge', '192.0.2.2')
ordinary = [request('/exchange.v1.ExchangeService/BuyPoints', '192.0.2.1') for _ in range(2)]
if first == 429 or second != 429 or other == 429 or 429 in ordinary:
    raise SystemExit(f'unexpected funding limit behavior: first={first}, second={second}, other={other}, ordinary={ordinary}')
print(f'Funding rate limit verified: first={first}, repeated={second}, other IP={other}, ordinary={ordinary}')
PY
then
  docker logs "$container" >&2 || true
  exit 1
fi
