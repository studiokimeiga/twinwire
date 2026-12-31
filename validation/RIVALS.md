# Twinwire next to Socket.IO, Colyseus and geckos.io

Measured on 2026-12-30 with [tools/rivals](../tools/rivals/README.md), which describes the scenarios, how each stack is set
up and why. The benchmark comes from the Twinwire project itself, so it isn't independent.

- Twinwire commit `7660f8e`. **This is 3.3.0 plus the slow-link change that 3.4.0 contains.** 3.4.0 also sends each
  tick in one write and can hand sessions over through a restart; it was not measured here. The others are released
  versions.
- twinwire 3.3.0, node-datachannel (Twinwire) 0.33.4, @colyseus/core 0.18.31, @colyseus/schema 5.0.53, @colyseus/sdk 0.18.11, @colyseus/ws-transport 0.18.6, @geckos.io/client 3.1.0, @geckos.io/server 3.1.0, socket.io 4.8.4, socket.io-client 4.8.4, node-datachannel (geckos.io) 0.32.1.
- Node v22.24.0, Linux 6.18.44, 4 cores of an Intel Xeon at 2.30 GHz, TCP cubic. Node clients on the same machine.
- 263 runs and 66 more for the checks at the end. None failed and no stack reported an error. Raw numbers: [rivals.json](rivals.json),
  [rivals-64kbit.json](rivals-64kbit.json), [rivals-128kbit.json](rivals-128kbit.json), [rivals-bbr.json](rivals-bbr.json),
  [rivals-npm-3.3.0.json](rivals-npm-3.3.0.json).

## Reading the results

Below, one stack is "ahead" of another only if their ranges over all repetitions don't overlap. Otherwise it is a tie.
With 3 to 5 repetitions that is a rough rule, not a statistical test.

| Scenario | Twinwire is ahead | Tie | Twinwire is behind |
|---|---|---|---|
| Healthy link | Bytes over WebSocket: down against all but Colyseus raw messages, up against Socket.IO and geckos.io | Latency, if the game calls `flush()`. Bytes over WebRTC: down with geckos.io and Socket.IO, up with Socket.IO | Latency by default: 8.5–8.8 ms against 0.3–0.5 ms for every other stack. Bytes both ways against Colyseus raw messages, and up against Colyseus state sync. Bytes up over WebRTC against geckos.io |
| Slow link | Age of snapshots while it is slow. Current again 11 to 215 ms sooner | Same player | Snapshots per second: Colyseus raw messages delivers the most. Over WebRTC Twinwire delivers the fewest, level with Colyseus state sync |
| Freeze | Few old snapshots delivered. Current again 11 to 46 ms sooner | Same player, and no event lost, repeated or reordered, for every stack | |
| 3 s cut | Events sent to a player who is offline arrive, which Colyseus doesn't provide. Order of events, against geckos.io | Same player. No event lost, with Socket.IO and geckos.io. Time to play again, with Socket.IO (over WebRTC the ranges just touch) | Time to play again: against geckos.io, and over WebRTC against Colyseus. Over WebSocket the ranges overlap with Colyseus, but the median is 1 s against 0.03 s |
| Other cuts, 3 runs each | Against Colyseus and geckos.io at 1.5, 2, 3.5 and 4 s, against Socket.IO at 2 and 4 s | Over all lengths together, and at 2.5 s | 5 s over WebSocket: 4.0–5.0 s against 1.2–1.3 s for Colyseus and geckos.io and 0.7–3.4 s for Socket.IO |
| Server CPU | | Over WebSocket, with the other WebSocket stacks | Over WebRTC the highest of all: about 1.3 times geckos.io in every repetition (the ranges just touch) and roughly 4 to 5 times the WebSocket stacks |

What is behind these:

- **Healthy link.** Twinwire sends states from a 60 Hz pump, so one waits up to 16.7 ms and 8 ms on average. The others send
  at once. `session.flush()` removes the wait. On a real connection this comes on top of the network's own latency.
- **Slow link.** The link carries about 12 kB/s and the snapshots need more, so every stack fills it completely. The
  others keep sending into the queue: their snapshots arrive 1.3 to 1.9 s old (median), and what is on screen is 1.4 to
  2.3 s old, 6.8 s at worst. Twinwire notices the queue and skips snapshots instead, and stays at about 0.2 s. All stacks
  are current again within a quarter of a second of the link recovering.
