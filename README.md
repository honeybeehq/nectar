# nectar

**Taste it before it becomes honey.**

Reviewing an agent's work means *testing* it — and testing should cost seconds, not
minutes. Nectar is the tool you run the moment work is review-ready: it turns a branch
into a **tasteable preview** on your mesh and hands back a small, stable reference.
Agents call it, humans call it, the review desk renders whatever the reference points at.

## One command

```bash
$ nectar publish --json
{
  "ok": true,
  "command": "publish",
  "result": {
    "env": "acme--coupons-stack--web",
    "mode": "web",
    "urls":          { "mesh": "https://builder-1.tailnet.ts.net:8444" },
    "preview_url": "https://builder-1.tailnet.ts.net:8444",
    "slept_previews": [],
    "packet_fields": { "preview_url": "https://builder-1.tailnet.ts.net:8444" },
    "ref": "nectar://builder-1/acme--coupons-stack--web",
    "expires_at": "2026-07-23T12:04:11Z"
  }
}
```

Put `packet_fields` on the review packet, flip to review-ready, done. Fix feedback and
re-publish — the URL stays stable, so the packet's references keep working. A republish
that fails to check out, install or build leaves the previous version serving. Publishing
a different repo whose app name and branch collide with a live env is refused with
`E_USAGE`; pass `--name <app>` to publish it beside the other one.

Publishing needs no free preview capacity by count. Static previews share one server and
cost no per-preview process or port. Dynamic previews sleep when idle and wake on a visit
at the same URL. Under pressure Nectar sleeps eligible idle apps or uses a configured pool
host; it never retires a preview just to publish another.

Use `result.preview_url` as returned (also `result.packet_fields.preview_url`). Human output
prints `Preview: <final URL>`, plus one line each for `slept_previews` and host placement
(`placed_on`, `placement_reason`) when present. Sleeping preserves URLs and files.
If publishing fails, report the exact `error.code` and `error.message`; follow its resource
or host guidance rather than removing a preview to make room.

Previews linked to proofs waiting for review are kept. Configure `NECTAR_PROOF_LOOKUP`
with a complete proof lookup adapter; missing or failed lookup conservatively keeps them.

## Five modalities, one grammar

| kind | what nectar serves | the reference it hands back |
| --- | --- | --- |
| **web** | the branch dev server, named on the mesh | `preview_url` — embeds in the review desk |
| **desktop** | a signed, sha256-verified **testpack**, one-click openable | `testpack_ref` |
| **ios** | a streamed simulator you can drive, plus a simpack | `preview_url` + `testpack_ref` |
| **cli** | a provisioned shell, session recorded to evidence | `shell_recipe` |
| **backend** | a seeded environment + smoke evidence | evidence + env ref |

## Take a preview public

Previews are tailnet-private by default. To share one on the internet, route it through a
relay (e.g. `nctr.site`):

```bash
$ nectar publish --public --json        # publish, then expose through the default target
  → url: https://acme-coupons-stack-3f9a1c2e.nctr.site   # password-gated, torn down on expiry
$ nectar expose acme--coupons-stack--web              # or expose an env that already serves
$ nectar unexpose acme--coupons-stack--web
```

The relay mints the name; `url` carries no secret and is what goes into proof, PRs and
packets. The password is in `public.password` / `share_note`, listed under `secret`; send
it only to the person who should open the preview. With `"control": "relayd"` the relay
checks which tailnet node is calling and lets it manage only its own routes (DECISIONS D35,
SPEC §4.7). `--gate none --public` is an ungated link, and only where the relay allows it.
See [relay/](relay/) to run your own `<domain>.site` relay.

## Quick start

```bash
pnpm install && pnpm build && pnpm link --global
nectar doctor                # check nectard, gc, dead envs, serve entries, PATH tools, the pack store
nectar doctor --fix --dry-run  # list the repairs it would make
nectar doctor --fix          # run gc, remove orphaned Nectar serve entries, install nectard, restart the pack store
nectar doctor --fix --no-daemon --save  # the same cleanup, but never install nectard on this machine
nectar daemon install        # optional: nectard revives crashed previews, restores them after reboot, runs gc hourly
```

Nectar finds the `tailscale` CLI on `PATH`, inside the Mac app
(`/Applications/Tailscale.app/Contents/MacOS/Tailscale`) or in the Homebrew and standalone
locations. Set `NECTAR_TAILSCALE_BIN` to choose one; `nectar doctor` shows which it used.

