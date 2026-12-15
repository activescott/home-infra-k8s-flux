# Grafana

## Grafana major upgrades need a plugin re-pin

Grafana's Drilldown apps (Logs, Metrics, Traces, Profiles) are downloaded to
the PVC, not baked into the image, and Grafana never auto-updates a plugin
across a major version. A Grafana major upgrade therefore leaves plugin builds
behind that the new Grafana cannot load — the app renders "App not found" in
the browser while the API still reports it installed and enabled.

So when `spec.chart.spec.version` crosses a Grafana major (chart 11.x -> 13.x
carried Grafana 11 -> 13), also bump the pins in
`grafana.ini.plugins.preinstall` in the same change. Lookup and verification
commands: `../README.md`, "Step 4 (Grafana major upgrades only)".

## Dashboards

Dashboards under `dashboards/*.json` are provisioned by Flux. Edits made in the
Grafana UI or through the Grafana MCP server are reverted on the next reconcile
— change the JSON here instead.

### Vendored from grafana.com

`dashboards/k8s-views-global.json` (Kubernetes / Views / Global, uid
`k8s_views_global`) is grafana.com dashboard 15757, revision 46, byte for byte
except one change: the `job` template variable's `current` is `node-exporter`
instead of empty, so the memory panels (which query `node_memory_*{job="$job"}`)
show data on a fresh load. A link carrying `var-job=...` still overrides it.

The chart cannot set a variable default on a dashboard it downloads, which is why
this is a copy. To take a newer revision: download
`https://grafana.com/api/dashboards/15757/revisions/<n>/download`, set
`templating.list[name=job].current.text` and `.value` to `node-exporter`, and
check `diff` against the download shows only those two lines.

`dashboards/k8s-views-nodes.json` (uid `k8s_views_nodes`, grafana.com 15759, revision 40) and
`dashboards/k8s-views-pods.json` (uid `k8s_views_pods`, grafana.com 15760, revision 43) are the same
family, byte for byte. Neither needs the `job` change: Nodes has no `job` variable, and Pods' already
defaults to `kube-state-metrics`, which is the job its `kube_pod_info` queries need.

The earlier chart download left `/var/lib/grafana/dashboards/grafana-com/k8s-views-global.json`
on the PVC. Its provider is gone, so Grafana no longer reads it; delete it when convenient.
