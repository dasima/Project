#!/usr/bin/env bash
# Render the same rules used by the standalone Prometheus instance.
set -euo pipefail
cd "$(dirname "$0")"
cat <<'YAML'
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: chy
  namespace: chy
  labels:
    app.kubernetes.io/part-of: chy
spec:
YAML
sed 's/^/  /' rules.yml