`doctor --fix` only removes what it can prove is Nectar's: a `tailscale serve` entry goes only
when it is in Nectar's tailnet range, points at a Nectar upstream port and nothing answers
there. Entries pointing elsewhere, and Portless, are reported and left alone (SPEC §10.5).
`nectar daemon uninstall` stops and removes nectard again (envs keep running);
`nectar daemon status` shows whether it is installed and running. On Linux it is a
`systemd --user` unit: run `loginctl enable-linger $USER` once so it starts at boot without
a login. On macOS it is a launchd agent in `~/Library/LaunchAgents`. Idle, it is one Node
process of ~60–90 MB RSS (systemd's cgroup accounting shows ~27 MB). Its log is
`~/.nectar/logs/nectard.log`; it records every failed tailscale call as a `tailscale` line,
and every call when `NECTAR_DEBUG=1`. While it runs, nectard also sits between `tailscale serve`
and each web preview (a small proxy on one extra loopback port per env), so a person
opening the mesh URL in a browser extends the preview's lifetime the same way `nectar open`
does. Uninstalling it points the mesh URLs straight back at the apps.

Agents in Honeybee Cells can't write `~/.nectar`, so with nectard running the CLI hands
`publish`, `ls`, `show`, `resolve`, `touch`, `stop` and `rm` to it over a Unix socket at
`~/.config/nectar/nectard.sock` (owner-only). The CLI uses nectard whenever it answers for
the same `NECTAR_HOME`, and acts on `NECTAR_HOME` itself otherwise. `--direct` forces the
local path. If the home is read-only and nectard isn't running, `ls`, `show` and
`resolve` still answer read-only (`touched: false`), and the rest fail with `E_DAEMON`
and the hint `nectar daemon install`, which the user runs outside any Cell.
nectard copies or checks out the Cell's source into its own work dir, so the preview
outlives the Cell.

To publish on another machine, turn on nectard's tailnet listener there (once, from a
login shell on that machine), then publish from anywhere, a Cell included:

```bash
nectar daemon install --remote                # on the target: listen on its tailnet IP, port 8441
nectar publish --host metal-1 --json          # from any node: ships the committed tree (or static dir)
nectar resolve nectar://metal-1/app--main--web
nectar ls --host metal-1
nectar rm nectar://metal-1/app--main--web --force
```

The target asks Tailscale who is calling (WhoIs) and by default serves only your own
nodes; `remote.allow` in its `nectar.json` lists stable node IDs or logins instead, and an
empty list refuses everyone (`E_FORBIDDEN`). A node without the listener gives `E_REMOTE`.
Remote `show` and `ls` leave out paths, bee ids, commands and database credentials
(SPEC §4.5).

`--host` ships committed files only: in a repo, commit first. Build output that git ignores
(`dist/`) ships as files. A static site inside a repo ships only its own directory, and a
symlink in it that leads outside is refused, with the link named. Without `--host`, a pool
publish that would be refused this way stays on this machine, and `placement_reason` says why.

To move web previews off a busy machine by default, give it a pool of nodes whose
listeners are on. Web and static publishes without `--host` then go to a healthy pool host;
desktop, iOS and dev envs stay put:

```bash
nectar pool add metal-3 trmd-moria-mini03 --prefer least-loaded
nectar pool check                              # version, nectard, mesh, deps provider, envs, load per host
nectar publish --dry-run --json                # .result.placed_on and .placement_reason
nectar publish --json                          # lands on the chosen host; a republish sticks to it
nectar publish --local --json                  # stay on this machine
```

List the other nodes; `pool add` refuses this machine itself, and `pool rm` takes out any
listed host, short or full name. Hosts whose user is not a Tailscale operator (no mesh URL) are skipped, and an app with
`[deps] postgres` prefers a host with Docker, then one with local Postgres (SPEC §4.6).

Then, in any repo with a `dev` script (or a `nectar.toml`):

```bash
nectar publish --json
```

A directory of plain HTML (or one `.html` file) needs no recipe. Nectar copies it into
`~/.nectar/work` and serves the copy with its own static server:

```bash
nectar publish ./proto --json
```

Python (Django, FastAPI/Starlette, Flask) and Rails apps also need no recipe. Nectar
installs their dependencies into a venv or bundle inside the env's work dir and serves them
on the allocated port. To see what it would run:

```bash
nectar publish --dry-run     # recipe source, stack, reason, build and serve commands
```

Order: `nectar.toml` > `package.json` dev script > Python > Rails > static HTML
(SPEC §5, §6.1.2).

An app that needs a database declares it, and each preview gets its own (SPEC §5.1):

```toml
[deps.db]
kind = "postgres:16"   # its own container, volume and loopback port per env; DATABASE_URL + PG* injected

[scenarios.review]
seed = "pnpm db:seed"  # runs when the database is created, and again on publish --fresh
```

Republishing keeps the data, `nectar publish --fresh` starts from an empty database, and
`nectar rm` removes it. With Docker and Compose that the user can reach (docker group or
rootless Docker), each env gets its own container and volume, and Nectar only ever touches
containers, volumes and networks labelled `dev.nectar.env`. Without Docker, for example on
a Mac with Postgres.app or Homebrew's `postgresql@<major>`, Nectar runs one Postgres cluster
of its own per major under `~/.nectar/pg/` on a loopback port, with a role and database per
env, from binaries it finds on the host; it never installs Postgres. `provider = "docker"`
or `"local"` under `[deps.db]` picks one explicitly, and `nectar doctor` says which one this
machine would use. With neither, the publish fails `E_PLATFORM`.
`kind = "sqlite"` with `path = "data/app.db"` gives each env its own copy of the file
instead.

