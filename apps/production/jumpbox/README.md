# jumpbox

An sshd that Olya, running on the Dreamwright agents host in AWS, uses to reach what olya-0 reaches from inside the cluster: read-only `kubectl` on nas1, Grafana, gpupoet's and job-accelerator's Postgres, debeth, debprime, pve-new, nas and mac-mini over SSH (ping-poet/dreamwright#123). Phoenix is not routed through here, because `phoenix.activescott.com` is public.

Loki and Prometheus are not reachable directly, though olya-0 reaches both. Neither has auth: Prometheus runs with `web.enable-lifecycle` and the remote-write receiver, so a key holder could stop it or write fake series, and Loki's delete API could erase this box's own login records. Queries go through Grafana's datasources instead, which needs a login.

It accepts one user, `abc`, with a key from [authorized_keys](authorized_keys) and nothing else. A session can run `kubectl` (as the `jumpbox` ServiceAccount, the same read-only access as olya-0, see [jumpbox-rbac.yaml](jumpbox-rbac.yaml)), `curl` and `jq`, and can forward only to the destinations in `PermitOpen` in [sshd_config](sshd_config).

Unlike olya's ClusterRole, `jumpbox-read` writes its rules out instead of aggregating `view`: because this sshd is reachable from the WAN, what it can do with `kubectl` should only ever change via a commit here, not by a Helm chart later labelling a new ClusterRole `aggregate-to-view` (activescott/home-infra-k8s-flux#380).

## How a connection gets here

The agents host connects to the home WAN address on the port OPNsense forwards to `10.1.111.20:2222`, which is this Service's ServiceLB address. Two allowlists apply: the OPNsense rule (WAN only), and `loadBalancerSourceRanges` in [jumpbox-service.yaml](jumpbox-service.yaml), which admits the old agents host EIP and dw-olya (10.1.111.36), the VM Olya runs on now. dw-olya reaches `10.1.111.20:2222` over the LAN; any other LAN address is refused. The Service has no NodePort, because a NodePort would skip that check.

## Olya's ssh config

On the agents host, with the WAN port as forwarded in OPNsense (2222 below). The key lives in the host's ssh-agent, and the VM's system ssh config already sets `IdentityAgent` and a `ProxyCommand`, so no `IdentityFile` is needed here. The authorized key is the host agent's `dreamwright-default` key.

```
Host nas1-jump
  HostName wan.activescott.com
  Port 2222
  User abc
  HostKeyAlias nas1-jump
  ExitOnForwardFailure yes
  ServerAliveInterval 30

Host debeth
  HostName 10.1.111.25
  ProxyJump nas1-jump

Host debprime
  HostName 10.1.111.15
  User root
  ProxyJump nas1-jump

Host pve-new
  HostName 10.1.111.16
  User root
  ProxyJump nas1-jump

Host win-test
  HostName 10.1.111.37
  ProxyJump nas1-jump

Host nas
  HostName 10.1.111.10
  User olya
  ProxyJump nas1-jump

Host mac-mini
  HostName 10.1.111.7
  User olya
  ProxyJump nas1-jump
```

`debeth`'s `User` and `IdentityFile` are the ones olya-0 uses today; that key has to be on the agents host as well. `HostName` must stay `10.1.111.25` (`10.1.111.15` for `debprime`, `10.1.111.16` for `pve-new`, `10.1.111.37` for `win-test`, `10.1.111.10` for `nas`, `10.1.111.7` for `mac-mini`), because `PermitOpen` matches the address the client asks for and refuses anything else.

The host key is generated on the pod's first start and kept on the `jumpbox-hostkeys` volume. Its fingerprint is logged on every start, so check the first `known_hosts` entry against Loki rather than trusting it on first use:

```
{namespace="jumpbox"} |= "ED25519"
```

## Using it

```bash
ssh nas1-jump kubectl get pods -A
ssh debeth sudo -n /usr/local/sbin/eth-logs
```

Grafana through a local forward, then at `http://localhost:3000` on the agents host:

```bash
ssh -N -L 3000:grafana.monitoring.svc:80 nas1-jump
```

Olya authenticates to Grafana with a token for a Grafana service account with the Viewer role, which is enough to run Loki and Prometheus queries through the datasource proxy. Git cannot mint that token, so Scott creates it by hand: in Grafana, Administration > Users and access > Service accounts, add one named `olya-jumpbox` with role Viewer, add a token, and put it on the agents host.

gpupoet's Postgres goes through a local forward too, logging in as the read-only `olya_ro` role (activescott/home-infra-k8s-flux#490). The password is set on the agents host by hand as `PGPASSWORD`; it is not in this repo:

```bash
ssh -N -L 15432:db.gpupoet-prod.svc:5432 nas1-jump
PGHOST=127.0.0.1 PGPORT=15432 PGDATABASE=gpu_agent PGUSER=olya_ro psql
```

job-accelerator's Postgres is the same, with its own `olya_ro` role and password (activescott/home-infra-k8s-flux#535). Every login as `olya_ro` there posts an FYI to the Dreamwright alerts Slack channel and Telegram (`OlyaRoJobAcceleratorDbConnection`):

```bash
ssh -N -L 15433:db.job-accelerator-prod.svc:5432 nas1-jump
PGHOST=127.0.0.1 PGPORT=15433 PGDATABASE=jobaccelerator PGUSER=olya_ro psql
```

The target names must be written exactly as above, since that is what `PermitOpen` lists. A forward refused as `administratively prohibited` is `PermitOpen`; one that hangs is the NetworkPolicy in [jumpbox-networkpolicy.yaml](jumpbox-networkpolicy.yaml).

## Changing the key

Edit [authorized_keys](authorized_keys), one public key per line, and merge. The ConfigMap's name changes with its content, so the pod restarts onto the new list and a deleted key stops working. Until a real key is there the file holds only a comment and every login is refused.

## Why sshd runs without the image's init

The image is `lscr.io/linuxserver/openssh-server`, chosen because it ships sshd, `curl`, `jq` and `bash` on a maintained Alpine base with no image to build. Its s6 init is bypassed and sshd runs directly as `abc`. The init copies `sshd_config` onto the volume once and only ever appends to `authorized_keys`, so git would stop being what is enforced, and it sends sshd's log to a file instead of stdout. Running sshd as `abc` also means it cannot log anyone in as root. `kubectl` is copied in by an init container from `alpine/kubectl`, the pin Renovate already keeps within the API server's version skew.

Logs are in Loki under `{namespace="jumpbox"}`; with `LogLevel VERBOSE` each login names the key fingerprint it used.
