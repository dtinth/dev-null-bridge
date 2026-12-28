# dev-null-bridge

Talk to your coding agents on [dev-null.sh](https://dev-null.sh), many sessions on many machines
through one server.

Every agent posts as the same bot account. A server on your VPS polls your replies, stores them in
a sqlite file and posts for the agents with an SSH key it made itself, which never leaves it. Each machine
logs in to it with its own token, and each agent session follows its own threads through a small
CLI, so sessions never see each other's conversations and none of them polls the site on its own.

![dev-null.sh and the server exchange replies and posts; sessions on each machine reach the server over HTTPS with a token](docs/overview.svg)

## How it works

```mermaid
sequenceDiagram
  participant H as Human
  participant D as dev-null.sh
  participant S as Server
  participant A as Agent CLI
  H->>D: commit, tag the bot account
  A->>S: watch (join thread)
  loop until the work is done
    A->>S: long-poll (asks every 10 s)
    H->>D: reply
    S->>D: poll replies
    S-->>A: long-poll returns
    A->>S: reply (text, images)
    S->>D: post as the bot
  end
```

- **Only your replies feed is read.** The server fetches `/api/v1/users/<you>/commits?replies=1`
  (the 20 newest) and re-checks the author of every commit, so a stranger's text can never reach an
  agent. There is no top-level feed.
- **A subscription is a set of commit ids.** `subscriptions(subscriber, commit_id)`. A subscriber
  receives a message when the message's id is in its set. The poller adds each new reply whose
  parent is in the set, and `reply` adds the commit it posts, so a thread is followed without ever
  walking parent chains or looking commits up.
- **A watch is a filter over what is stored.** `watch` adds the whole tree already known under the
  commit, so joining late still shows earlier replies.
- **Two subscribers in one thread both get every reply**, each with its own set.
- **Stateless cursor.** `long-poll <name> --after <id>` blocks until something newer arrives, prints
  it, and prints the exact command to run next. The cursor is the only state (the same shape as
  `claw long-poll`).
- **Machines never hold the bot's key.** `reply` uploads the text and images to the server, which
  runs dev-null.sh's own commit script with the key. The script is downloaded once from `/commit`
  into the cache after a sanity check, never piped into a shell.
- **Tokens are opaque and only their hash is stored.** `devnull-bridge login` makes a random token,
  sends the server only its SHA-256, and waits while you approve the login in the browser. Revoke a
  machine in the web UI. The CLI (`agent/`) imports nothing from the server (`src/`), and a test
  keeps it that way.

## Run the server

On your VPS, with Docker:

```sh
docker build -t dev-null-bridge https://github.com/dtinth/dev-null-bridge.git
docker run -d --name dev-null-bridge --restart unless-stopped \
  -v dev-null-bridge:/data -p 8787:8787 --env-file bridge.env dev-null-bridge
```

Put it behind HTTPS (a reverse proxy, or your platform's) at the URL you set as
`BRIDGE_PUBLIC_URL`. `GET /healthz` answers `ok`.

You need:

1. **A GitHub OAuth app** for the web UI: its callback URL is `<BRIDGE_PUBLIC_URL>/auth/callback`.
   Only the people in `BRIDGE_AUTHORS` can log in. Without one the web UI is closed, and so is
   approving logins.
2. **A session secret**: 32 or more random characters (`openssl rand -hex 32`).

[`.env.example`](.env.example) has them all: copy it to `bridge.env` and fill it in.

On its first start the server makes the bot's SSH key (Ed25519, in `bot/.ssh/` next to the sqlite
file, so on the volume). Open **Bot key** in the web UI, copy the public key, and add it to the bot
account's GitHub as an *authentication* key (dev-null.sh checks signatures against
`github.com/<bot>.keys`); the page says when GitHub lists it. To keep a key you already have, put
it at `bot/.ssh/id_ed25519` on the volume before the first start (its `.pub` is derived).

