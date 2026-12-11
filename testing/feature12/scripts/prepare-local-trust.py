#!/usr/bin/env python3
"""Keep the explicitly provisioned local demo trust bundles complete."""
import base64
import json
import subprocess

context = subprocess.check_output(['kubectl', 'config', 'current-context'], text=True).strip()
if not context.startswith('kind-'):
    raise SystemExit('Local trust provisioning requires the demo Kind cluster')
for namespace in ['paid-oci', 'paid-proposer', 'paid-replica']:
    bundle = json.loads(subprocess.check_output(['kubectl', '-n', namespace, 'get', 'configmap', 'rehearsal-ca-bundle', '-o', 'json']))['data']['ca.crt']
    certificate = subprocess.check_output(['kubectl', '-n', namespace, 'get', 'secret', 'sync-proxy-ca', '-o', 'jsonpath={.data.ca\\.crt}'], text=True)
    certificate = base64.b64decode(certificate).decode().strip()
    if certificate not in bundle:
        patch = json.dumps({'data': {'ca.crt': bundle.rstrip() + '\n' + certificate + '\n'}})
        subprocess.run(['kubectl', '-n', namespace, 'patch', 'configmap', 'rehearsal-ca-bundle', '--type=merge', '--patch-file=/dev/stdin'], input=patch, text=True, check=True)
