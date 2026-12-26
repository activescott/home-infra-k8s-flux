# Grafana-managed alerting

Every alert rule for the cluster lives here, as a Grafana alert-rule provisioning file. Every
notification goes to `dreamwright-alerts`, or to `dreamwright-alerts-critical` when the alert is
`severity=critical`. Both fan out to the Dreamwright alerts Slack channel, the Telegram chat
Alertmanager posted to before #537 (#537 decision on #539: one alerting system, not one
destination) and Pushover; see Pushover below for how the two differ. Prometheus now evaluates no
rules and Alertmanager is off.

Prometheus's `ALERTS` series went with them. A dashboard panel that shows alerts is an
`alertlist` panel filtered by labels (`alertInstanceLabelFilter`), as on the email, fernfiles,
gpupoet and tinkerbell dashboards.

| File                 | What it provisions                                                            |
| -------------------- | ----------------------------------------------------------------------------- |
| `notifications.yaml` | The `dreamwright-alerts` and `dreamwright-alerts-critical` contact points and the policy tree |
| `rules/<group>.yaml` | One rule group each, all in the `nas1` folder, evaluated every 1m             |

## How it gets into Grafana

`configMapGenerator` in `../kustomization.yaml` packs these files into two ConfigMaps labelled
`grafana_alert=1`. The chart's alerts sidecar (`sidecar.alerts` in `../helmrelease.yaml`)
writes them to `/etc/grafana/provisioning/alerting` and calls Grafana's alerting provisioning
reload. A new file under `rules/` must also be listed in `../kustomization.yaml`, or it never
reaches Grafana.

Rules provisioned from a file can't be edited in the Grafana UI or through the API, and the
same goes for the contact point and the policy tree. Change the file here.

## Writing a rule

Copy an existing rule. Each one has the same shape:

- `query`: the PromQL, an instant query against the Prometheus datasource
  (`PBFA97CFB590B2093`).
- `firing`: `is_number($query) || is_nan($query) || is_inf($query)`, which fires for every series
  the query returns, the way a Prometheus rule does. Put the threshold in the PromQL (`> 0`),
  not in a Grafana expression.
- `noDataState: OK` and `missing_series_evals_to_resolve: 1`: an empty result or a series that
  disappears resolves the alert, again like Prometheus.
- `execErrState: Error`: if Prometheus can't be queried, Grafana fires a `DatasourceError`
  alert in place of the rule. Prometheus had no equivalent: it stayed silent when it could not
  evaluate.

Templates in annotations differ from Prometheus in three ways:

- `$value` is a string of every query's labels and value, not a number. Use
  `$values.query.Value`.
- There is no `query` function. A template can't run a second query.
- Grafana expands environment variables in labels, so a literal `$` in a label has to be
  written `$$`. Annotations and the query under `data` are not expanded, so `{{ $labels.x }}`
  stays as it is. Grafana 13.2 behaves this way; check again after a Grafana major.

Rule names stay project-qualified (`FernfilesPodNotReady`, not `PodNotReady`). The policy
groups by folder and alert name, so two rules with one name share a notification.

## The Slack webhook

The webhook URL is in `../.env.secret.grafana-alerts-slack.encrypted` (key `webhook_url`).
It reaches Grafana as `GRAFANA_ALERTS_SLACK_WEBHOOK_URL` (`envValueFrom` in
`../helmrelease.yaml`), and Grafana substitutes it into `notifications.yaml`. To set or rotate
it:

```
./scripts/onepassword-secrets.mts edit apps/production/monitoring/grafana/.env.secret.grafana-alerts-slack.encrypted
```

Grafana reads environment variables only at startup, so a new value takes effect once the
Grafana pod restarts.

## The Telegram bot

The bot token and chat ID are in `../.env.secret.grafana-alerts-telegram.encrypted` (keys
`bot_token` and `chat_id`) -- the same ones Alertmanager used before #537, reused rather than
regenerated. They reach Grafana as `GRAFANA_ALERTS_TELEGRAM_BOT_TOKEN` and
`GRAFANA_ALERTS_TELEGRAM_CHAT_ID` (`envValueFrom` in `../helmrelease.yaml`), and Grafana
substitutes them into `notifications.yaml`. To set or rotate them:

```
./scripts/onepassword-secrets.mts edit apps/production/monitoring/grafana/.env.secret.grafana-alerts-telegram.encrypted
```

Grafana reads environment variables only at startup, so a new value takes effect once the
Grafana pod restarts.

## Checking a change locally

`kustomize build apps/production --enable-helm` checks that the ConfigMaps build. To check
that Grafana accepts the files, provision them into a throwaway Grafana with no network. The
Docker daemon here is remote, so copy files in rather than bind-mounting them:

```
docker create --name grafana-alerting-check --network none \
  -e GRAFANA_ALERTS_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T0/B0/local \
  -e GRAFANA_ALERTS_TELEGRAM_BOT_TOKEN=local \
  -e GRAFANA_ALERTS_TELEGRAM_CHAT_ID=510755639 \
  grafana/grafana:<version>
docker cp apps/production/monitoring/grafana/alerting/rules/. grafana-alerting-check:/etc/grafana/provisioning/alerting/
docker cp apps/production/monitoring/grafana/alerting/notifications.yaml grafana-alerting-check:/etc/grafana/provisioning/alerting/
# plus a file in provisioning/datasources/ declaring a Prometheus datasource with uid PBFA97CFB590B2093
docker start grafana-alerting-check
docker logs grafana-alerting-check 2>&1 | grep provisioning.alerting
docker exec grafana-alerting-check wget -Y off -qO- http://admin:admin@127.0.0.1:3000/api/v1/provisioning/alert-rules
```

Expect `finished to provision alerting` in the log and every rule in the API response. Grafana
accepts a broken annotation template without complaint (it stored `{{ $$labels.x }}` as is), so
read the annotations in that response too.

## Pushover

Pushover is how a critical alert wakes Scott through iPhone Focus. Two contact points use it:

- `dreamwright-alerts` (every alert that is not critical) sends at priority 0. It is an ordinary
  notification, so Focus filters it. Pushover must not be in any Focus's allowed apps.
- `dreamwright-alerts-critical` (every `severity=critical` alert, by the route in
  `notifications.yaml`) also sends Slack and Telegram, and Pushover at priority 2. On iOS that
  arrives as a Critical Alert, which passes Focus and the silent switch, and Pushover repeats it
  every 60 s until it is acknowledged in the app or 3600 s pass. The iOS setting Settings >
  Notifications > Pushover > Critical Alerts must be on.

The application token and user key are in `../.env.secret.grafana-alerts-pushover.encrypted` (keys
`api_token` and `user_key`). They reach Grafana as `GRAFANA_ALERTS_PUSHOVER_API_TOKEN` and
`GRAFANA_ALERTS_PUSHOVER_USER_KEY` (`envValueFrom` in `../helmrelease.yaml`). To set or rotate them:

```
./scripts/onepassword-secrets.mts edit apps/production/monitoring/grafana/.env.secret.grafana-alerts-pushover.encrypted
```

Grafana reads environment variables only at startup, so a new value takes effect once the Grafana
pod restarts. A rule must carry `severity: critical` to wake anyone; a rule with no severity label
goes out at priority 0.
