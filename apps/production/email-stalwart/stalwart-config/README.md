# Declarative Stalwart configuration

`plan.ndjson` is applied by `stalwart-cli` from a Job in this namespace. Design and
rationale: [`docs/specs/stalwart-config-as-code/plan.md`](../../../../docs/specs/stalwart-config-as-code/plan.md).

```bash
./scripts/stalwart-apply plan                      # dry run, sends nothing
./scripts/stalwart-apply apply                     # config, via the API key
./scripts/stalwart-apply sieve-reconcile           # sync every account's Sieve script
./scripts/stalwart-apply snapshot <Object> [...]   # derive plan JSON from live state
./scripts/stalwart-apply query <Object> --fields name,...
./scripts/stalwart-apply cli <any-subcommand>      # escape hatch

# Fresh server only, before an API key can exist:
./scripts/stalwart-apply bootstrap                 # accounts, recovery-admin auth
./scripts/stalwart-apply apply-recovery            # config, recovery-admin auth
STALWART_APPLY_SECRET=stalwart-bootstrap-creds ./scripts/stalwart-apply query Account
```

`plan` and `apply` run whatever plan is **deployed**, not what is in your working tree.
Commit and let Flux reconcile first.

## Rebuilding this server from scratch

Runbook: [`docs/specs/stalwart-config-as-code/plan.md`](../../../../docs/specs/stalwart-config-as-code/plan.md).
Done once, on 2026-08-30, and the resulting server snapshot-diffed against the pre-rebuild
one at 11 object types, 11 identical, 0 differ.

The chicken-and-egg to remember: an API key is a credential **on an account**, so a fresh
store has no way to mint one. The first two applies authenticate as the recovery admin
(`bootstrap`, then `apply-recovery`); everything after that uses the key.

What never survives, by design: **API key secrets** (server-generated, unreadable) and
**passwords** (write-only). Both are re-set by hand afterwards.

## Only deltas from Stalwart's defaults belong here

A fresh Stalwart seeds its own defaults at first boot. This plan declares **only what we
deliberately differ on**, so it stays a statement of intent rather than a mirror of the
server — and so it does not fight upstream if their defaults change in a future version.
A rebuild is therefore: install, let it seed, then apply this.

Do not add an object just because it exists. `local`, `remote` and `dsn` are stock and are
deliberately absent.

## Why the `report` entries are here

The `report` **delivery schedule** is a genuine delta, twice over:

1. It went **missing** from this instance. v0.16.19 does seed it, and the seeding guard is
   all-or-nothing across virtual queues and delivery schedules, so nothing could have
   topped it up later — yet the virtual queue existed and the schedule did not. Three
   explanations were tested and rejected (dangling `queueId`, upstream omission at this
   tag, an aborted seeding loop). The cause is still unexplained, which is precisely why
   it is declared: whatever removed it once can remove it again, and now re-applying is a
   one-liner. Symptom was `WARN Strategy not found ... id = "report"` on every DMARC/TLS
   report send, with delivery silently falling back to a hardcoded default.
2. Its values differ from upstream's. Upstream uses custom retry `30m, 1h, 2h` and expiry
   `8 attempts`; this uses the default retry ladder and a 3-day TTL, chosen 2026-08-29.

The `report` **virtual queue** is stock and would otherwise be omitted. It is here solely
as the target of the `#vq-report` reference — `apply` resolves `#` references only against
objects declared in the same plan. Upserting it is a no-op.

## Archive-everything: what it does and how it is kept in place

Goal: every delivered message also lands in the account's archive mailbox, so deleting from
the Inbox — or iOS emptying Trash after its default seven days — does not destroy it. That
is not belt-and-braces: **iOS does not expose _Advanced_ at all for accounts installed from
a configuration profile**, so `Remove → Never` cannot be set by the people this server is
set up for. The server-side copy is the entire mechanism.

It costs no storage. `ingest.rs` takes a `Vec` of mailbox ids on a _single_ document, so
this is one message in two mailboxes, verified live as `mailboxId = [5, 0]`. Deleting from
the Inbox only untags one — `expunge.rs` destroys a message solely when
`mailboxes.len() == 1`.

