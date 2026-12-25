# infrastructure/prod/controllers/cert-manager

This installs and manages cert-manager installation in the kubernetes cluster.

## Usage / How it works

For willeke.com (google domains)

- DNS entry:
  - Lets Encrypt's HTTP01 challenge type challenges over HTTP at the domain that a cert is being requested for. This domain must already be in DNS resolving to the cluster's public IP.
  - We do that by using DynamicDNS in OPNsense at https://10.x.x.x/ui/dyndns/. Get a token for that at https://domains.google.com/registrar/willeke.com/security
  - NOTE: trying to just put in cname of k8s.activescott.com and only updating that one with DDNS.
- In the firewall's public IP, ports 80 and 443 are forwarded to the k8s cluster (https://10.x.x.x/firewall_nat.php).
  - This allows the cert-manager http01 solver to solve ACME challenges for lets encrypt.
  - cert-manager temporarily stands up a pod and ingress-related resources to respond to the challenge.

## How it is installed

`helmrelease.yaml` installs the cert-manager Helm chart through Flux's helm-controller, as
[cert-manager documents for Flux](https://cert-manager.io/docs/installation/continuous-deployment-and-gitops/):
an OCI `HelmRepository` plus a `HelmRelease` with `crds.enabled: true`. Renovate bumps the chart
`version` like any other chart.

`clusters/nas1/cert-manager.yaml` reconciles this directory, and `infra-configs` waits for it
(`dependsOn`), because the ClusterIssuers in `infrastructure/prod/configs/cert-manager-clusterissuers`
and every Certificate need the CRDs. The chart keeps the CRDs if the release is ever uninstalled.

## One-time migration from the vendored manifest

Before this change, `infra-configs` applied a vendored `cert-manager.yaml`. Its inventory owns all
46 cert-manager objects, the CRDs and the Namespace included. Two things go wrong if this merges
without preparation:

- `infra-configs` prunes anything that left its inventory. Pruning the CRDs deletes every
  Certificate and ClusterIssuer in the cluster.
- Helm refuses to install over objects it does not own
  (`exists and cannot be imported into the current release`).

The chart renders the same names and Deployment selectors as the vendored manifest (checked with
`helm template` against v1.21.3: 47 objects in the old manifest, all present in the chart except the
Namespace, which `namespace.yaml` keeps). The chart adds a post-install `startupapicheck` Job, ServiceAccount, Role
and RoleBinding that Helm deletes after the check. So the existing objects can be adopted in place.

Run this with cluster access before merging the PR:

```bash
SEL='app.kubernetes.io/instance=cert-manager'
KINDS='crd,clusterrole,clusterrolebinding,validatingwebhookconfiguration,mutatingwebhookconfiguration,deployment,service,serviceaccount,role,rolebinding'

# 1. Count what will be adopted. Expect 46 lines.
kubectl get "$KINDS" -A -l "$SEL" -o name | wc -l

# 2. Mark each object as owned by the Helm release the HelmRelease will create, and tell Flux not to prune it.
kubectl annotate "$KINDS" -A -l "$SEL" --overwrite \
  meta.helm.sh/release-name=cert-manager \
  meta.helm.sh/release-namespace=cert-manager \
  kustomize.toolkit.fluxcd.io/prune=disabled
kubectl label "$KINDS" -A -l "$SEL" --overwrite app.kubernetes.io/managed-by=Helm

# 3. The Namespace has no instance label, so protect it separately.
kubectl annotate namespace cert-manager --overwrite kustomize.toolkit.fluxcd.io/prune=disabled
```

Merge. Then watch `flux get kustomization cert-manager infra-configs` and `flux get helmrelease -n cert-manager cert-manager`.
The Deployments roll once as Helm applies its template, so expect about a minute with one controller
pod restarting. Certificates keep serving during that.

If the HelmRelease fails with an ownership error, an object missed step 2. The error names it:
annotate and label that object as above, then `flux reconcile helmrelease -n cert-manager cert-manager`.

After the HelmRelease is Ready, the prune-disabled annotations are harmless and can stay.

Rollback is untested. Reverting the PR removes the HelmRelease, and Helm then uninstalls the chart's
objects (it keeps the CRDs). Re-applying the vendored manifest recreates the rest, but test that on a
scratch cluster before relying on it.
