# Contributing to AIOManager

Thank you for even considering this. AIOManager started as something I built strictly for myself and I genuinely didn't expect anyone to find it, let alone want to contribute to it. PRs are welcome and I appreciate anyone willing to put in the time.

Feel free to fork the project and build whatever you want. If I happen to see a PR and want to merge it, cool. If not, no worries! The project is feature-complete as of v2.0. Bug fixes and quality-of-life improvements are welcome, but large architectural changes are unlikely to be merged.

---

## How the project is structured

There are two parts to this:

```
/          The frontend (React + Vite + TypeScript)
/server    The sync and Autopilot backend (Node.js + Fastify + SQLite)
```

The frontend is a fully client-side app. The server is optional and only needed if you're working on cloud sync, Autopilot rules, or webhooks. The app works fine without it using local storage only.

---

## Getting it running locally

### What you need

- Node.js v22.6 or higher (required for --experimental-strip-types + --env-file)
- npm v9 or higher

### Frontend

```bash
npm install
npm run dev
```

That runs on `http://localhost:5173` by default. For a production build it's just `npm run build`.

### Faster lint in a fresh worktree (optional)

`npm run lint` stays the source of truth and now uses
`--cache --cache-strategy content` by default, so a restored cache survives
fresh checkouts. For repeated full lint runs across many worktrees, the
opt-in content-cache seeding scripts remain available:

```bash
# Once, in a worktree you trust: fresh full run, cache kept only if clean
npm run lint:content:seed

# In a new worktree: copy that donor cache in privately, rewrite its paths
# to this worktree, then run the same full lint with --cache-strategy content
ESLINT_CONTENT_DONOR=/abs/path/to/donor-worktree npm run lint:content
```

Rules and file scope are identical to `npm run lint`. The cache lives in
`.eslintcache-content` (gitignored, never shared writable). Content hashing
detects edits even when size and mtime match, and config changes still
invalidate entries. Delete `.eslintcache-content` to re-seed. Use donors with the same installed
lint dependencies. After changing plugins or parsers, regenerate the donor.
For a cache-free check, run
`npm exec -- eslint . --report-unused-disable-directives --max-warnings 0` in
a worktree with dependencies installed. Plain `npm run lint` uses its own
content-strategy cache (`.eslintcache`, gitignored); `lint:content:seed`
and `lint:content` use the separate `.eslintcache-content` cache described
above for cross-worktree seeding.

### Server (only if you need it)

```bash
cd server
npm install
```

Then run it **from the repository root** so it picks up your `.env`:

```bash
npm run server
```

(`npm run dev` at the root runs both the frontend and the server together — that's the easiest path.)

You'll need a `.env` file at the repository root (copy `.env.example`). It documents every variable; the essentials:

```env
# Encryption key for data at rest. If you leave this blank, a random one gets
# generated and saved to DATA_DIR/server_secret.key on the first run. That's fine for local dev.
ENCRYPTION_KEY=

# Port. The server's default is 1610; the sample sets 16100 so a dev instance
# doesn't clash with a Docker install on 1610.
PORT=16100

# Where the database and secrets are stored (default is ./data)
DATA_DIR=./data
```

In dev, the frontend proxies `/api` calls through Vite to your `PORT` (16100 in the sample). Run both and they connect.

---

## The stack

| | |
|---|---|
| Frontend | React 19, TypeScript, Vite |
| Styling | Tailwind CSS + shadcn/ui |
| State | Zustand |
| Local storage | localforage (IndexedDB) |
| Backend | Fastify, SQLite via better-sqlite3 |

---

## Submitting a PR

1. Fork the repo and create a branch off `main`
2. Make your changes, keep them focused on one thing
3. Run `npm run lint` and `npm run typecheck` — both must pass clean
4. Open a PR against `main` and describe what you changed and why

### Faster typecheck feedback while iterating

`npm run typecheck` runs a full one-shot check on every invocation. If you are making many small edits in one session, you can keep TypeScript in watch mode for faster feedback on each save:

```bash
npm run typecheck -- --watch --preserveWatchOutput --tsBuildInfoFile .watch.tsbuildinfo
```

Stop it with Ctrl-C when you are done. The separate cache file keeps watch state apart from the normal `.tsbuildinfo` used by `npm run typecheck`, and it is already covered by the `*.tsbuildinfo` ignore rule.

Tradeoff: the first check after starting watch mode, and the first edit after that cold start, cost about as much as a full check. Later edits are checked incrementally and are usually much faster to get feedback on, so this pays off over a longer editing session and may not be worth it for a one or two edit change.

Watch mode is feedback only: it stays running and does not give you a pass or fail exit code. Always stop it and run `npm run typecheck` as the final check before submitting. That one-shot run must pass clean.

### Good places to start

- Open bug reports on GitHub
- Edge case handling or error messages that could be clearer
- Mobile and responsive layout issues
- Docs

### A few things to keep in mind

- Keep changes small and targeted. One focused PR is a lot easier to review than a large one touching everything.
- If you're fixing a bug, describe how to reproduce it.
- CI enforces `npm run lint` (zero warnings allowed) plus typechecks, and a pre-commit hook lints staged TS/TSX — run `npm run lint` locally before pushing.
- This is maintained on a best-effort basis so reviews may take some time. I appreciate the patience.

---

## Questions

If something seems like a bug or you want to run an idea by me before writing code, just open a GitHub issue. That's the best place for it.
