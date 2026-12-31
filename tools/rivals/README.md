# Rivals benchmark

Runs Twinwire, Socket.IO, Colyseus and geckos.io through the same network scenarios, with the same payloads and the same
measuring code. Results of the last recorded run: [validation/RIVALS.md](../../validation/RIVALS.md).

```sh
npm install && npm run build         # in the repository root: Twinwire is loaded from its dist/
cd tools/rivals && npm ci
sudo node run.mjs                    # every stack, every scenario; writes results.json (about 45 minutes)
node report.mjs                      # results.json as markdown tables
```

Linux only, as root: each run gets its own pair of network namespaces joined by a virtual cable, shaped with `tc tbf` and
cut with `iptables`. They are removed afterwards. Nothing outside them changes. This package has its own lockfile with
exact versions, so the library gains no dependency.

| Option | Default | |
|---|---|---|
| `--only` | `healthy,slow,freeze,cut,sweep,cpu` | Scenarios to run |
| `--stacks` | all | For example `twinwire:ws,socketio` |
| `--reps` | 5 (`sweep`: one per length) | Repetitions. Each starts one stack further on, so the order and neighbours change |
| `--parallel` | 2 | Shaped runs at once. `cpu` always runs alone |
| `--out` | `results.json` | An existing file is added to, so a long run can be split up |
| `--cc` | `cubic` | TCP congestion control inside the namespaces, e.g. `bbr` |
| `--slow` | `96kbit` | Rate of the slow link |
| `--verbose` | | Show what the stacks print |

`TWINWIRE_SDK_ROOT=/path/to/another/build` measures another Twinwire (use another `--out`).

## Scenarios

The server sends a 500-byte snapshot 30 times a second: a timestamp, a tick and 122 floats that all change every tick.
The client sends a 24-byte input 30 times a second. Every link is shaped the same in both directions, with a 30 kB queue.

1. **healthy**: 20 Mbit/s for 15 s.
2. **slow**: 5 s at 20 Mbit/s, 10 s at 96 kbit/s, 12 s at 20 Mbit/s. The snapshots alone need 120 kbit/s.
3. **freeze**: the link holds everything for 5 s, then delivers it.
4. **cut**: for 3 s every TCP packet is answered with a reset, so connections close and new ones are refused, and every
   UDP packet is dropped. **sweep** repeats it with cuts of 1.5 to 5 s, because how soon a client is back depends on where
   its retry schedule happens to fall. One round of lengths says little about stacks with random waits; the recorded run
   did three (`--only sweep --reps 18`).
5. **cpu**: 50 clients in two processes, 20 Hz both ways, over loopback. Only the server process is measured.

In 3 and 4 both sides also send a numbered reliable event 5 times a second, before, during and after the outage.

An age is the arrival time minus the time in the snapshot, both from the kernel's monotonic clock, which all processes on
one machine share. Bytes are the server's network interface counters, so they include every header down to Ethernet.
In the JSON, event counts that are 0 are left out.

## How each stack is set up

`stacks/*.mjs` has one file per stack behind one small interface (described in `peer.mjs`), with the source of each choice.

- **Twinwire**: defaults, from this repository. `twinwire:rtc` is the setup its README describes, `twinwire:ws` is the same
  without `node-datachannel`. States go out on its 60 Hz pump. `twinwire:ws-flush` calls `session.flush()` after each
  snapshot instead, and only runs in `healthy`, where it matters.
- **Socket.IO**: WebSocket only, `connectionStateRecovery` for 2 minutes, `volatile` snapshots and inputs, `retries: 3` with
  `ackTimeout: 10000` for client events. Server events are plain room emits, because recovery only replays emits without an
  acknowledgement. Default parser.
- **Colyseus, state sync** (`colyseus:state`): what its docs lead with. The same 122 floats are `float32` fields of a
  schema, inputs use `defineInput()` and `room.input()`.
- **Colyseus, raw messages** (`colyseus:messages`): the same 500 bytes as the others, with `broadcastBytes()` and `sendBytes()`.
- Both Colyseus variants call `allowReconnection()` in `onDrop()` and `broadcast()`/`send()` events. Two settings differ from
  the defaults, both in its favour: the patch goes out with the tick that made it (`patchRate = null` and
  `broadcastPatch()`) instead of on a second timer, and `maxEnqueuedMessages` is 100 instead of 10, because the client
  sends 15 events during a 3 s cut and would drop the oldest five.
- **geckos.io**: defaults (unordered, no retransmits, `autoManageBuffering`). Snapshots and inputs are raw messages, events use
  `{reliable: true}` with its default 10 sends 150 ms apart. Its docs cover browser clients only, so the client runs on the
  WebRTC polyfill of the `node-datachannel` version its server depends on. Twinwire's client does the same with its own.

## What this doesn't show

- No browsers, phones or mobile networks. Node clients have no page lifecycle, no `online` event and different WebRTC
  timeouts from a browser's.
- No packet loss and no added latency (the kernel this was written on has no `netem`). Datagrams help most on lossy links,
  so the benefit of WebRTC, for Twinwire and geckos.io alike, is not measured.
- Every value changes every tick. That is the worst case for Colyseus state sync, which sends only what changed; in a game
  where little changes it would send far less than 500 bytes.
- Not tried: Colyseus over uWebSockets.js or its experimental WebTransport, Socket.IO over WebTransport or with another
  parser, Twinwire over WebTransport.
- This benchmark comes from the Twinwire project itself, so it isn't independent. Corrections to how another stack is
  configured are welcome.
