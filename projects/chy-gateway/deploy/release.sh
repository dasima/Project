#!/usr/bin/env bash
# Run from the module root or any directory. This script never creates credentials.
set -Eeuo pipefail
cd "$(dirname "$0")"
mode=${1:-check}
image=${IMAGE:-}
if [[ $mode == check ]]; then
  image=${image:-ghcr.io/example/chy-gateway@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}
fi
if [[ ! $image =~ ^[a-z0-9][a-z0-9._:/-]*/[a-z0-9._-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "IMAGE must be a fully qualified immutable repository digest" >&2
  exit 2
fi
case "$mode" in check|migrate|sync|release|restore-image) ;; *) echo 'check | migrate | sync | release | restore-image' >&2; exit 2;; esac
scratch=$(mktemp -d)
trap 'rm -f "$scratch"/{app,migrate,sync}.yaml; rmdir "$scratch"' EXIT
kubectl kustomize k8s | sed "s|image: chy-gateway:local|image: $image|g" > "$scratch/app.yaml"
for task in migrate sync; do
  sed "s|image: chy-gateway:local|image: $image|g" "jobs/$task.yaml" > "$scratch/$task.yaml"
done
[[ $(grep -Fc "image: $image" "$scratch/app.yaml") == 4 ]]
for task in migrate sync; do grep -Fq "image: $image" "$scratch/$task.yaml"; done
if [[ $mode == check ]]; then
  cat "$scratch/app.yaml"
  for task in migrate sync; do printf '\n---\n'; cat "$scratch/$task.yaml"; done
  exit 0
fi
: "${CHY_KUBE_CONTEXT:?Set CHY_KUBE_CONTEXT to the reviewed target context}"
[[ "$(kubectl config current-context)" == "$CHY_KUBE_CONTEXT" ]] || { echo 'Unexpected Kubernetes context' >&2; exit 2; }
kc() { kubectl --context "$CHY_KUBE_CONTEXT" --namespace chy "$@"; }
run_job() {
  local name state
  name=$(kc create -f "$scratch/$1.yaml" -o name)
  echo "Created $name"
  for ((n=0; n<110; n++)); do
    state=$(kc get "$name" -o 'jsonpath={.status.conditions[?(@.status=="True")].type}')
    case "$state" in
      *Complete*) return 0 ;;
      *Failed*|*FailureTarget*) echo "$name failed, inspect restricted job logs" >&2; return 1 ;;
    esac
    sleep 3
  done
  echo "$name timed out" >&2
  return 1
}
if [[ $mode != restore-image ]]; then kc apply -k network; fi
if [[ $mode == migrate || $mode == sync ]]; then run_job "$mode"; exit 0; fi
components=(worker admin finance api)
declare -A previous
for component in "${components[@]}"; do
  previous[$component]=$(kc get "deployment/chy-$component" --ignore-not-found -o 'jsonpath={.metadata.annotations.deployment\.kubernetes\.io/revision}')
  if [[ -n ${previous[$component]} ]]; then
    if [[ $mode == release ]]; then kc rollout status "deployment/chy-$component" --timeout=60s; fi
    echo "Previous chy-$component revision ${previous[$component]}"
  elif [[ $mode == restore-image ]]; then
    echo "Cannot restore missing deployment/chy-$component" >&2
    exit 1
  fi
done
if [[ "$mode" == release ]]; then
  kc apply --dry-run=server -f "$scratch/app.yaml" >/dev/null
  run_job migrate
  run_job sync
fi
# A failed rollout restores known-good Pod templates only. DB/config changes require explicit review.
recover() {
  trap - ERR
  set +e
  for component in "${components[@]}"; do
    local old="${previous[$component]}"
    if [[ -z "$old" ]]; then
      echo "No previous revision for chy-$component. Keep first-release traffic closed." >&2
      continue
    fi
    local live
    live=$(kc get "deployment/chy-$component" -o 'jsonpath={.metadata.annotations.deployment\.kubernetes\.io/revision}')
    if [[ -z "$live" ]]; then
      echo "Could not verify chy-$component revision. Manual recovery required." >&2
    elif [[ "$live" != "$old" ]]; then
      kc rollout undo "deployment/chy-$component" --to-revision="$old" &&
        kc rollout status "deployment/chy-$component" --timeout=10m ||
        echo "Manual recovery required for chy-$component" >&2
    fi
  done
  exit 1
}
if [[ $mode == release ]]; then
  trap recover ERR
  kc apply -f "$scratch/app.yaml"
else
  for component in "${components[@]}"; do
    kc set image "deployment/chy-$component" chy="$image"
  done
fi
for component in "${components[@]}"; do
  kc rollout status "deployment/chy-$component" --timeout=12m
done
trap - ERR
echo "Rolled out $image"