- **This lead is new.** Twinwire 3.3.0 from npm behaves like the others here: 1.3 to 1.6 s late, and 106 to 146 old
  snapshots after a freeze (tables below). The change was developed with the same kind of link, at the same 96 kbit/s, so
  this scenario suits it. It was therefore repeated at 64 and 128 kbit/s (tables below): Twinwire stays ahead at both, by
  less the closer the link comes to being fast enough. At 128 kbit/s its snapshots are 0.10 to 0.15 s old (median) and
  those of the closest rival, Colyseus raw messages, 0.3 s. How it does with latency and loss isn't shown here.
- **A dropped connection.** In 1 of 5 slow runs Colyseus state sync lost its connection (code 1006) just as the link
  recovered, and was back 0.2 s later as the same player. It also happened in 1 of 3 runs with BBR and, at 64 kbit/s, in all 3
  and in 1 of 3 with raw messages. Probably the server's
  heartbeat gave up while the answers were stuck in the queue; that wasn't confirmed.
- **The 3 s cut is the kindest length for Colyseus and geckos.io.** In every cut from 1.5 to 5 s they came back about 3.1 s
  or 6.3 s after it began (3 of the 10 Colyseus runs with a 3 s cut: 4.1 s). For Colyseus that is its fixed retry schedule
  (0.2, 0.6, 1.4, 3.0, 6.2 s). For geckos.io it looks like a doubling retransmission timer below it; that wasn't checked. A
  3 s cut ends just as they try. In a later run outside these results, Colyseus' retry came a moment too early and the
  same cut cost it 3.2 s (Socket.IO took 3.6 s in that check, also outside its range below). Hence the other lengths in 4b.
- **Twinwire and Socket.IO wait for a random time** so that players don't all return at once, which makes their results
  vary. Twinwire's waits double up to 8 s, Colyseus' up to 5 s. After a longer outage a Twinwire player can wait
  several seconds although the network is back.
- **Twinwire over WebRTC against WebSocket after a cut.** Both use the same reconnect schedule. The difference between
  their medians goes one way in 4 and the other way in 4b, so it is most likely chance.
- **Events to a Colyseus client that is offline** are not provided for. All 75 sent during the cuts were discarded, as were
  those sent before the client was back (5 with raw messages, 10 with state sync). Its answer is to keep what matters in the state.
- **geckos.io** delivered every event, 16 of 565 out of order after the cut. It was used with its default, unordered. Some old
  snapshots (77 or 78 a run) also arrived after the cut.
- **CPU numbers drifted.** They rose over the five repetitions, for Socket.IO from 4.9 to 9.4 %, although the load average
  stayed below 1. Comparing stacks within a repetition is safer: Twinwire over WebRTC took 1.28 to 1.37 times geckos.io's
  CPU every time. Over WebSocket it took 1.11 to 1.37 times that of Colyseus raw messages every time, 1.0 to 1.4 times
  that of state sync, and 0.8 to 1.0 times that of Socket.IO. 50 clients is a small load; none of this says how many
  players a server can hold.

## Results

Cells are the median over the repetitions, with the lowest and highest in brackets.

### 1. Healthy link (20 Mbit/s)

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | Down, kB/s | Up, kB/s |
|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 30 | 8.7 (8.5–8.8) | 16.7 (16.6–17) | 17.3 (17.1–20.9) | 21.6 (21.4–21.9) | 8.3 (8.1–8.4) |
| Twinwire, WebSocket | 30 (30–30.1) | 8.5 (8.5–8.7) | 16.7 (16.5–16.7) | 16.9 (16.9–19) | 18.7 (18.6–18.8) | 4.6 (4.4–4.6) |
| Twinwire, WebSocket, `flush()` | 30 | 0.3 (0.3–0.4) | 0.6 (0.4–0.9) | 2.5 (0.4–5.7) | 18.7 (18.6–18.8) | 4.5 (4.5–4.6) |
| Socket.IO | 30 | 0.4 (0.4–0.5) | 0.7 (0.6–1) | 1.4 (0.7–2.2) | 22.5 (21.9–22.5) | 8.3 (8.1–8.3) |
| Colyseus, state sync | 30 | 0.4 (0.3–0.4) | 0.6 (0.6–1.7) | 2.8 (1.7–4.7) | 22.9 (22.9–23) | 3.1 |
| Colyseus, raw messages | 30 | 0.3 (0.3–0.4) | 0.6 (0.5–0.9) | 2.7 (1.2–4.8) | 17.4 | 3.1 |
| geckos.io | 30 | 0.4 (0.4–0.5) | 0.7 (0.6–1.1) | 2.4 (0.7–3.7) | 20 (18.9–21.5) | 6.9 (4.9–7.3) |