**Declared here:** `Email.defaultFolders` (archive named `Archive`) and the `archive-all`
`SieveUserScript`.

**Applied per account by `stalwart-sieve-reconcile`**, a daily CronJob, because per-account
Sieve is the one thing the management API cannot reach — `Account` has no script field. It
impersonates over ManageSieve as `<target>%<impersonator>`.

The script targets the archive by **special-use role**, not by name:

```sieve
fileinto :copy :specialuse "\\Archive" :create "Archive";
```

Name-matching would silently create a _second_ mailbox for anyone who renamed theirs, and
start filing into that instead — a failure that looks like nothing at all.

The spam branch is load-bearing, not cosmetic. Stalwart files spam to Junk at
`ingest.rs:357` behind `mailbox_ids == [INBOX_ID]`, an **exact vector equality**, so any
`fileinto` breaks it and spam would land in the Inbox. The script therefore makes the Junk
decision itself, reproducing Stalwart's threshold exactly: `is_spam()` is
`spam_percentage >= 50`, and `spam_status()` maps Ham→1, MaybeSpam(pct)→`((pct*10) as
i64).clamp(2,9)`, Spam→10, Unknown→0 — so `spamtest >= 5` matches at every boundary. Spam
is deliberately _not_ archived, so emptying Junk actually frees it.

**Apple Mail displays it as "Archive" regardless of the server-side name**, because clients
show special-use mailboxes under their own standard names. Marking it `\All` would let it
show as "All Mail" the way Gmail does, but Stalwart's `SpecialUse` enum has no `All` variant.

**Sent is deliberately not covered.** `APPEND` has no Sieve path, so mail you compose lives in
its Sent mailbox only. That is a non-goal rather than a gap: the point of archive-everything is
that _delivered_ mail survives a client deleting it, and nothing deletes Sent behind your back.

## Sieve scripts are validated on create

Stalwart compiles a script when the object is **created**, not when configuration is built
at startup. A broken script fails the `apply` loudly:

```
✗ upsert SieveUserScript: error: invalidProperties |
  Failed to compile user Sieve script: Undeclared capability 'relational' at line 10, column 13
```

That is exactly how the missing `relational` require was caught — `:value "ge"` is RFC 5231.
It also means the plan **cannot publish an uncompilable script**, which removes the failure
mode this work was most exposed to: a script that breaks delivery for whoever activates it.

## Adding to the plan

Derive the JSON, never hand-write it. The encodings are not guessable — `expiry` and
`retry` are `@type`-tagged unions, durations are milliseconds, and `intervals` is a **map
keyed by stringified index**, not an array:

```json
"retry":{"@type":"Custom","intervals":{"0":{"duration":900000},"1":{"duration":1800000}}}
```

So: change it in the admin UI, snapshot it, diff against the default, and keep only what
differs.

```bash
./scripts/stalwart-apply snapshot MtaVirtualQueue MtaDeliverySchedule
```

`snapshot` emits exactly what `apply` consumes, with `#` references already wired, and
refuses to emit a dangling reference — it will tell you which type to add to the selection.

## Two exceptions to delta-only, both deliberate

- **`Email.defaultFolders` declares all six folders**, not just the archive rename. A
  JSON-pointer patch merges into an existing map but _creates_ one when nothing is stored —
  and a fresh server stores nothing, since the folders come from code defaults. The pointer
  patch therefore produced a map containing `archive` alone, which would have given every
  future account no Inbox, Sent, Drafts, Trash or Junk. Silently: the apply succeeded and
  the UI looked right.
- **Both tracers are declared.** A fresh server has only the stock `Log` tracer writing to a
  file, so nothing reaches stdout, nothing reaches Loki, and every log-derived alert is dead
  while the server looks healthy and quiet. The stdout tracer is added and the file one
  disabled — it cannot write anyway, because `/var/log/stalwart` does not exist in the image.

Both were found by rebuilding, not by reading. Neither was visible in a diff of the running
server against the plan, because the running server already had them.

## `requireClientRegistration` covers Stalwart's own UI too

`OidcProvider.requireClientRegistration` is `true`, so **every** OAuth client must be declared
here — including `stalwart-webui`, the client Stalwart's own admin and account UI uses against
its own OIDC provider. It is not exempt for being built in.

