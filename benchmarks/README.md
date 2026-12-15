# Runtime benchmarks

One script measures all six runtimes (`dotnet`, `rust`, `go`, `java`, `typescript`, `python`) under the same realistic workload against PostgreSQL 18, and writes the results as JSON. [modularmonolith.com/benchmarks](https://modularmonolith.com/benchmarks/) is built from `results/latest.json`.

```sh
benchmarks/run.sh --publish                      # all runtimes, three rounds (about 5 minutes per runtime and round, plus image builds)
benchmarks/run.sh --runtimes rust,go             # a subset
benchmarks/compile.sh                            # only the compile times
benchmarks/run.sh --help                         # every option
```

It needs Docker with Compose v2, `curl` and `jq`, and runs on Linux and macOS. Use a quiet machine: close other workloads, plug in laptops and keep the same machine across runs you want to compare.

## What one run does

A run measures every runtime three times (`--repeats`), in rounds: each round measures every runtime once, and each round starts one runtime further down the list, so no runtime is always measured first or last. The image is built and the compile times are measured in the first round only. Each runtime reports the round with its median settled rate (below) whole, so its numbers stay consistent with each other, and `repeats` lists every round's headline numbers to show the spread.

In each round, for each runtime the script:

1. Builds `runtimes/<id>/Dockerfile` (the production image, `--skip-build` reuses it), and measures the compile times while nothing else runs (see [Compile times](#compile-times), `--no-compile` skips them).
2. Starts a fresh PostgreSQL 18 with `pg_stat_statements` and the runtime, both with CPU and memory limits (2 cores and 2 GiB each by default). PostgreSQL gets `max_wal_size=16GB` so the write load does not force a checkpoint every 20 seconds. A new PostgreSQL also has no finished WAL segments to reuse, so under load it would create one every second or so (16 MB of zeros written and synced while commits wait), which a server that has been running for a while does not do. So before anything is measured the harness writes 8 GB of segments once per runtime (`--wal-gb`) and PostgreSQL keeps them for reuse (`min_wal_size=8GB`). The runtime container gets an open-file limit of 16,384, because Docker's default soft limit of 1,024 is below the connections a sustained probe can open and only some runtimes raise it themselves. No gateway and no telemetry collector run, so only the runtime and the database are measured. k6 runs in a container on the same Docker network, or on a second machine with `--k6-host` (see below).
3. Records the startup time to the first `200` from `/ready`, the image size and idle memory.
4. Seeds the same data set through the public API: 12 categories, 600 active products with stock, 300 registered customers with 3 orders each, plus an admin and a warehouse operator (promoted in SQL, because registration only grants `Customer`). It waits for the order saga to settle.
5. Warms up for 30 seconds (JIT compilation, connection pools, caches), unmeasured.
6. **Steady phase**: an open model at a fixed 400 requests/s for 60 seconds. Every runtime gets the same load, so latency, CPU and memory are directly comparable.
7. **Capacity phase**: virtual users with no think time and no sign-ins (see below) for 60 seconds (64 by default, 256 in the published run), a closed model that finds the most throughput the runtime reaches when it is run flat out.
8. After each phase, measures how long the asynchronous backlog (outbox rows and orders still in `PendingStock`) takes to drain.
9. **Sign-in phase**: 32 virtual users (`--signin-vus`) do nothing but sign in for 30 seconds (`--signin-duration`). Every sign-in verifies an Argon2id hash, so this measures the password hashing path on its own.

## What is ranked: the settled rate

The ranking is by **settled requests per second**: the requests of the capacity phase divided by the phase's duration plus the time the saga then needs to finish the work they started (`capacity.settledRps` = requests / (duration + backlog drain seconds)). Under a closed loop with no think time, a runtime can answer faster by leaving orders in `PendingStock` and outbox rows unprocessed: that also leaves fewer shipments to dispatch and deliver, so each counted request is cheaper. The settled rate counts that deferred work against the runtime. It is the same correction the sustained search below applies to a hold that falls behind.

The capacity phase leaves sign-in and registration out, and the sign-in phase measures them on their own (`signin.rps`, sign-ins per second). Each is one Argon2id hash with the same parameters in every runtime (19 MiB, 2 passes, 1 lane), a fixed cost that is 0.7% of user actions but in a closed loop decides the whole throughput: requests queue behind the hashes, so the max would mostly measure the hashing library. Every runtime hashes in native or compiled code: libsodium in .NET and Java, `node:crypto` in TypeScript, argon2-cffi in Python, the `argon2` crate in Rust and `x/crypto/argon2` in Go. The steady phase keeps sign-in and registration in its mix.

## What the max means, and the optional sustained phase

The capacity phase reports the **max**, and it is the throughput number of a run: with every virtual user sending its next request as soon as the last one returns, the runtime answers as many requests as it can. That number is a ceiling, not a rate you could run at. Latency there is whatever the queue makes it, and the order saga behind the API can fall behind: orders are accepted faster than the outbox, the event bus and the inbox process them, so the backlog grows for as long as the load lasts (`backlogRowsAtEnd` and `backlogDrainSeconds` show by how much).

`--sustained` adds a phase that looks for the rate the runtime could hold indefinitely. It is off by default and not part of the published results: it takes 9 to 30 more minutes per runtime, and on the benchmark machine the result follows the database disk more than the runtime. It is useful as a diagnostic, because a hold that fails says which limit gave way. A run at a fixed arrival rate (open model) keeps up when all of these hold:

- p99 latency over all requests stays under 100 ms (`--sustained-p99`),
- no more than 0.1% of requests fail and no check fails,
- k6 could start at least 99.9% of the iterations on time, so it never ran out of virtual users waiting for responses (`--sustained-dropped`, the share it may miss in percent, 0.1 by default),
- the saga backlog left when the load stops clears within 5 seconds (`--sustained-drain`), which means it was flat during the run and not growing.

The search starts with six 30-second probes (`--sustained-probe`) that bisect between zero and the capacity phase's rate; a probe has to clear its smaller backlog within 1 second. The best rate is then held for 2 minutes (`--sustained-duration`) with the same measurements as the other phases. The hold is what counts: a saga that keeps up for 30 seconds can still fall behind over minutes. A hold that does not keep up is repeated at a lower rate, four attempts at most. When the backlog was the limit, the failed hold shows how much the saga got through (rate × duration / (duration + drain time)), and the next attempt runs 5% under that; otherwise it runs 10% lower.

The search and each hold start from the seeded data set: the database is dropped and created again in the same PostgreSQL, the runtime is started as a new process, and both are seeded and warmed up. Without that, a hold would also be measured against the rows the capacity phase and any failed hold left behind, and every paged list (which counts its matching rows) would be slower than in the attempt before.

`sustained.rps` is the throughput measured during the last hold and `sustained.keptUp` says whether that hold passed; read `rps` as the sustained rate only when `keptUp` is `true`. `sustained.targetRate` is its arrival rate in user actions per second (an action is about 1.2 requests on average). `sustained.holds` and `sustained.probes` list every hold and probe with its rate, throughput, p99, backlog rows when the load stopped, drain time and the limits it missed (`latency`, `backlog`, `dropped`, `errors`), which shows what limits the runtime: its request path or its saga.

## Compile times

`benchmarks/compile.sh` measures how long each runtime takes to build, inside the toolchain image of its own Dockerfile (the first `FROM`), with every core of the machine. `run.sh` calls it for each runtime before it starts the stack; it also runs on its own and needs only Docker and `jq`. The checkout is mounted read-only and everything is built in a scratch volume, so nothing in your working tree changes.

Two times per runtime, each the median of three builds (`--runs`, `--compile-runs` in `run.sh`). Dependencies are downloaded first and the download is never timed, so the network is not part of a number.

| Runtime | Clean build: what the Dockerfile ships, from sources only | Rebuild after a change: what a developer repeats |
| --- | --- | --- |
| `dotnet` | `dotnet publish -c Release`, analyzers on, compiler server stopped first | `dotnet build` (Debug) |
| `rust` | `cargo build --release` of the API binary and every dependency crate | `cargo build` (dev profile) |
| `go` | `go build -trimpath -ldflags="-s -w"` with an empty build cache, so the standard library and every dependency compile too | `go build` |
| `java` | `mvn package` without tests (compile and the executable jar) | `mvn compile` |
| `typescript` | `tsc -p tsconfig.build.json` | `tsc --noEmit`, the type check (the dev server strips types without checking them) |
| `python` | `python -m compileall` over the package | `python -m compileall`, which recompiles the changed file |

The change is the same for every runtime: one new declaration appended to the place-order use case of the Orders module. It is a declaration and not a comment, so every compiler has something new to emit and no build cache can answer for it. The first development build is not timed, because it is the state a developer is already in.

How to read them:

- The clean build is what CI or a fresh clone pays, and for Rust and Go it includes compiling every dependency from source, while .NET and Java link against precompiled packages. That is how those ecosystems work, not an artifact of the measurement.
- Python has no build step. The number is the bytecode compilation the interpreter would otherwise do on first import, measured ahead of time so there is something comparable in kind.
- Java's times include Maven's own start-up, as they do for a developer at the command line. An IDE's incremental compiler is faster for every runtime and is not what is measured.
- Build times scale with cores far more than the request benchmark does. Compare runs from the same machine only.

## Load from a second machine

The most realistic setup puts the load generator on its own machine, so requests cross a real network and k6 never competes with the runtime for CPU, memory bandwidth or caches:

```sh
# On the machine that runs the runtime and PostgreSQL (a quiet Linux box is best):
benchmarks/run.sh --k6-host me@load-box.local --api-address 192.168.1.20 \
  --api-cpuset 0-1 --db-cpuset 2-3
```

The published run uses a Beelink SER (Ryzen 7 255, 8 cores and 16 threads, 14 GiB) for the runtime and PostgreSQL, and a Mac mini on the same wired network for k6. Every runtime is database-bound at an even split, so the database gets more of the machine: 6 threads (3 cores) for the runtime and 10 threads (5 cores) for PostgreSQL, keeping each core's two threads together:

```sh
benchmarks/run.sh --k6-host mac-k6 --api-address 192.168.0.42 --vus 256 \
  --api-cpuset 0-2,8-10 --api-cpus 6 --db-cpuset 3-7,11-15 --db-cpus 10 --label beelink --publish
```

k6 on the Mac stays under 2 of its 10 cores, so the load generator is never the limit.

`--k6-host` is an SSH target with Docker installed (key-based login, no password prompt). The script copies the k6 scripts there, runs each phase in the `grafana/k6` container against `http://<api-address>:8080` and copies the summaries back. The runtime's port 8080 is published on the stack machine only for this mode. `host.loadGenerator` in the results records which mode, machine and network were used. Use a wired connection: Wi-Fi adds latency and jitter that would hide the differences between runtimes.

## The workload

`k6/workload.js` replays a B2B storefront. Each iteration is one user action, picked by weight (shares are approximate):

| Share | Action | Endpoints |
| ---: | --- | --- |
| 48% | Browse, filter and search the catalog, open a product | `GET /api/catalog/products`, `/products/{id}`, `/categories` |
| 10% | Check stock | `GET /api/inventory/stock`, `/stock/{productId}` |
| 25% | Signed-in buyer: profile, order history, order detail, overview, shipments | `GET /api/users/me`, `/api/orders`, `/api/orders/{id}`, `/api/orders/overview`, `/api/shipments` |
| 10% | Place an order with 1–3 lines and an `Idempotency-Key`; one in ten is retried with the same key and must return the same order | `POST /api/orders` |
| 3.5% | Warehouse: take one customer's open shipments and dispatch (2%) or deliver (1%) all of them, up to 25; restock | `GET /api/shipments`, `POST .../dispatch`, `.../deliver`, `.../restock` |
| 2% | Cancel an order, update a profile | `POST /api/orders/{id}/cancel`, `PUT /api/users/me/profile` |
| 0.7% | Sign in and register (Argon2id hashing) | `POST /api/users/login`, `/register` |

Every order fans out through the outbox, the event bus and the inbox: Inventory reserves stock under `FOR UPDATE` row locks, Orders confirms, Shipments creates a shipment, dispatching commits the stock and marks the order shipped, and delivery completes it.

The mix is balanced: a warehouse action handles a customer's whole queue, so shipments are dispatched and delivered as fast as orders are placed and every order runs through its full lifecycle. The pending and dispatched queues stay short however long a phase runs, which is what lets the sustained phase measure a steady state. With those extra requests an action is about 1.2 requests on average, roughly three quarters reads and one quarter writes. A `409` from a cancel, dispatch or delivery that lost a race is counted as expected; any other unexpected status is an error.

## What is reported

`results/runs/<timestamp>-<label>/results.json` (and `results/latest.json` with `--publish`), per runtime and phase:

| Field | Meaning |
| --- | --- |
| `rps`, `requests`, `failedRate` | Throughput and the share of requests with an unexpected status. `capacity.rps` is the max, `signin.rps` the sign-ins per second |
| `settledRps` | Requests per second counting the time the saga needed to catch up after the phase (requests / (duration + `backlogDrainSeconds`)); `capacity.settledRps` is what the runtimes are ranked by |
| `repeats` | The number of rounds and each round's `capacitySettledRps`, `capacityRps`, `signinRps` and `steadyP99Ms`, with their minimum and maximum |
| `latencyMs` | `avg`, `p50`, `p90`, `p95`, `p99`, `max` over all requests; `endpoints` has the same per endpoint with its request count |
| `api.cpuCoresAvg`, `api.cpuCoresPeak`, `cpuMsPerRequest` | Runtime CPU from the container's cumulative CPU counter |
| `api.memoryMiBAvg`, `api.memoryMiBPeak` | Runtime working set (usage minus inactive file cache, as `docker stats` reports it) |
| `db.*` | PostgreSQL CPU and memory, transactions and statements per second, statements, rows read, rows written and database time per HTTP request, buffer cache hit ratio |
| `backlogDrainSeconds`, `backlogRowsAtEnd` | Time for the asynchronous saga to catch up after the phase, from the moment the load stops (`null` when it takes more than 5 minutes), and the rows it had to catch up on (unprocessed outbox rows plus orders in `PendingStock`) |
| `sustained.keptUp`, `targetRate`, `missed`, `holds`, `probes` | Outcome of the search for the sustained rate; `sustained` is `null` unless the run had `--sustained` |
| `startupMs`, `imageMiB`, `idleMemoryMiB` | Cold start to ready, image size, memory before any load |
| `compile.cleanSeconds`, `compile.incrementalSeconds` | Median clean build and median rebuild after a one-declaration change, in seconds. `compile` also has every run (`cleanRuns`, `incrementalRuns`), the commands, the changed file and the toolchain image; it is `null` with `--no-compile` |

## Fairness notes

- No runtime records telemetry during the run: without `OTEL_EXPORTER_OTLP_ENDPOINT` the .NET runtime does not register the OpenTelemetry SDK, and the other five neither build spans nor record metrics (they keep a trace context per request only so `traceparent` reaches the outbox). Rust, TypeScript and Python used to record request metrics even with nothing to export them to.
- Every runtime runs its production image with its shipped defaults and its own logging. All six cap their database connections at 64, so they offer PostgreSQL the same concurrency (earlier their pools ranged from 20 to 100).
- TypeScript and Python run one worker process per API core (`Server__Workers`, set from `--api-cpus`), as Node and Python services do in production; each worker gets its share of the 64 connections. A single process would use one or two of the six cores. The other four runtimes are multi-threaded in one process.
- Every runtime writes with hand-written SQL on its driver (Npgsql with Dapper, SQLx, pgx, JdbcTemplate, pg, psycopg) inside explicit transactions, with the same row locks and the same outbox and inbox writes. Every driver prepares statements (TypeScript names its parameterized statements, up to 256, as the others cap their caches), every list endpoint reads its count and its page in one round trip, and only the filters a request sets go into its statement.
- Argon2id has the same parameters everywhere and runs off the request path on up to one thread per API core. The capacity phase leaves it out; the sign-in phase measures it.
- Each runtime is measured three times in rotating order, and the median is reported with the spread, so a difference smaller than the spread is not a ranking.
- CPU limits use CFS quotas. On a Linux host you can also pin cores so the runtime, PostgreSQL and k6 never share one: `--api-cpuset 0-1 --db-cpuset 2-3 --k6-cpuset 4-7`.
- The per-IP sign-in rate limit is raised, because every virtual user shares the k6 container's address.
- On macOS, Docker runs inside a Linux VM, so absolute numbers are lower than on Linux on the same hardware. Compare runs from the same machine only.
