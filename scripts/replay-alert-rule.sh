#!/usr/bin/env bash
set -euo pipefail

# Replays one Grafana alert rule's query over a past window and reports when it
# would have been firing. Prometheus evaluates no rules here, so this is the check
# that a rule would have caught an incident that already happened.
#
# Usage: GRAFANA_TOKEN=<Viewer service-account token> \
#          ./scripts/replay-alert-rule.sh <rule-file> <alert title> <start> <end> [step]
#   start, end: RFC 3339 or epoch seconds. step: default 5m.
#
# Exits 1 when the rule is not in the file, or when its query returns nothing in the
# window (it would not have fired). Prints the longest unbroken firing stretch, to
# compare with the rule's `for`.

if [ "$#" -lt 4 ]; then
  echo "usage: GRAFANA_TOKEN=... $0 <rule-file> <alert title> <start> <end> [step]" >&2
  exit 2
fi
file="$1" title="$2" start="$3" end="$4" step="${5:-5m}"
: "${GRAFANA_TOKEN:?set GRAFANA_TOKEN to a Grafana Viewer service-account token}"
base="https://grafana.activescott.com/api/datasources/proxy/uid/PBFA97CFB590B2093/api/v1/query_range"

expr="$(TITLE="$title" yq '.groups[].rules[] | select(.title == strenv(TITLE)) | .data[] | select(.refId == "query") | .model.expr' "$file")"
if [ -z "$expr" ] || [ "$expr" = "null" ]; then
  echo "FAIL: no rule titled '$title' in $file. Add it, then rerun." >&2
  exit 1
fi
for_dur="$(TITLE="$title" yq '.groups[].rules[] | select(.title == strenv(TITLE)) | .for' "$file")"
echo "rule:  $title (for: $for_dur)"
echo "query: $expr"

to_epoch() { case "$1" in *[!0-9.]*) date -u -d "$1" +%s ;; *) echo "$1" ;; esac; }
step_s="$(case "$step" in *m) echo $((${step%m} * 60)) ;; *h) echo $((${step%h} * 3600)) ;; *s) echo "${step%s}" ;; *) echo "$step" ;; esac)"

resp="$(curl -sf -H "Authorization: Bearer $GRAFANA_TOKEN" -G \
  --data-urlencode "query=$expr" \
  --data-urlencode "start=$(to_epoch "$start")" --data-urlencode "end=$(to_epoch "$end")" \
  --data-urlencode "step=$step" "$base")"

# One line per series: samples where the expression held, and the longest run of
# consecutive samples (the rule's `for` has to fit inside it).
echo "$resp" | jq -r --argjson step "$step_s" '
  if .status != "success" then error("query failed: \(.error // .)") else . end
  | .data.result[]
  | .values as $v
  | ([$v[] | .[0]] | . as $t
      | reduce range(0; length) as $i ({best: 0, cur: 0, first: null, bestfirst: null};
          if $i > 0 and ($t[$i] - $t[$i-1]) == $step then .cur += 1 else .cur = 1 | .first = $t[$i] end
          | if .cur > .best then .best = .cur | .bestfirst = .first else . end)) as $r
  | "series \(.metric | del(.__name__) | tojson)\n  firing samples: \($v | length), first \($v[0][0] | todate), last \($v[-1][0] | todate)\n  longest unbroken stretch: \(($r.best - 1) * $step / 60 | floor) min from \($r.bestfirst | todate)"
' | tee /tmp/replay-alert-rule.$$ >&2
if [ ! -s /tmp/replay-alert-rule.$$ ]; then
  rm -f /tmp/replay-alert-rule.$$
  echo "FAIL: '$title' returned nothing between $start and $end, so it would not have fired." >&2
  exit 1
fi
rm -f /tmp/replay-alert-rule.$$
echo "PASS: '$title' would have fired between $start and $end."