Setting that flag in Phase 8 without registering `stalwart-webui` broke admin login, and the
symptom pointed away from the cause: the password and TOTP were accepted, then the browser
raised a **native basic-auth dialog**. The log says exactly what happened, on adjacent lines:

```
INFO  Authentication successful (auth.success) ... accountName = "scott@willeke.com", accountId = 3
ERROR Authentication error   (auth.error)   ... details = "Invalid client registration."
```

Authentication succeeds; the _authorization_ step then rejects the unregistered client, and the
SPA falls back to basic auth, which the browser renders as a credential prompt. Anyone reading
that dialog will debug the password, TOTP, or the ingress — none of which is involved.

It stayed hidden because Phase 8's verification exercised webmail login, where the client
(`bulwark-webmail`) _was_ registered. **Turning on a registration requirement is not testable
against one client.** After changing anything on `OidcProvider`, log in through every UI that
speaks OIDC to this server, not just the one the change was for.

## Split-delivery relay for willeke.com family addresses

`willeke.com` is a shared family domain: `scott@willeke.com` is the only real mailbox on
this server, but Scott routinely sends to other `@willeke.com` addresses (his dad,
stepmom, wife, Micah's mailing list) that only exist on Google Workspace, the domain's
actual MX. Discovered 2026-08-31: Mail.app bounced a send to `micah@willeke.com` with
`Mailbox does not exist`, straight from Stalwart, before the message ever reached Google.

**Root cause.** `Domain.allowRelaying` (default `false`) governs what happens when a RCPT
address is in a domain Stalwart hosts (`willeke.com`) but doesn't resolve to a local
account. `false` means "reject outright" — correct for a domain Stalwart fully owns, wrong
here, because Stalwart deliberately owns only one mailbox on a domain Google is
authoritative for. The `google-willeke-com-relay` `MtaRoute` + `MtaOutboundStrategy
route/else` above already exist to handle exactly this kind of address, via
`smtp-relay.gmail.com` — but `route/else` only fires for domains Stalwart does _not_
consider local, so willeke.com siblings never reached it. `allowRelaying: true` is what
routes them there instead of rejecting.

**Why `allowRelaying: true` alone would be unsafe.** It has no authentication condition —
unlike the _other_ `allowRelaying` field (`MtaStageRcpt.allowRelaying`, for domains
Stalwart doesn't host at all), which defaults to `!is_empty(authenticated_as)`. Port 25 is
internet-reachable with no SMTP-level IP restriction (it has to be — that's how Google's
dual-delivery copy of Scott's own mail arrives). Flipping the domain flag alone would let
any anonymous sender on the internet `RCPT TO` a made-up `@willeke.com` address and have
Stalwart relay it out through `smtp-relay.gmail.com` using Scott's own smart-host
credentials — an open relay scoped to this domain, risking Google flagging/suspending that
relay account and delivering spam to real family mailboxes. DMARC/SPF/DKIM verification
does not cover this: those validate whether a _sender's claimed domain_ is authorized to
send as itself, not who's allowed to relay through Stalwart or who the recipient is. A
spammer using their own legitimately-authenticated domain sails through all three while
abusing the relay.

**The fix: gate the relay on authentication, not on a family-address allowlist.** The
`relay-guard` `SieveSystemScript`, wired via `MtaStageRcpt.script`, rejects any RCPT for
`willeke.com` where the address is not one of this server's own real mailboxes **and** the
session is unauthenticated:

```sieve
if envelope :domain :is "to" "willeke.com" {
    if eval "!key_exists('willeke-local-mailboxes', to_lowercase(envelope.to)) && is_empty(env.authenticated_as)" {
        reject "550 5.7.1 Relaying denied";
    }
}
```

(`eval` runs in the Sieve `env.*`/`envelope.*` namespace, not the bare `rcpt`/`authenticated_as`
names used by `MtaStageRcpt`'s own JSON `Expression` fields — different context, same server. Two
failed `apply`s to learn this the hard way: `Invalid variable or function name "rcpt_domain"`,
then `"is_local_address"`. The latter is real, but only in the _other_ expression engine —
`stalw.art/docs/sieve/reference` lists Sieve's own function set, which has `is_local_domain` but
no address-level equivalent. `key_exists` against a `MemoryLookupKey` list is the Sieve-native way
to do a membership check that isn't baked into the script text.)

**`willeke-local-mailboxes`** is a `MemoryLookupKey` list — "small, slow-changing set, consulted
from Sieve filters," per Stalwart's own description of the feature. Today it holds two records,
`scott@willeke.com` and `micah@willeke.com` (a mailing list, see below). **Provisioning a second
real mailbox on this domain means adding a matching `MemoryLookupKey` record in the same namespace — the Sieve script itself never needs to change
again.** Forgetting that step doesn't silently misbehave either: the new mailbox would just keep
getting `550 Relaying denied` from anonymous senders (including Google's dual-delivery, if ever
extended to it) until the record is added, which is a loud, obvious failure rather than a subtle
one.

This works because Stalwart's own default `MtaStageAuth` policy already splits the two paths
that matter here: SASL AUTH is **disabled on port 25** (`require` defaults to `local_port !=
25`), so `authenticated_as` is always empty there — covering both Google's dual-delivery copy
(unauthenticated by nature, but addressed to `scott@willeke.com`, which is in the list, so it's
unaffected) and anonymous internet senders (rejected, since they're neither local nor
authenticated). Scott's own clients authenticate on the submission port (465, the app-password
prompt in the mobile config profile), so `authenticated_as` is always non-empty there, the rule
never fires, and the RCPT is _accepted_ — with no per-_family_-recipient allowlist to maintain
as those addresses come and go.

**Acceptance is not delivery — a second, separate bug.** `allowRelaying` and `relay-guard` only
govern whether Stalwart accepts a `@willeke.com` RCPT; they say nothing about where the message
goes afterward. That's `MtaOutboundStrategy` (see the main `README.md`'s "Configuring the outbound
relay" section), and
**two** of its fields were still the stock `is_local_domain(rcpt_domain)` — true for the whole
domain, mailbox or not:

- **`schedule`** buckets a message into a delivery queue _before_ any relay is picked — its
  possible outputs are `'local'` / `'dsn'` / `'report'` / else `'remote'`. This is what actually
  decides whether a message gets local JMAP-store delivery attempted at all.
- **`route`** then picks the next hop _within_ whichever bucket `schedule` chose — `'local'`
  (a reserved pseudo-route, not a real `MtaRoute`) or a named route like
  `google-willeke-com-relay`.

First deploy fixed only `route`, on the assumption it gated local-vs-remote. It didn't: the next
resend was accepted at RCPT, queued, and then bounced right back with a DSN, because `schedule`
still filed `micah@willeke.com` into the `local` queue and nothing ever consulted `route` for it.
Confirmed in the queue log by the field that actually matters — `queueName = "local"` for
`micah@willeke.com` versus `queueName = "remote"` for the other three recipients in the same
delivery attempt, a vocabulary that belongs to `schedule`, not `route`. Both fields' `match`
conditions now also check `willeke-local-mailboxes` — the same list `relay-guard` uses — so
`'local'` only fires for addresses that are real mailboxes here; three mechanisms (RCPT-time
relay-abuse, queue bucketing, next-hop selection) guard the same set for three different reasons,
sharing one source of truth instead of drifting three ways.

## micah@willeke.com: a mailing list, with the envelope sender rewritten

`micah@willeke.com` replaced a Google group of the same name (activescott/personal#125). It
forwards to Micah's iCloud address and to `oksanascott@willeke.com`, an existing Google group that
reaches Scott and Oksana and is not managed here. `scott@` is not a direct recipient, because the
group already reaches him. Google is still the MX, so nothing arrives here until a Workspace
routing rule sends that address to the `mail.activescott.com` host route. That rule is click-ops;
the Admin console steps are in the pull request that added this section. Unlike `scott@`, Gmail
keeps no copy, so **for this address this server is load-bearing**: if Stalwart is down, Google
queues the message and in the end bounces it to the sender.

**It is a `MailingList`, not an account with a Sieve redirect.** A `MailingList` holds no
credentials, so it can go in `plan.ndjson`, which every `./scripts/stalwart-apply` run applies,
without the risk that keeps accounts in the bootstrap-only `accounts.ndjson`. And it is not an `Account`, so `stalwart-sieve-reconcile`
never sees it. That job's own `x:Account/query` + `x:Account/get`, run against a v0.16.27 server
with the list in place, returned `scott`, `automation` and `admin` and nothing else. An account
would have needed a per-account script carrying the redirect. No plan can declare that script,
and the reconciler would report it as unmanaged.

**Where the iCloud address lives.** It is a third party's personal address, so it is not in this
repo in plaintext. The `MailingList` line is in `../stalwart-config-private.ndjson.encrypted`, a
binary SOPS file. It reaches the cluster as the `stalwart-config-private-plan` Secret, and the
`stalwart-cli-private` init container of the plan, apply and apply-recovery jobs applies it ahead
of `plan.ndjson`. Change it with
`./scripts/onepassword-secrets.mts edit apps/production/email-stalwart/stalwart-config-private.ndjson`.
Its shape:

```json
{"@type": "upsert", "object": "Domain", "matchOn": ["name"], "value": {"domain-willeke": {"name": "willeke.com"}}}
{"@type": "upsert", "object": "MailingList", "matchOn": ["name"], "value": {"list-micah": {"name": "micah", "domainId": "#domain-willeke", "description": "...", "recipients": {"<REPLACE-ME>": true, "oksanascott@willeke.com": true}}}}
```

The `Domain` line is there only because `#` references resolve within one plan. An upsert merges
the fields it names into the object it matches, so a line that names nothing but `name` changes
nothing; on a v0.16.27 server `allowRelaying` and `subAddressing` survived it. `recipients`,
by contrast, is replaced as a whole: applying the list with one recipient swapped for another left
only the new pair. Deleting a line from the file therefore removes that recipient on the next apply.

**How the copies leave.** Stalwart expands the list at RCPT time
(`crates/smtp/src/inbound/rcpt.rs`): the list address is dropped and its members become the
transaction's recipients. Neither is in `willeke-local-mailboxes`, so both fall to `schedule`'s
`'remote'` and to `route`'s `else`, `google-willeke-com-relay`, and go out through
`smtp-relay.gmail.com:587`, authenticated as `scott@willeke.com`, like everything else this server
sends. Google then delivers `oksanascott@` as a group, to Scott and Oksana.

**No loop.** `micah@` comes back to this server only through the Workspace routing rule, so that
rule matches `micah@willeke.com` alone and not the group or its members. `oksanascott@willeke.com`
must never be added to `willeke-local-mailboxes`: Stalwart would then deliver it locally to a
mailbox that does not exist, instead of handing it to Google. Scott's copy, delivered by the group,
reaches this server once more through the existing `scott@` dual-delivery rule and is filed
locally; that copy goes nowhere else.

That relay's **Allowed senders** is _Only addresses in my domains_ (main `README.md`,
"Configuring the outbound relay"), and it judges the envelope sender. A list expansion keeps the
original `MAIL FROM`, so a message from `alice@example.org` would leave with
`alice@example.org` as envelope sender, which this setting should refuse. That refusal is
expected from Google's documentation of the setting; it has not been seen on the wire. The
`forward-envelope-sender` `SieveSystemScript` therefore runs instead of `relay-guard` when the RCPT
is `micah@willeke.com`, and sets the envelope sender to `scott@willeke.com`. Scott owns the list,
so bounces from iCloud reach him, as they would reach a Google group's owner. The rewrite applies
to the whole SMTP transaction, so any other local recipient in it gets a `Return-Path` of
`scott@willeke.com`; delivery is otherwise unchanged. The `willeke-local-mailboxes` record for
`micah@` is declared anyway, so that `relay-guard`, `schedule` and `route` all treat the address
as local if it ever reaches them.

**Only Google may write to it unauthenticated.** The rewrite turns whatever reaches `micah@` into
mail that leaves through `smtp-relay.gmail.com` as `scott@willeke.com`, DKIM-signed for
`willeke.com`. A stranger connecting straight to this server with a forged
`From: scott@willeke.com` would therefore reach iCloud and the group as aligned, DMARC-passing
`willeke.com` mail. The OPNsense forward for port 25 already admits only Google's ranges (see "The default
inbound throttle drops dual-delivery copies" below). `forward-envelope-sender` repeats that check, so a loosened firewall rule
does not open this path: it rejects the RCPT with the same `550 5.7.1 Relaying denied` as
`relay-guard` unless the session is authenticated or `remote_ip` is in one of Google's ranges.

The ranges are `_spf.google.com` plus the two IPv4 and one IPv6 unverified-forwarding ranges Google
documents separately and leaves out of SPF. Routed mail uses those too: a dual-delivery copy of
`scott@` has arrived from `108.177.16.42`. On 2026-11-27, `_spf.google.com` (fetched through
`dns.google`) listed `74.125.0.0/16`, `192.178.47.0/24`, `192.179.92.0/22`, `209.85.128.0/17`
and six IPv6 `/56`s, with no `include:`. `_netblocks.google.com` is a subset of it. Reverse DNS
puts `108.177.16.0/23` and `142.250.220.0/23` in `unverified-forwarding.1e100.net`, and the
addresses on either side of them outside it. `mail.activescott.com` has no AAAA record, so Google
connects over IPv4 only and the IPv6 entries are there for completeness. **The list is static.**
When Google changes its ranges, update the script, or mail to `micah@` from a new range is refused
and Google bounces it to the sender.

**What the range check does not stop.** It admits every Google customer, not just this Workspace
tenant. Anyone with a Workspace tenant of their own can add a routing rule that sends mail for
`micah@willeke.com` to `mail.activescott.com`, from Google's ranges, with any `From:`. And
`willeke.com` publishes DMARC `p=none`, so Google as the MX does not refuse a forged
`From: scott@willeke.com` either. Both would leave here as aligned `willeke.com` mail. Closing that
needs the route itself authenticated; the options are on the pull request that added this
section.

**At most 50 messages an hour.** A `MtaInboundThrottle` keyed on the recipient caps RCPTs to
`micah@willeke.com` at 50 per hour, so a flood that gets past the range check cannot spend more
than 100 relay sends an hour of the quota and reputation that carry all of this server's outbound
mail. Past the limit Stalwart answers `452 4.4.5 Rate limit exceeded`, a temporary refusal, so
Google retries and nothing is lost, and the line it logs is the one the `StalwartInboundRateLimited`
alert counts. Its `description` is its `matchOn` key, so changing that string creates a second
throttle.

Tested on a scratch v0.16.27 server, with the private plan holding a placeholder address in place
of the iCloud one plus `oksanascott@willeke.com`, the SMTP listener bound to `[::]` as in
production, and a local SMTP sink in place of `smtp-relay.gmail.com`:

- From `127.0.0.1`, an unauthenticated `MAIL FROM:<alice@outside.example>` to `micah@` got
  `550 5.7.1 Relaying denied` at RCPT. With `127.0.0.0/8` added to the ranges (scratch only), the
  same message was queued once with `from = "scott@willeke.com"` and both members as recipients,
  and the sink received two deliveries, one per member, each `MAIL FROM:<scott@willeke.com>`,
  authenticated as `scott@willeke.com`. `relay-guard` does not run for the expanded members:
  `oksanascott@` is not in `willeke-local-mailboxes`, so it would have refused it with 550. The IPv4
  client reached the `[::]` socket and still matched `127.0.0.0/8`.
- An authenticated `MAIL FROM:<admin@willeke.com>` reached the sink as `admin@willeke.com`. Before
  the rewrite was limited to unauthenticated sessions it reached it as `scott@willeke.com`.
- `bogus@willeke.com` still got 550 and `scott@` 250.
- With the throttle in place, RCPTs to `micah@` past 50 in the hour got 452, while `scott@` still
  got 250.

**SPF, DKIM and DMARC at iCloud.** Stalwart signs nothing, and the `From:` header is the original
sender's.

- **SPF** is checked for `scott@willeke.com` from Google's egress, and passes on the
  `include:aspmx.googlemail.com` that already covers this relay. It aligns with `From:` only when
  the sender is itself on `willeke.com`.
- **DKIM**: the original sender's signature survives. Stalwart prepends `X-Spam-Result` and
  `X-Spam-Score` and leaves the signed headers and the body alone. Whatever Google adds signs for
  `willeke.com` or `1e100.net`, neither aligned with an outside `From:`. That was measured on
  willeke.com mail only; forwarded mail has not been measured.
- **DMARC** at iCloud therefore passes on the original DKIM signature, which covers mail from
  every large provider. A sender that publishes `p=quarantine` or `p=reject` and relies on SPF
  alone fails there. A Google group avoids that by rewriting `From:` for such senders; this list
  does not, and no ARC seal is added.

**Stalwart's own SPF and DMARC checks do not refuse forwarded mail.** The plan leaves `SenderAuth`
stock: SPF and DMARC verification are `relaxed` on port 25. Mail for an outside sender arrives
from a Google address, so SPF fails against the original domain, and in `relaxed` mode Stalwart
records that and carries on; it answers 550 only in `strict` (`handle_spf` in
`crates/smtp/src/inbound/mail.rs`). The DMARC path was not traced in the source, and the scratch
server could not exercise either check, having no DNS and no listener on port 25.

**Spam is forwarded as received.** The list expands at RCPT, before the message is scored at DATA,
so both copies go out whatever Stalwart's verdict. On the scratch server a test message scored
`X-Spam-Score: spam, score=6.20` and both copies still went out, carrying that header. Gmail scores
the message at the MX before the routing rule applies; whether it still reroutes what it judges
spam has not been checked. Whatever is forwarded leaves under the relay account's reputation.

## `WebDav.maxResults` has to exceed the largest collection

Stock is **2000**. The calendar backfill put 2,961 events in one collection, and every DAV
enumeration of it then returned a truncated list ending in:

```
<D:status>HTTP/1.1 507 Insufficient Storage</D:status>
<D:error><D:number-of-matches-within-limits/></D:error>
<D:responsedescription>The number of matches exceeds the limit of 2000</D:responsedescription>
```

The objects all exist — a JMAP readback found every one. Only the DAV view is capped, so the
symptom is a **client** (iOS Calendar, Apple Mail's CalDAV account) showing part of a calendar
while the server looks healthy. Raised to **4000** here.

It is a per-response match limit, not a per-account one, so what matters is the largest single
collection. Revisit if any one calendar or address book approaches the value.

## The default calendar cannot be deleted

`DELETE` on `/dav/cal/<account>/default/` returns **403** with `<A:default-calendar-needed/>`.
An account must always retain one. So "import into a new calendar, then delete the old one" is
not available — the imported collection is the one that has to go, with its objects exported
into `default` instead.

## `Jmap.uploadQuota` is the binding limit on any bulk import

Stalwart meters JMAP blob uploads per user per hour, and the stock values are small:

| Field            | Stock        | Meaning                     |
| ---------------- | ------------ | --------------------------- |
| `maxUploadCount` | 1,000        | files per hour              |
| `uploadQuota`    | 50,000,000   | bytes per hour              |
| `maxUploadSize`  | 50,000,000   | bytes for any single file   |
| `uploadTtl`      | 1 h          | before an unreferenced blob is dropped |

`Email/import` takes a `blobId`, so every imported message is first an upload and is metered.
At the stock 50 MB/hour a 15.5 GB mailbox backfill needs roughly **310 hours**. The server
answers `429` with

```
Quota exceeded: You have exceeded the blob upload quota of 1000 files or 50000000 bytes.
[ratelimit-policy="blob-upload-files";q=1000, "blob-upload-bytes";q=50000000;qu="content-bytes";
 retry-after=755]
```

and `retry-after` is the remainder of the current hour, not a short backoff. This is a
different limiter from the general `requests";q=1000` one whose `retry-after` is tens of
seconds — do not reason about one from the other.

The Phase 9 mail backfill raised these to 250,000 files and 20 GB for the duration of the
import, then **put them back**. The lines are still in the plan at their stock values so the
next bulk import has an obvious place to change, and so that a drifted server gets corrected
back down rather than left wherever a previous backfill left it.

`maxUploadSize` was left alone: the largest message in that archive was 41.5 MB, under the
50 MB cap.

Clearing the upload quota only exposes the next limiter: `Http.rateLimitAuthenticated`,
stock **1,000 requests per minute**. An import spends roughly two requests per message (the
blob upload, then `Email/import`), so it saturates that cap at about 460 messages/minute and
then idles through a `retry-after` of 26-57 s. Measured: **36 MB/min** at the stock value
versus **350 MB/min** at 10,000/minute, turning a ~7-hour import into ~40 minutes.

Values to use for a bulk import, and to restore afterwards:

| Field                         | Backfill    | Steady state |
| ----------------------------- | ----------- | ------------ |
| `Jmap.maxUploadCount`         | 250000      | 1000         |
| `Jmap.uploadQuota`            | 20000000000 | 50000000     |
| `Http.rateLimitAuthenticated` | 10000/60000 | 1000/60000   |

Raising them requires `stalwart-apply apply` **and** a `rollout restart` at both ends, since
Stalwart reads config at startup.

`rateLimitAnonymous` (100/minute) is **not** touched — an import is authenticated, so
raising the anonymous limit would buy nothing and would weaken the control that actually
faces unauthenticated traffic.

## The default inbound throttle drops dual-delivery copies

`MtaInboundThrottle` is the one object in this plan whose rationale cannot live in its own
`description` field, the way most records here carry theirs: `matchOn` is
`["description"]`, so that string has to stay
byte-identical to the one Stalwart shipped or the upsert creates a second throttle instead of
updating the stock one. The reasoning is therefore here.

Stalwart ships two inbound throttles, both enabled, neither of them a choice anyone here made:

| Description                          | Key                    | Stock rate | Now       |
| ------------------------------------ | ---------------------- | ---------- | --------- |
| Sender address to recipient throttle | `senderDomain` + `rcpt`| 25 / hour  | 1000 / hour |
| Sender IP throttle                   | `remoteIp`             | 5 / second | unchanged |

On **2026-09-03** the first one temp-rejected **68 messages in 24 hours**, every one a GitHub
notification to `scott@willeke.com` — a single sender domain to a single recipient is exactly
what it keys on, and notification bursts clear 25/hour easily. Each rejection was a 451 to
Google, which retried into the same limit.

Nothing on this side noticed. Inbound volume never dropped, so `StalwartNoInboundMail` stayed
quiet; the dual-delivery routing rule has _Suppress bounces from this recipient_ checked by
design, so no sender saw a failure; and Gmail held every message regardless. The detector was
a **Google Workspace "Smart host failure" alert email** to the Workspace admin: 47 messages,
24 failures. Only the archive copy was ever at risk, and only silently — which is the same
failure shape as the Internal-Receiving gap found the same day.

Raising it rather than disabling it: a per-sender-domain rate limit buys nothing on this
server. Port 25 is restricted by the OPNsense NAT rule to Google's egress ranges, so the only
thing that can reach the MTA is one trusted smart host delivering mail Gmail has already spam
filtered. 1000/hour keeps a runaway guard that will never fire in normal traffic instead of a
working limit that fires weekly.

The `remoteIp` throttle is left at 5/second — it did not fire once across those 68 rejections,
and it is the one that would still matter if the NAT restriction were ever loosened.

`loki_process_custom_stalwart_rate_limit_exceeded_total` and the `StalwartInboundRateLimited`
alert were added at the same time, so the next unchosen throttle reports itself. The counter
carries a `listener` label and the alert selects `listener="smtp"` (port 25, where Google's copies
arrive), so a scanner tripping the `remoteIp` throttle on `submissions` does not page.

**This change needs a `rollout restart`** — see the Rules below; the throttle is read at
startup like the rest of the configuration.

## Rules

- **`upsert` only.** Never `reconcile` (destroys every object of a type the plan does not
  declare) and never `destroy`. With a delta-only plan, `reconcile` would delete every
  stock object on the server.
- Applying does **not** restart Stalwart, and Stalwart builds its configuration at startup.
  Restart after applying anything that must take effect:
  `kubectl --context nas -n email-stalwart rollout restart statefulset stalwart`