5 repetitions per stack.

### 2. Slow link: during the 10 s at 96kbit/s

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | On screen p50, ms | On screen p99, ms | Down, kB/s |
|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 12.8 (12.4–13.2) | 201 (182–226) | 605 (569–629) | 625 (602–648) | 253 (234–282) | 785 (763–795) | 12.3 (12.2–12.4) |
| Twinwire, WebSocket | 17.7 (17.5–17.9) | 173 (152–202) | 356 (311–404) | 365 (321–436) | 204 (188–227) | 426 (365–460) | 12.3 (12.2–12.3) |
| Socket.IO | 15.1 (14.9–16.7) | 1504 (1467–1697) | 4891 (2884–4930) | 4925 (2915–4963) | 1909 (1867–1920) | 4900 (4880–4952) | 12.3 (12.3–12.4) |
| Colyseus, state sync | 13.2 (9.7–15) | 1877 (1313–2179) | 5101 (4949–6344) | 5133 (4959–6344) | 2334 (2331–2343) | 5505 (5286–6691) | 12.2 (12.1–12.3) |
| Colyseus, raw messages | 20.1 (19.7–20.8) | 1315 (1308–1393) | 2740 (2680–2854) | 2773 (2706–2912) | 1448 (1444–1458) | 3218 (2972–3351) | 12.2 (12.2–12.3) |
| geckos.io | 16.2 (15.9–19.2) | 1813 (1645–1850) | 3283 (2549–3384) | 3286 (2551–3417) | 2035 (1707–2080) | 3308 (2606–3383) | 12.3 (12.2–12.4) |

5 repetitions per stack. "On screen" is the age of the newest snapshot received so far, sampled every 10 ms: it also counts the gaps between snapshots.

### 2. Slow link: the 10 s after it is restored

| Stack | Fresh again after, ms | Age p50, ms | Age p99, ms | Age max, ms | Same player |
|---|---|---|---|---|---|
| Twinwire, WebRTC | 12 (11–19) | 8.8 (8.7–9.5) | 30.3 (20.2–78.5) | 211 (107–237) | yes |
| Twinwire, WebSocket | 11 (5–20) | 8.6 (8.5–9.3) | 31.3 (16.7–108) | 208 (120–231) | yes |
| Socket.IO | 39 (32–41) | 0.4 (0.3–0.5) | 4818 (4296–4888) | 4951 (4430–5021) | yes |
| Colyseus, state sync | 54 (52–220) | 0.4 (0.3–0.4) | 5260 (0.8–5978) | 5392 (2.7–6111) | yes |
| Colyseus, raw messages | 32 (31–32) | 0.4 (0.2–0.4) | 3207 (2953–3309) | 3307 (3052–3442) | yes |
| geckos.io | 38 (35–39) | 0.4 (0.3–0.4) | 3262 (2513–3292) | 3362 (2613–3392) | yes |

5 repetitions per stack. "Fresh again" is the first snapshot under 100 ms old with no older one, and no gap of a second, after it.

### 3. Freeze: nothing moves for 5 s, then the backlog arrives

| Stack | Same player | Fresh again after, ms | Oldest snapshot, ms | Stale snapshots delivered | To client: lost / twice / out of order | To server: lost / twice / out of order |
|---|---|---|---|---|---|---|
| Twinwire, WebRTC | yes | 30 (19–31) | 3579 (3547–3589) | 4 | 0 / 0 / 0 of 455 | 0 / 0 / 0 of 455 |
| Twinwire, WebSocket | yes | 22 (14–24) | 4934 (4919–4953) | 10 (9–11) | 0 / 0 / 0 of 454 | 0 / 0 / 0 of 454 |
| Socket.IO | yes | 49 (42–57) | 4930 (4923–4939) | 130 (126–132) | 0 / 0 / 0 of 451 | 0 / 0 / 0 of 452 |
| Colyseus, state sync | yes | 55 (54–56) | 4919 (4912–4932) | 146 (146–147) | 0 / 0 / 0 of 455 | 0 / 0 / 0 of 455 |
| Colyseus, raw messages | yes | 43 (42–45) | 4932 (4921–4935) | 146 | 0 / 0 / 0 of 453 | 0 / 0 / 0 of 453 |
| geckos.io | yes | 59 (59–60) | 4943 (4915–4959) | 147 (146–148) | 0 / 0 / 0 of 451 | 0 / 0 / 0 of 451 |

