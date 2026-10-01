# Offline server export

The operator must first review and finish all source changes. The exporter
refuses a dirty tree, including untracked files. Its allow-list comes from
`git ls-files` plus the required nonempty `library.sqlite3` artifact; it excludes
tests, secrets, local dependencies, build output and `store/`.

Stage OUTSIDE the repository into a new directory with an existing parent:

```sh
bash scripts/stage-server-deploy.sh /private/tmp/operator-api-export
```

The exporter verifies membership, byte equality and the runtime dependency graph,
and prints file count and total bytes. Expect about 76 files and about 9 MB;
inspect any material difference before proceeding. From the export, double-check:

```sh
cd /private/tmp/operator-api-export
find . -type f | wc -l
du -sh .
```

Only after reviewing that export, the operator links it explicitly to project
`operator-api`, environment `production`, service `api`, from INSIDE the export:

```sh
railway link --project operator-api --environment production --service api
railway up --no-gitignore --service api
```

These are operator instructions, never commands run by offline tests. Never run
this upload from the repository or an export inside it: repository ignore rules
exclude export directories and a root upload can include private store files.
Dockerfile: `server/Dockerfile`; base image: `node:22-slim`.

# Account spend guard

`OPERATOR_ACCOUNT_DAILY_USD_CAP` defaults to USD 5 over the trailing 24 hours;
zero disables it and invalid values use the default. New reservations count
recorded actual spend plus live, certain holds. Uncertain and crash-swept work
counts at its recorded actual cost for 24 hours, without adding its reserve again.
Settled studies can finish their paid reading without a second account cap check.
Live holds produce a one-minute recheck deadline; settled spend expires after
24 hours. A reserve larger than the cap returns a distinct refusal with no reset
promise. Study prices are unchanged. Model reserves and enforced prompt budgets
are specified in `server/src/model-budget.js` and the hosted tools registry.
