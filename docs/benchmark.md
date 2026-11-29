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

## Measurement scope

The benchmark covers metadata edits over loopback and uses the SQLite demo. Test PostgreSQL separately with a remote client, attachments, and realistic timing before setting a production latency objective.