5 repetitions per stack. Events are totals over all repetitions.

### 4. Connection cut for 3 s

| Stack | Same player | Playing again after, ms | To client: lost / twice / out of order | To server: lost / twice / out of order |
|---|---|---|---|---|
| Twinwire, WebRTC | yes | 1939 (1743–2841) | 0 / 0 / 0 of 570 | 0 / 0 / 0 of 565 |
| Twinwire, WebSocket | yes | 958 (792–2000) | 0 / 0 / 0 of 565 | 0 / 0 / 0 of 565 |
| Socket.IO | yes | 750 (258–1757) | 0 / 0 / 0 of 565 | 0 / 0 / 0 of 565 |
| Colyseus, state sync | yes | 31 (12–1039) | not provided (a) | 0 / 0 / 0 of 565 |
| Colyseus, raw messages | yes | 35 (18–991) | not provided (a) | 0 / 0 / 0 of 565 |
| geckos.io | yes (b) | 34 (31–57) | 0 / 0 / 0 of 565 | 0 / 0 / 16 of 565 |

5 repetitions per stack. Events are totals over all repetitions. "Playing again" needs both a fresh snapshot at the client and a new input at the server, counted from the moment the network is back.

(a) A message to a client that is offline is discarded. After reconnecting it gets the full room state instead, so anything kept in the state is not lost.

(b) A joined geckos.io client has no TCP connection to lose. For it this was 3 s without UDP, which its WebRTC connection survived. Resuming a player whose WebRTC connection is gone is not provided: a new connection is a new channel with a new id.

### 4b. Playing again after cuts of other lengths, ms

| Stack | All lengths | 1.5 s | 2 s | 2.5 s | 3.5 s | 4 s | 5 s | Same player |
|---|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 435 (21–4129) | 305 (268–1122) | 183 (53–202) | 116 (110–1653) | 1613 (1108–1666) | 974 (203–1289) | 564 (21–4129) | yes |
| Twinwire, WebSocket | 1163 (113–4962) | 798 (419–1015) | 162 (113–531) | 1935 (193–2721) | 1346 (1310–1525) | 646 (630–1599) | 4315 (3966–4962) | yes |
| Socket.IO | 1389 (31–3433) | 1004 (711–2323) | 1020 (1002–2073) | 892 (564–1325) | 1452 (31–2924) | 3384 (2777–3433) | 2534 (655–3377) | yes |
| Colyseus, state sync | 1374 (491–2741) | 1536 (1506–1541) | 1002 (996–1041) | 522 (491–530) | 2705 (2700–2741) | 2205 (2194–2208) | 1230 (1218–1241) | yes |
| Colyseus, raw messages | 1374 (491–2716) | 1514 (1511–1534) | 1017 (1002–1024) | 517 (491–530) | 2707 (2689–2716) | 2224 (2196–2226) | 1219 (1207–1236) | yes |
| geckos.io | 1412 (537–2783) | 1531 (1524–1545) | 1033 (1021–1049) | 539 (537–543) | 2767 (2748–2783) | 2290 (2272–2291) | 1288 (1244–1300) | yes |

18 repetitions per stack. Spread evenly over the 6 lengths.

### 5. Server CPU: 50 clients, 20 Hz, no shaping

