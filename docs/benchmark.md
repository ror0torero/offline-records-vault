# Local sync benchmark

Run from the project root.

```sh
npm run bench -- 16 30
npm run bench -- 32 30
```

Each client creates an independent synthetic record. After setup, clients concurrently submit 30 sequential edits each. Timing starts before the HTTP write and ends when the client verifies the corresponding operation in the paginated change feed. Both reads and writes verify the history digest. The runner verifies each value, replays the last write per client, and checks that replay leaves the final cursor unchanged. A fresh file-backed SQLite database and HTTP server run on loopback for each invocation.

Each table reports the median of three fresh runs for each metric at each load. Write and replay counts are per run.

## Linux

| Concurrent clients | Confirmed writes | Checked replays | Writes per second | p50 | p95 | p99 |
|---:|---:|---:|---:|---:|---:|---:|
| 16 | 480 | 16 | 1,245.4 | 11.10 ms | 22.03 ms | 70.45 ms |
| 32 | 960 | 32 | 1,182.6 | 21.11 ms | 48.41 ms | 171.62 ms |

The runs used Linux x64, Node v24.22.3, and an AMD EPYC 9V45. End-of-run SQLite database sizes ranged from 532,480 to 540,672 bytes at 16 clients and 1,089,536 to 1,097,728 bytes at 32 clients. The server and clients shared one Node process. The p95 varied across runs from 21.25 to 30.01 ms at 16 clients and 41.60 to 52.61 ms at 32 clients.

## Windows

| Concurrent clients | Confirmed writes | Checked replays | Writes per second | p50 | p95 | p99 |
|---:|---:|---:|---:|---:|---:|---:|
| 16 | 480 | 16 | 241.4 | 64.13 ms | 79.85 ms | 104.70 ms |
| 32 | 960 | 32 | 255.8 | 121.33 ms | 163.10 ms | 195.18 ms |

The v0.8.0 runs used Windows x64, Node v24.22.1, and an Intel Core i5-1035G1. The p95 ranged from 78.50 to 92.15 ms at 16 clients and 144.38 to 207.37 ms at 32 clients. The server and clients shared one Node process.

## PostgreSQL with concurrent attachments

Set `VAULT_BENCH_DATABASE_URL` to a **disposable, empty local PostgreSQL database**. Its login must be able to create the vault schema. The runner refuses to start if the schema already exists. For each run it creates a fresh schema and removes it after verification.

```sh
npm run bench -- 16 20 4
npm run bench -- 32 20 8
```

Each simulated client edits a different record in one shared account. The third argument sets how many concurrent transfers start alongside the editors. Each transfer uploads a 640 KiB file through the browser's resumable protocol, downloads it, and compares every byte. The recorder measures edit latency from submission through change-feed confirmation, and file latency from the first upload request through download verification. The edit rate uses the duration of the entire mixed workload.

| Concurrent editors | Confirmed edits | Checked replays | Verified transfers | Edits per second | Edit p50 | Edit p95 | Edit p99 | Median transfer |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 16 | 320 | 16 | 4 | 63.8 | 208 ms | 586 ms | 993 ms | 1.77 s |
| 32 | 640 | 32 | 8 | 61.4 | 441 ms | 1,146 ms | 1,723 ms | 3.03 s |

The runs used PostgreSQL 18.6, Windows x64, Node v24.22.1, and an Intel Core i5-1035G1. At 32 editors, p95 ranged from 811 to 1,179 ms across the three runs. The client and API shared one Node.js process, and PostgreSQL ran in a separate process on the same PC.

## Measurement scope

These are synthetic, loopback experiments. The SQLite tables measure metadata-only traffic. The PostgreSQL table measures a shared-account workload with attachments. Measure remote latency, larger data sets, and sustained mixed traffic before setting a production latency objective.
