#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source scripts/env.sh
export BASKULE_K8S_NAMESPACE=${BASKULE_K8S_NAMESPACE:-baskule}
export BASKULE_K8S_RELEASE=${BASKULE_K8S_RELEASE:-baskule}
export PATH="$HOME/.local/bin:$PATH"
if [[ ${1:-} == lint ]]; then
  s3=(--set s3.endpoint=https://s3.example.test --set s3.bucket=test --set s3.existingSecret=bucket)
  helm lint deploy/helm/baskule "${s3[@]}"
  helm template baskule deploy/helm/baskule "${s3[@]}" >/dev/null
  helm template baskule deploy/helm/baskule --set s3.endpoint=https://s3.example.test --set s3.bucket=test --set s3.accessKeyId=test --set s3.secretAccessKey=test >/dev/null
  helm template baskule deploy/helm/baskule --set gcs.bucket=test --set gcs.serviceAccountName=runtime >/dev/null
  helm template baskule deploy/helm/baskule "${s3[@]}" --set existingSecret=platform --set publicUrl=https://baskule.example.test --set exposure.mode=ingress >/dev/null
  helm template baskule deploy/helm/baskule "${s3[@]}" --set publicUrl=https://baskule.example.test --set exposure.mode=gateway --set exposure.gateway.name=edge >/dev/null
  for invalid in typo=true rustfs.enabled=true s3.typo=true global.image.typo=true exposure.mode=ingress exposure.mode=gateway s3.bucket= s3.existingSecret= workerd.terminationGracePeriodSeconds=19; do
    if helm template baskule deploy/helm/baskule "${s3[@]}" --set exposure.gateway.name=edge --set "$invalid" >/dev/null 2>&1; then
      echo "Expected chart schema to reject $invalid" >&2; exit 1
    fi
  done
  if helm template baskule deploy/helm/baskule >/dev/null 2>&1; then
    echo 'Expected chart rendering to reject missing S3 configuration' >&2; exit 1
  fi
  for invalid_url in http://0.0.0.0 http://[::] http://LOCALHOST; do
    for mode in ingress gateway; do
      if helm template baskule deploy/helm/baskule "${s3[@]}" --set exposure.gateway.name=edge --set exposure.mode="$mode" --set-string publicUrl="$invalid_url" >/dev/null 2>&1; then
        echo "Expected chart schema to reject $invalid_url for $mode" >&2; exit 1
      fi
    done
  done
  exit
fi
export BASKULE_K8S_EVIDENCE="${BASKULE_K8S_EVIDENCE:-$root/.run/evidence/kind/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$BASKULE_K8S_EVIDENCE"
cluster="baskule-k8s-$(date -u +%s)"
export KUBECONFIG="$BASKULE_K8S_EVIDENCE/kubeconfig.private"
umask 077
cleanup() {
  status=$?
  kubectl -n "$BASKULE_K8S_NAMESPACE" get events --sort-by=.lastTimestamp > "$BASKULE_K8S_EVIDENCE/events.txt" 2>/dev/null || true
  if (( status != 0 )); then
    kubectl -n "$BASKULE_K8S_NAMESPACE" logs -l "app.kubernetes.io/instance=$BASKULE_K8S_RELEASE,app.kubernetes.io/component=workerd" \
      --prefix --tail=250 --request-timeout=8s 2>/dev/null |
      sed -E '/Token:|Pairing URL:|App link:/d; /[█▀▄]/d' > "$BASKULE_K8S_EVIDENCE/workerd-failure.log" || true
  fi
  kind delete cluster --name "$cluster" >> "$BASKULE_K8S_EVIDENCE/cleanup.log" 2>&1 || true
  rm -f "$KUBECONFIG"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cat > "$BASKULE_K8S_EVIDENCE/kind.yaml" <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking: {disableDefaultCNI: true}
nodes:
  - {role: control-plane}
  - {role: worker}
  - {role: worker}
YAML
# Do not --wait here: Ready depends on installing the CNI below.
kind create cluster --name "$cluster" --config "$BASKULE_K8S_EVIDENCE/kind.yaml" > "$BASKULE_K8S_EVIDENCE/cluster-create.log" 2>&1
kubectl apply -f https://raw.githubusercontent.com/projectcalico/calico/v3.31.0/manifests/calico.yaml > "$BASKULE_K8S_EVIDENCE/calico-install.log"
kubectl wait --for=condition=Ready nodes --all --timeout=180s
registry=${BASKULE_K8S_REGISTRY:-ghcr.io/baskule-kubernetes-test}
export BASKULE_K8S_REGISTRY="$registry"
export BASKULE_K8S_TAG=${BASKULE_K8S_TAG:-kubernetes}
for name in workerd computerd computer; do
  docker tag "baskule-$name:$BASKULE_K8S_TAG" "$registry/baskule-$name:$BASKULE_K8S_TAG"
  kind load docker-image --name "$cluster" --nodes "$cluster-worker,$cluster-worker2" "$registry/baskule-$name:$BASKULE_K8S_TAG" >> "$BASKULE_K8S_EVIDENCE/image-load.log" 2>&1
done
# Hosted CI has two CPUs; keep room for the control plane and workerd. These
# functional checks do not need the production computer's full resource limits.
if [[ -z ${BASKULE_K8S_VALUES:-} ]]; then
  export BASKULE_K8S_VALUES="$BASKULE_K8S_EVIDENCE/values.yaml"
  printf 'computers:\n  cpus: "1"\n  memory: 1Gi\n' > "$BASKULE_K8S_VALUES"
fi
# Test-only S3 fixture. It is never part of the Helm chart/package.
kubectl create namespace "$BASKULE_K8S_NAMESPACE" >/dev/null
platform_secret="$BASKULE_K8S_RELEASE-secrets"
kubectl -n "$BASKULE_K8S_NAMESPACE" create secret generic "$platform_secret" \
  --from-literal=COMPUTERD_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=SETUP_TOKEN="$(openssl rand -hex 32)" >/dev/null
kubectl -n "$BASKULE_K8S_NAMESPACE" label secret "$platform_secret" app.kubernetes.io/managed-by=Helm >/dev/null
kubectl -n "$BASKULE_K8S_NAMESPACE" annotate secret "$platform_secret" \
  "meta.helm.sh/release-name=$BASKULE_K8S_RELEASE" "meta.helm.sh/release-namespace=$BASKULE_K8S_NAMESPACE" \
  helm.sh/resource-policy=keep >/dev/null
existing_tokens() {
  kubectl -n "$BASKULE_K8S_NAMESPACE" get secret "$platform_secret" -o json |
    jq -c '[.data.COMPUTERD_TOKEN, .data.SETUP_TOKEN]' | sha256sum
}
legacy_tokens=$(existing_tokens)
python3 - <<'PYFIXTURE' | kubectl -n "$BASKULE_K8S_NAMESPACE" apply -f - >/dev/null
import os
from pathlib import Path
print(Path('e2e/kubernetes-rustfs.yaml').read_text().replace('${BASKULE_K8S_RELEASE}', os.environ['BASKULE_K8S_RELEASE']))
PYFIXTURE
kubectl -n "$BASKULE_K8S_NAMESPACE" rollout status deployment/rustfs-fixture --timeout=180s
kubectl -n "$BASKULE_K8S_NAMESPACE" run fixture-bucket --restart=Never --image="$registry/baskule-workerd:$BASKULE_K8S_TAG" \
  --env=AWS_ACCESS_KEY_ID=baskule-kind-test --env=AWS_SECRET_ACCESS_KEY=baskule-kind-test-secret \
  --env=AWS_REGION=us-east-1 --env=AWS_ENDPOINT_URL=http://rustfs-fixture:3900 \
  --env=WORKERD_BUCKET_NAME=baskule-test --labels="app.kubernetes.io/instance=$BASKULE_K8S_RELEASE,app.kubernetes.io/component=deploy" \
  --command -- baskule-workerd-job create-bucket >/dev/null
kubectl -n "$BASKULE_K8S_NAMESPACE" wait --for=jsonpath='{.status.phase}'=Succeeded pod/fixture-bucket --timeout=120s
cat >> "$BASKULE_K8S_VALUES" <<'YAML'
s3:
  endpoint: http://rustfs-fixture:3900
  region: us-east-1
  bucket: baskule-test
  existingSecret: rustfs-fixture
YAML
export BASKULE_K8S_S3_FIXTURE=rustfs-fixture
bash e2e/kubernetes-install.sh
[[ $(existing_tokens) == "$legacy_tokens" ]]
kubectl -n "$BASKULE_K8S_NAMESPACE" get secret "$platform_secret" -o json |
  jq -e '.data.WORKERD_CLUSTER_KEY | @base64d | length == 64' >/dev/null
echo 'PASS Helm adds the missing cluster key to a kept Secret and preserves the existing tokens' | tee -a "$BASKULE_K8S_EVIDENCE/results.log"