| Stack | CPU, % of one core | User, ms per s | System, ms per s | Memory (RSS), MB | Snapshots/s per client | Inputs/s per client |
|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 28.5 (22.8–31.4) | 175 (129–178) | 110 (99.1–136) | 90 (87–93) | 20 (20–20.1) | 20 |
| Twinwire, WebSocket | 6.9 (5–7.6) | 48.8 (29.8–51.4) | 19.8 (11–24.5) | 69 (68–70) | 20 (20–20.1) | 20 |
| Socket.IO | 7.7 (4.9–9.4) | 50.5 (30.2–62.4) | 25.1 (19–31.5) | 67 (66–67) | 20 (20–20.1) | 20 |
| Colyseus, state sync | 5.5 (4.9–6.3) | 44.7 (38.3–53.5) | 9.4 (4.7–19.6) | 84 (72–89) | 20 | 20 |
| Colyseus, raw messages | 5.2 (3.9–6.7) | 44 (33.3–47.8) | 11.8 (5.5–21.6) | 71 (71–77) | 20 (20–20.1) | 20 |
| geckos.io | 22.3 (16.7–23.4) | 119 (91.9–135) | 96.2 (75.5–104) | 75 (75–76) | 20 (20–20.1) | 20 |

5 repetitions per stack.

## Checks

### Slow link at other rates

3 repetitions per stack at each rate, columns as in 2.

64 kbit/s, during:

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | On screen p50, ms | On screen p99, ms | Down, kB/s |
|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 7.4 (6.9–7.5) | 362 (284–428) | 1074 (985–1094) | 1074 (985–1094) | 474 (409–552) | 1502 (1394–1550) | 8.4 (8.4–8.5) |
| Twinwire, WebSocket | 11.5 (11–11.9) | 274 (182–328) | 784 (402–912) | 817 (410–944) | 327 (232–387) | 813 (475–931) | 8.2 (8.2–8.3) |
| Socket.IO | 10.1 (9.4–10.1) | 2303 (2110–2360) | 4387 (4130–4509) | 4420 (4130–4543) | 2886 (2852–2915) | 6557 (6545–6789) | 8.3 (8.2–8.3) |
| Colyseus, state sync | 7.4 (7.3–7.8) | 2096 (2046–2415) | 4282 (4263–7471) | 4282 (4263–7471) | 3197 (3174–3272) | 7431 (7405–7465) | 8.2 (8.1–8.4) |
| Colyseus, raw messages | 11.5 (10.8–11.8) | 1934 (1906–2057) | 4121 (3912–4260) | 4154 (3945–4294) | 2592 (2585–2607) | 6079 (5985–6303) | 8.3 (8.2–8.3) |
| geckos.io | 11.5 (11.5–11.8) | 2570 (2475–2809) | 4704 (4659–4939) | 4720 (4693–4972) | 2878 (2803–2987) | 4789 (4690–5004) | 8.3 (8.2–8.3) |

After the link is restored:

| Stack | Fresh again after, ms | Age p50, ms | Age p99, ms | Age max, ms | Same player |
|---|---|---|---|---|---|
| Twinwire, WebRTC | 13 (11–22) | 8.8 (8.5–9.7) | 132 (84.9–157) | 386 (265–457) | yes |
| Twinwire, WebSocket | 11 (11–19) | 8.6 (8.6–8.8) | 25.5 (20.2–30.1) | 208 (192–213) | yes |
| Socket.IO | 57 (53–58) | 0.5 (0.5–0.6) | 6506 (6489–6736) | 6640 (6621–6870) | yes |
| Colyseus, state sync | 230 (220–231) | 0.4 | 7412 (0.6–7478) | 7512 (24.2–7544) | yes |
| Colyseus, raw messages | 49 (43–238) | 0.5 (0.3–0.5) | 5920 (0.6–6021) | 6052 (1.6–6155) | yes |
| geckos.io | 47 (44–48) | 0.5 (0.5–0.6) | 4333 (4314–4657) | 4734 (4614–4891) | yes |

128 kbit/s, during:

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | On screen p50, ms | On screen p99, ms | Down, kB/s |
|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 18.9 (18.4–19.8) | 146 (142–156) | 335 (318–385) | 340 (330–399) | 180 (176–191) | 388 (369–446) | 16.3 (16.3–16.4) |
| Twinwire, WebSocket | 24.6 (24.5–24.9) | 102 (96.1–104) | 246 (235–250) | 263 (261–268) | 126 (118–127) | 271 (268–280) | 16.2 (16.1–16.3) |
| Socket.IO | 24.9 (24.7–25.1) | 918 (916–937) | 1716 (1652–1798) | 1744 (1674–1825) | 915 (915–949) | 1726 (1672–1816) | 16.2 (16.2–16.3) |
| Colyseus, state sync | 16.2 (14.8–16.2) | 1056 (955–1060) | 3988 (3973–4030) | 4022 (4006–4064) | 1446 (1445–1451) | 4517 (4515–4970) | 16.2 (16.1–16.3) |
| Colyseus, raw messages | 28 (28–28.1) | 298 (287–298) | 665 (648–666) | 686 (664–687) | 315 (302–316) | 682 (662–683) | 16.1 (16.1–16.2) |
| geckos.io | 25.8 (22.2–25.8) | 633 (629–1158) | 1364 (1360–1914) | 1376 (1371–1917) | 656 (652–1204) | 1383 (1379–1962) | 16.3 |