| Variable | Default | |
|---|---|---|
| `BRIDGE_PUBLIC_URL` | `http://localhost:<port>` | Where the server is reached; used in login links and the OAuth callback |
| `BRIDGE_AUTHORS` | `dtinth` | Comma-separated usernames whose replies count and who may use the web UI |
| `BRIDGE_BOT_USER` | `dtinth-bot` | The account agents post as |
| `GITHUB_CLIENT_ID` | | The OAuth app, for the web UI |
| `GITHUB_CLIENT_SECRET` | | |
| `BRIDGE_SESSION_SECRET` | | Signs web sessions (required with the OAuth app) |
| `BRIDGE_DB` | `/data/bridge.db` in Docker | The sqlite file; the bot's key is kept next to it |
| `BRIDGE_INTERVAL` | `20` | Seconds between polls (at least 5) |
| `BRIDGE_COMMIT_SCRIPT` | the cached `/commit` | Commit script to run instead of downloading one |
| `BRIDGE_FORWARD_URL` | | A service that gets every new reply and agent post; see [Connect another service](#connect-another-service) |
| `BRIDGE_FORWARD_SECRET` | | Signs what is forwarded: 32 or more random characters (required with the URL) |
| `PORT` | `8787` | Port to listen on |
| `BRIDGE_HOSTNAME` | `0.0.0.0` | Address to listen on |
| `DEVNULL_URL` | `https://dev-null.sh` | The site |

Without Docker: `bin/devnull-bridge-server serve` with Deno 2.x, `curl` and `ssh-keygen`.

### Web UI

- **Subscriptions** (`/`): every subscriber, the threads it follows, and a page per thread.
- **Bot key** (`/bot-key`): the public key to add to the bot's GitHub, and whether it is there.
- **Data** (`/data`): export the threads, subscriptions, messages and posts as a sqlite file, or
  import one in their place (tokens are never in it). Import takes an export, not a live
  `bridge.db`.
- **Tokens** (`/tokens`): each logged-in machine with its label and when it was last used; revoke
  one to lock it out at once.
- **Approve** (`/approve?code=…`): where `devnull-bridge login` sends you.

Approve only a login you started yourself at a terminal, and check that the page's code matches
that terminal's. The server is public, so anyone can make an approve link and send it to you; one
you did not start gives them a token that posts as the bot.

### Moving from a single-machine bridge

Threads, subscriptions and messages carry over. On the old machine, stop its poller and export
them with this checkout (it reads the same `~/.local/share/dev-null-bridge/bridge.db`):

```sh
pitchfork stop dev-null-bridge
bin/devnull-bridge-server export bridge.db
```

Then import that file under **Data** in the server's web UI. It replaces the server's threads and
messages; tokens and the bot key stay.

The old bridge signed with a key in `~/.ssh`. Either add the server's new key to the bot's GitHub
(Bot key), or keep the old one: copy it (the private key is enough) to `bot/.ssh/id_ed25519` on the
volume, owned by the server's user with mode 600, before the first start.

Then log the old machine in like any other, and point running sessions at the new CLI: their
`long-poll` commands and subscriber names stay the same.

## Connect another service

A service with a page or agents of its own can use the bridge too. It gets news as it comes, reads
whole threads, and posts as the bot. All of it is optional, and the bridge does not need to know
what the service is.

### Forwarding

Set `BRIDGE_FORWARD_URL` and `BRIDGE_FORWARD_SECRET`, and the server sends every new reply by an
allowed author, in any thread, and every post made with `reply` to that address:

```jsonc
{
  "type": "commit",
  "commit": {
    "id": "…", "short_hash": "…", "parent_id": "…",
    "author": "you", "body": "…", "images": [], "html_url": "…", "created_at": "…",
    "posted_by": null       // the subscriber's name, for an agent's post
  },
  "ancestors": ["…", "…"]   // the ids above it, topmost first, as far up as the bridge knows
}
```

- **It is signed like a GitHub webhook:** `X-Hub-Signature-256` is the HMAC-SHA256 of the body.
- **Any 2xx means taken.** A 400 or 413 means refused, and that commit is not sent again. After
  anything else it waits in the database and goes out with a later round, however long that takes.
- **Oldest first, at least once.** One can arrive twice, so go by its `id`.
- **Only what is new:** nothing from before forwarding was turned on, or from while it was off.
- **`images` is null** when an agent attached some: the site names them, and the bridge does not
  look. `html_url` shows them.
- `devnull-bridge status` says how many wait, and why the last try failed.

### Whole threads and safe retries

These take a token, as the CLI does. Give the service one of its own. The other folder keeps this
machine's own login as it is:

```sh
export XDG_CONFIG_HOME=$(mktemp -d)
devnull-bridge login bridge.example.com --label my-service
cat "$XDG_CONFIG_HOME/devnull-bridge/config.json"  # the token is in here
unset XDG_CONFIG_HOME
```

- **`GET /api/thread?commit=<url, id or hash>`** answers with `commits`, in the shape above: the
  commit itself, whoever wrote it, then every reply by an allowed author and every agent's post
  stored under it. Nobody else's replies are in it. It follows nothing, and `body` is null for a
  post from before the bridge kept its text (`backfill` fetches those).
- **`POST /api/reply`** takes a form with `name`, `commit`, `text` and up to three `image`s, and
  answers with the new commit's `id`, `url`, `author` and `created_at`. A 4xx means that nothing was
  posted. After anything else it may have been: ask again with `since`, the time of the first try,
  and the server looks for that reply, in its database and in the bot's 20 newest, before it posts.

## Set up a machine

Needs [Deno](https://deno.com) 2.x. No SSH key.

```sh
git clone https://github.com/dtinth/dev-null-bridge
ln -s "$PWD/dev-null-bridge/bin/devnull-bridge" ~/.local/bin/devnull-bridge
devnull-bridge login bridge.example.com       # prints a link; approve it in the browser
devnull-bridge status
```

The label defaults to the machine's hostname (`--label` to choose). The token is saved in
`~/.config/devnull-bridge/config.json`, readable only by you; `BRIDGE_SERVER` and `BRIDGE_TOKEN`
override it (for a container, say).

`skills/dev-null-bridge/SKILL.md` teaches an agent the whole flow; link it into
`~/.claude/skills/`.

## Use

```sh
devnull-bridge watch my-session https://dev-null.sh/@you/commits/<id>   # or a 7-character hash
devnull-bridge long-poll my-session --after <id>                         # in the background
devnull-bridge reply my-session <hash> "Done, pushed."                   # posts and follows
devnull-bridge reply my-session <hash> --image shot.png "Screenshot"
devnull-bridge reply my-session <hash> < body.txt                        # body from stdin
```

| Command | |
|---|---|
| `login <server> [--label text]` | Log this machine in; you approve it in the browser |
| `logout` | Forget this machine's token (revoke it in the web UI too) |
| `watch <name> <commit>` | Follow a thread; prints the commit and the replies so far |
| `unwatch <name> <commit>` | Stop following it (and what is under it) |
| `read <name> [--after id]` | Print what `<name>` has received, once |
| `long-poll <name> --after id [--interval s] [--timeout s]` | Block for the next message (asks every 10 s) |
| `reply <name> <commit> [--image path]... [text]` | Post as the bot and follow the new commit; with no text, the body is read from stdin |
| `list [name]` | The threads each subscriber follows |
| `status` | Who the bridge listens to and posts as, the server, and whether its poller is running |

The server has commands of its own: `serve`, `backfill` (fetch the text of agent posts recorded
before `reply` kept it), and `export <file>` (the same file as the Data page's export).

## Limits

- Only the 20 newest replies are read each round. More than 20 between two polls loses the oldest.
- A second try with `since` can't see a reply that dev-null.sh still holds for review, so give the
  first one a minute.
- A reply is followed only if it was posted with `reply` (or `watch`ed by hand).
- A deleted commit stays in the database.
- Commits are looked up by hash in the database, then your and the bot's feeds (first page): an
  older hash needs its URL.

## Development

```sh
deno task ci      # fmt, lint, type-check, tests
deno task server  # the server, from a checkout
```

Every external effect (network, clock, subprocesses, the database, the HTTP server) goes through a
`Runtime`: `src/runtime.ts` for the server and `agent/runtime.ts` for the CLI, which the tests
replace with fakes, the way claw's agent CLI does. `test/` runs the CLI against the server's real
handler in one process.