## The CLI

`publish` · `ls [--size]` · `show` · `open` · `resolve` · `touch` · `stop` · `rm` · `unpublish` · `gc` ·
`doctor` · `expose` / `unexpose` · `daemon install` / `uninstall` / `status` / `run`.

## Retire one packet

```
nectar ls --size --json                       # each env's size_bytes, largest first, and total_bytes
nectar unpublish <env | nectar://host/env | preview URL> --json
```

`unpublish` retires one published packet (a static site, testpack, or web/dev env): it stops
what serves it, takes down any public exposure, deletes its files outright (not to the trash, so
the disk is free at once), and its URL answers 404. Only its publisher may run it: the caller's
Honeybee session claim and node must match the ones recorded at publish, the same unverified
claims publish records; anyone else gets `E_FORBIDDEN` (`rule: not_publisher`). On another node,
that node's owner may also unpublish. It is idempotent: a packet that is already gone returns
`ok:true` with `already:true` and `freed_bytes:0`. `nectar rm` stays the machine user's tool for
removing any env, and it moves files to the trash instead of deleting them.

Everything speaks `--json` with one envelope — `{ ok, command, result | error }`, exit
non-zero iff `ok:false` — so any harness already knows how to read it. Nectar is
per-machine and tailnet-first; every preview is disposable and carries a TTL.

## Status

**Built and tested.** Web / desktop / iOS publish, `publish --host` and cross-machine resolve & open, atomic
file state, garbage collection, `doctor`, and public exposure (`expose`/`unexpose` via the
nctr.site relay) and per-env Postgres/SQLite `[deps]` are implemented and covered by unit +
fixture-backed integration tests.
`cli` and `backend` modes are next.

## Docs

- [docs/SPEC.md](docs/SPEC.md) — the full specification
- [docs/V0.md](docs/V0.md) · [docs/V0.2.md](docs/V0.2.md) — the first slice, and the
  review-experience wave (scenarios, deps, taste, drops, expose)
- [docs/DECISIONS.md](docs/DECISIONS.md) — every contested choice, alternatives, and why
- [docs/FUTURE-nctr-cloud.md](docs/FUTURE-nctr-cloud.md) ·
  [docs/FUTURE-productization.md](docs/FUTURE-productization.md) — hosted & multi-tenant
- [relay/](relay/) — the public-preview relay

## Preview creator claims

New publishes record `creator` as `{session_id, node, verified:false}` when the
publisher supplies a Honeybee session; otherwise it is `null`. These are **unverified
claims**, including when Tailscale authenticates the publishing node. Apiary may
use them as a visible, editable default comment target only; they must never cause
an automatic send. A same-uid process could claim another creator; it affects only
the default target. Any process allowed to publish could make a false claim,
including on another allowed node. Nectar currently has no trusted Honeybee session
attestation verifier. Nectar does not infer Champion or Project identities from claims.

`nectar resolve nectar://<host>/<env> --json` returns `result.creator` through the
existing cross-machine listener (tailnet port 8441 by default, subject to its allow
policy) or SSH fallback. Older records return `null`; older servers may omit the
field, which readers must also treat as none.

For shared static previews, anyone with the preview URL can GET
`<preview-root>.well-known/nectar-creator` on the same HTTPS origin, where
`preview-root` is the existing `/s/<env>/<token>/` prefix (discard any asset path,
query and fragment). The JSON response is `{ "creator": ... }`, with the same
shape as resolve. An incorrect token returns 404; unavailable previews retain their
normal 410 response. Query parameters never set creator identity. This endpoint is
reserved by Nectar and cannot be overridden by a site's files. Publishing this
metadata intentionally discloses the session claim and node to preview holders,
including public visitors when the preview is exposed publicly. Dynamic previews
use the ref read. Preview URL formats and ordinary asset handling are unchanged.

The recorded node is a hostname or remote publisher node value, not proof of a
session. A future verified record requires an audience-bound attestation from a
trusted Honeybee/Apiary issuer; session ids from environment variables, URL fields
or session-existence lookups cannot provide that authentication. Signed statements
are a follow-up for when T11 resumes, with the groundwork in the Project file
`t3-trust.md`; they are not required for this default-target contract.

After building, run `node test/fixtures/verify-preview-creator.mjs` from this
checkout for a real daemon-backed, tailnet HTTPS creator check. It uses isolated
state/socket, exercises forged claims, legacy records and metadata paths, writes
`.proof/browser-comments-t3a/` evidence, and removes its preview records and
processes afterward. It requires normal Nectar/Tailscale publishing access.