After the link is restored:

| Stack | Fresh again after, ms | Age p50, ms | Age p99, ms | Age max, ms | Same player |
|---|---|---|---|---|---|
| Twinwire, WebRTC | 12 (10–12) | 8.7 (8.6–8.8) | 27.9 (24.7–30.8) | 96.6 (62.5–114) | yes |
| Twinwire, WebSocket | 13 (12–15) | 8.5 (8.5–9.3) | 20.4 (16.7–31.2) | 113 (101–119) | yes |
| Socket.IO | 24 (20–25) | 0.4 (0.4–0.5) | 1583 (1495–1670) | 1683 (1595–1769) | yes |
| Colyseus, state sync | 39 (35–39) | 0.5 | 4476 (4470–4931) | 4609 (4603–5065) | yes |
| Colyseus, raw messages | 18 (17–18) | 0.4 | 550 (510–566) | 649 (611–666) | yes |
| geckos.io | 22 (17–22) | 0.5 (0.4–0.5) | 1277 (1277–1875) | 1377 (1377–1974) | yes |

These runs were added in review, after the rest, on the same machine: `sudo node run.mjs --only slow --reps 3 --slow 64kbit
--out 64.json`.

### Slow link with BBR instead of cubic

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | On screen p50, ms | On screen p99, ms | Down, kB/s |
|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 12.7 (11.9–13.5) | 209 (200–211) | 603 (540–608) | 627 (559–631) | 273 (247–275) | 763 (710–776) | 12.4 (12.3–12.4) |
| Twinwire, WebSocket | 17.3 (17.3–17.7) | 131 (112–179) | 304 (300–353) | 320 (307–355) | 165 (143–211) | 348 (337–415) | 12.3 (12.2–12.3) |
| Socket.IO | 15.2 (14–16.3) | 1694 (1372–1821) | 3171 (3137–5205) | 3198 (3162–5239) | 1995 (1980–2049) | 4861 (4483–5262) | 12.2 (12.2–12.3) |
| Colyseus, state sync | 13.7 (10.2–15.7) | 1911 (1422–2227) | 5237 (4708–5654) | 5270 (4742–5669) | 2308 (2298–2312) | 5653 (4725–6518) | 12.2 (12.2–12.3) |
| Colyseus, raw messages | 19.7 (19.7–20.1) | 1276 (1220–1279) | 2675 (2624–2718) | 2702 (2650–2751) | 1412 (1388–1438) | 3353 (3208–3361) | 12.2 |
| geckos.io | 18.7 (16.1–19.3) | 1676 (1673–1913) | 2551 (2551–3387) | 2555 (2554–3390) | 1760 (1728–2115) | 2660 (2587–3381) | 12.3 (12.3–12.4) |

3 repetitions per stack. "On screen" is the age of the newest snapshot received so far, sampled every 10 ms: it also counts the gaps between snapshots.

After the link is restored:

| Stack | Fresh again after, ms | Age p50, ms | Age p99, ms | Age max, ms | Same player |
|---|---|---|---|---|---|
| Twinwire, WebRTC | 18 (11–18) | 8.7 (8.6–9.1) | 33.1 (31.5–143) | 256 (146–276) | yes |
| Twinwire, WebSocket | 13 (12–23) | 8.6 (8.5–8.9) | 24 (22–29.3) | 169 (71.5–196) | yes |
| Socket.IO | 677 (616–770) | 0.5 (0.4–0.5) | 5173 (4820–5195) | 5306 (4953–5328) | yes |
| Colyseus, state sync | 290 (226–716) | 0.4 (0.3–0.4) | 4609 (0.5–5298) | 4741 (9.3–5432) | yes |
| Colyseus, raw messages | 534 (448–759) | 0.3 (0.3–0.4) | 3463 (3423–3526) | 3597 (3557–3626) | yes |
| geckos.io | 30 (25–39) | 0.5 (0.4–0.5) | 2598 (2433–3288) | 2697 (2532–3388) | yes |

