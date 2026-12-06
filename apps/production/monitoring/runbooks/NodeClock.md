# NodeClock

Three alerts in one file, `node-clock.yaml` (activescott/home-infra-k8s-flux#588). They watch
the clock of the cluster node, which has no hardware clock worth trusting: without an NTP
client it drifted 102 s in 34 days, and Stalwart's TOTP check (30 s steps) rejected correct
codes.

The `nas` host is provisioned by `provision-debian.sh` in home-infra-private, which installs
chrony and fails the run when NTP is not working.

## Do not measure the node's clock with the node's own tools

Prometheus and Loki run on this node. `time() - node_time_seconds`, a Loki ingest timestamp
and any `date` run on the node are all read from the clock being judged, so they agree with
it and can never show drift. The first diagnosis of this incident was retracted for that
reason. Compare against a source off the node:

```sh
# Run on the node, then compare with the same command on a laptop. Both print UTC.
date -u
curl -sI https://github.com | sed -n 's/^[Dd]ate: //p'
curl -sI https://www.google.com | sed -n 's/^[Dd]ate: //p'
```

The `Date` header has one-second resolution and a network delay of under a second, so a
difference of more than 2 s is real. The alerts use the kernel's own flags instead:
`node_timex_sync_status` (0 = no daemon has synchronised the clock) and
`node_timex_maxerror_seconds` (the kernel's bound on the error, 16 s once unsynchronised,
about 0.02 s under chrony). `node_timex_offset_seconds` is not used: it was 0 for the whole
incident, because only a daemon that feeds the kernel's PLL sets it.

## Triage on the node

Read-only; report what you find and stop.

```sh
timedatectl                       # "System clock synchronized: yes" and "NTP service: active"
systemctl is-active chrony        # active
systemctl is-active systemd-timesyncd ntp  # only one time-sync daemon should be active
chronyc tracking                  # Leap status: Normal; System time: seconds off NTP time
chronyc sources -v                # a source marked ^* and a non-zero Reach
```

`command not found` for `chronyc`, or `Unit chrony.service could not be found`, means no NTP
client is installed. That was the 2026-12-06 incident.

## NodeClockNotSynchronised

The kernel has reported the clock unsynchronised for 15 minutes. Either no NTP daemon is
installed or running, or it has no reachable source. The clock may already be off by more
than a TOTP step (30 s), so a login failing with a correct code is a symptom.

If chrony is installed and running, check `chronyc sources -v`: Reach `0` on every source
means the node cannot reach NTP (UDP 123 out, or DNS). If chrony is missing, install it. This
is a change to the host, so it goes through Scott or the provisioner, and the fix is also
made in `provision-debian.sh` so a rebuilt host has it:

```sh
sudo apt-get install -y chrony
sudo chronyc makestep             # step the clock now instead of slewing over hours
chronyc tracking                  # System time: a fraction of a second
timedatectl                       # System clock synchronized: yes
```

`makestep` moves the clock at once. After a step of minutes, confirm the k3s node is Ready
and pods are not restarting. Then repeat the `Date` header comparison above from an
independent machine. The alert resolves about a minute after `node_timex_sync_status` returns
to 1.

## NodeClockErrorBoundHigh

The kernel's error bound has been over 1 s for 15 minutes. A sync daemon may be running, but
no source has answered recently, so the clock is no longer known to be correct. Same triage
as above, starting with `chronyc sources -v`. If NodeClockNotSynchronised fires too, fix that
one first.

## NodeClockMetricsAbsent

Prometheus has had no `node_timex_sync_status{node="nas"}` series for an hour, so the two
alerts above are blind. The `timex` collector is on by default in node-exporter; check that
the node-exporter pod is running and that `up{node="nas"}` is 1, and that nobody added
`--no-collector.timex` to its arguments in `prometheus/helmrelease.yaml`. A changed `node`
label on the series also does this: compare with `node_timex_sync_status` unfiltered.

## Checking that these alerts still work

Prometheus evaluates no rules, so a past window can be replayed against the rule's query with
`scripts/replay-alert-rule.sh` (it needs a Grafana Viewer token in `GRAFANA_TOKEN`):

```sh
./scripts/replay-alert-rule.sh apps/production/monitoring/grafana/alerting/rules/node-clock.yaml \
  NodeClockNotSynchronised 2026-11-03T00:00:00Z 2026-12-06T18:00:00Z
```

That window is the incident: the script exits 0 and reports the rule firing for the whole
window. The clock was fixed at about 18:40Z on 2026-12-06. A forced test of the live rule is
not possible without stopping NTP on a node, so do not stop chrony to try it.
