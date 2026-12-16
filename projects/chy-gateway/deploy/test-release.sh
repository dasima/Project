#!/usr/bin/env bash
# Exercise the release controller offline. Every kubectl invocation uses a test double.
set -Eeuo pipefail
cd "$(dirname "$0")"
export TEST_ROOT
TEST_ROOT=$(mktemp -d)
trap 'rm -f "$TEST_ROOT"/{kubectl,calls,updated,failed}; rmdir "$TEST_ROOT"' EXIT
export IMAGE="ghcr.io/example/chy-gateway@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
export CHY_KUBE_CONTEXT=testing
export PATH="$TEST_ROOT:$PATH"
cat > "$TEST_ROOT/kubectl" <<'DOUBLE'
#!/usr/bin/env bash
set -eu
echo "$*" >> "$TEST_ROOT/calls"
case "$1" in
  kustomize)
    for n in 1 2 3 4; do echo 'image: chy-gateway:local'; done
    exit 0 ;;
  config) echo testing; exit 0 ;;
esac
[[ "$1 $2 $3 $4" == '--context testing --namespace chy' ]] || exit 80
shift 4
case "$*" in
  "apply -k network"|"apply --dry-run=server "*) ;;
  "apply -f "*) touch "$TEST_ROOT/updated" ;;
  "get deployment/"*)
    if [[ -f $TEST_ROOT/updated ]]; then echo 5; else echo 4; fi ;;
  "create -f "*) echo "job/$(basename "$3" .yaml)" ;;
  "get job/sync "*)
    if [[ $SCENARIO == sync-error ]]; then echo Failed; else echo Complete; fi ;;
  "get job/migrate "*) echo Complete ;;
  "rollout status deployment/chy-finance "*)
    if [[ $SCENARIO == bad-rollout && -f $TEST_ROOT/updated && ! -f $TEST_ROOT/failed ]]; then
      touch "$TEST_ROOT/failed"
      exit 1
    fi ;;
  "rollout status "*|"rollout undo "*|"set image "*) ;;
  *) echo "Unexpected kubectl command: $*" >&2; exit 81 ;;
esac
DOUBLE
chmod +x "$TEST_ROOT/kubectl"
[[ $(command -v kubectl) == "$TEST_ROOT/kubectl" ]]
assert_failure() {
  if bash release.sh "$1" > /dev/null 2>&1; then
    echo "Expected failure in scenario $SCENARIO" >&2
    exit 1
  fi
}
log="$TEST_ROOT/calls"
export SCENARIO=preflight
IMAGE='ghcr.io/example/chy-gateway:latest' assert_failure release
[[ ! -f $log ]]
CHY_KUBE_CONTEXT=unreviewed assert_failure release
[[ $(wc -l < "$log") == 2 ]]
export SCENARIO=sync-error
assert_failure release
grep -q 'get job/sync ' "$log"
[[ ! -f $TEST_ROOT/updated ]]
export SCENARIO=bad-rollout
assert_failure release
[[ $(grep -c 'rollout undo .* --to-revision=4' "$log") == 4 ]]
rm -f "$TEST_ROOT/updated"
export SCENARIO=success
: > "$log"
bash release.sh release > /dev/null
[[ $(grep -c 'create -f ' "$log") == 2 && -f "$TEST_ROOT/updated" ]]
[[ $(grep -c 'rollout status .* --timeout=12m' "$log") == 4 ]]
: > "$log"
bash release.sh restore-image > /dev/null
[[ $(grep -c 'set image .* chy=' "$log") == 4 ]]
if grep -Eq 'apply |create -f |rollout undo ' "$log"; then exit 1; fi
echo 'Release preflight, job failure, rollback, rollout and image restore checks passed.'