3 repetitions per stack. "Fresh again" is the first snapshot under 100 ms old with no older one, and no gap of a second, after it.

The picture is the same. Socket.IO and Colyseus take longer to be current again than with cubic, up to 0.8 s.

### Twinwire 3.3.0 from npm

Slow link, during:

| Stack | Snapshots/s | Age p50, ms | Age p99, ms | Age max, ms | On screen p50, ms | On screen p99, ms | Down, kB/s |
|---|---|---|---|---|---|---|---|
| Twinwire, WebRTC | 13.3 (12.9–13.4) | 1574 (1506–1641) | 3500 (3431–3505) | 3533 (3460–3539) | 2140 (2134–2471) | 4580 (4551–4654) | 12.1 (12.1–12.4) |
| Twinwire, WebSocket | 19.5 (19.4–19.8) | 1349 (1338–1356) | 2799 (2751–2800) | 2826 (2776–2826) | 1509 (1495–1512) | 3426 (3333–3438) | 12.3 (12.2–12.3) |

3 repetitions per stack. "On screen" is the age of the newest snapshot received so far, sampled every 10 ms: it also counts the gaps between snapshots.

After the link is restored:

| Stack | Fresh again after, ms | Age p50, ms | Age p99, ms | Age max, ms | Same player |
|---|---|---|---|---|---|
| Twinwire, WebRTC | 36 (35–37) | 11.5 (11.1–11.6) | 3412 (3355–3541) | 3545 (3488–3674) | yes |
| Twinwire, WebSocket | 32 (26–33) | 11.5 (11.5–11.6) | 3387 (3286–3393) | 3521 (3420–3527) | yes |

3 repetitions per stack. "Fresh again" is the first snapshot under 100 ms old with no older one, and no gap of a second, after it.

Freeze:

| Stack | Same player | Fresh again after, ms | Oldest snapshot, ms | Stale snapshots delivered | To client: lost / twice / out of order | To server: lost / twice / out of order |
|---|---|---|---|---|---|---|
| Twinwire, WebRTC | yes | 40 (39–40) | 3606 (3602–3610) | 106 | 0 / 0 / 0 of 278 | 0 / 0 / 0 of 272 |
| Twinwire, WebSocket | yes | 44 (44–46) | 4931 (4912–4933) | 146 | 0 / 0 / 0 of 272 | 0 / 0 / 0 of 271 |

3 repetitions per stack. Events are totals over all repetitions.

## Limitations

- No browsers, phones or mobile networks. Everything ran in Node on one machine.
- No packet loss and no added latency: this kernel has no `netem`. WebRTC's datagrams are meant for lossy links, so what they
  are good for was not tested, for Twinwire or geckos.io. What they cost was (CPU and bytes).
- The cut resets connections cleanly and little is in flight at that moment. A connection that dies silently is a
  different case.
- Every number in the world changes every tick. That is the worst case for Colyseus state sync, which normally sends only
  changes.
- Two Colyseus settings differ from its defaults, in its favour: patches go out with the tick, and it queues 100 offline
  messages instead of 10.
- geckos.io documents browser clients only. Its client, like Twinwire's, ran on a WebRTC polyfill for Node, with other
  timeouts than a browser's. Whether a browser's WebRTC connection survives the same freeze and cut wasn't tested.
- Not tried: Colyseus over uWebSockets.js or WebTransport, Socket.IO over WebTransport or with another parser, Twinwire
  over WebTransport.
- The number of repetitions is small. The cuts of other lengths were extended from one round to three after the first showed
  how much chance was in it. An earlier partial batch (two repetitions of the slow link, freeze and cut) was discarded
  because it didn't record reconnects; repetitions 1 to 3 of the healthy link come from it. Its results were alike, except that Twinwire was back after a cut in 1.4–1.7 s over
  WebRTC and 2.0–2.3 s over WebSocket.
- The scripts were committed after the measurements. What changed in between is only which fields are written to the JSON.
