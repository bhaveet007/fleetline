# Fleetline

**[Open the live demo](https://bhaveet007.github.io/fleetline/)**. It runs in your browser, with sample data and no sign-up.

Live dispatch and tracking for a delivery fleet. A dispatcher watches 220 riders on a city map, drops orders, closes roads, starts rain or cuts the phone signal in a district, and sees the plan change with a written reason for every assignment. An ops lead watches and breaks the platform underneath. A customer orders something and follows it to the door.

The city (Calder Quay), its riders, stores and orders are fictional sample data. The map is drawn from a generated road network; there are no map tiles and no requests to other sites.

## Two ways to run it

| | Hosted demo | Server version |
|---|---|---|
| Backend | TypeScript core in a Web Worker | Go, standard library only |
| Transport | messages with the same API contract | HTTP and server-sent events |
| Saved in | IndexedDB in the visitor's browser | snapshot file and command journal |

Both implement the same rules. `shared/vectors.json` holds a recorded 20-minute scenario (closures, rain, signal loss, a worker crash, a traffic burst, refused commands). The TypeScript and Go tests must each reproduce it: the same state digest every 50 seconds of city time, the same command results and the same final counters.

```
npm install
npm run dev            # demo, backend in the browser
npm test               # TypeScript core
npm run test:server    # Go engine and HTTP layer (Go 1.27)
npm run build          # writes web/dist
npm run server         # Go server on http://127.0.0.1:8087, serving web/dist
npm run preview        # serves web/dist with the headers in firebase.json
npm run bench          # the numbers below
npm run vectors        # regenerate the shared scenario after changing a rule
```

## How it fits together

```
 simulated riders and shoppers            dispatcher, ops lead, customer
        | pings, pickups, orders                  ^ snapshot, then deltas
        v                                         |
  unreliable network                         Feed: key frames, delta history
  (repeats, delays, silence)                      ^   (reconnect and replay)
        v                                         |
     gateway --- too far behind? ---> hold newest position per rider
        v                                         |
  event log, 12 partitions                        |
        |                                         |
        +--> group "dispatch" (4 workers) --> state --> batch matching
        |                                      ^            |
        |                                      +- decisions-+--> back to riders
        +--> group "timeline" (order history)
```

- `core/`: the engine, with no browser or Node imports. `server/fleet/`: the same engine in Go. `server/`: HTTP, sessions, storage. `web/`: React for the panels, two canvases for the map.
- **One deterministic step.** All rules use integer arithmetic and seeded random streams, so the same seed and commands always give the same city. That is what makes cross-language checks, crash recovery by replay and fair comparisons possible. Wall-clock time is used only for measurements.
- **Routing.** A* with landmark lower bounds. Rain and closures only make roads slower, so the bounds stay valid and nothing is rebuilt when a road closes. A contraction hierarchy would be faster per query but would need repair after each closure. Store-to-everywhere travel times are kept in tables; a change refreshes only the tables it can affect.
- **Assignment.** Every 4 seconds, waiting orders are matched to riders at the lowest total cost (Hungarian method). Every 30 seconds, and after any disruption, orders not yet collected are reconsidered too. Cost is riding time, plus time the packed order waits, plus four times any lateness; moving an order must save at least 45 seconds. A grid index picks the 16 nearest candidate riders per order.
- **Events.** At-least-once delivery. A new owner starts at the last commit, so some events are read twice. A 32-event window per rider drops repeats and stops late positions moving a rider backwards.
- **Conflicts.** A rider out of contact may collect an order that has since been given to someone else. The pickup is a physical fact, so it wins, and the second rider is released.
- **Silence is judged per partition.** A rider is "out of contact" when others in the same partition have been heard from since. Comparing with the clock would mark most of the fleet as lost whenever consumers fall behind.
- **Overload.** Above 1,800 waiting events the gateway keeps only the newest position per rider and lets a few through at a time. Order events are never held or dropped.
- **Streams.** A client gets a snapshot, then deltas. After a drop it sends the last version it holds and gets only what it missed (up to 400 steps), otherwise a new snapshot. A digest of the whole state is compared every 8 steps. The Go server drops a client that can't keep up; it reconnects and resumes.
- **Permissions** are checked in the core, not only in the interface. Customers see their own order, and their rider only while the rider is working on it. Tracking links are signed.
- **Durability (Go).** Commands are written and synced to a journal before they run, with a full snapshot every 30 seconds. After a crash the snapshot is loaded and the journal replayed.

## Measured

On a Windows 11 laptop with 12 logical processors, Node 26 and Go 1.27, using `npm run bench` and `go test -bench Step ./fleet`. Other programs were running, so treat timings as rough.

**Is matching worth it?** One hour of city time, 220 riders, average of five seeds. Both rules get the same orders, weather, candidates, costs and schedule; only the choice differs.

| Conditions | On time: best free rider, one order at a time | On time: matching | Mean door to door | Left waiting at the end |
|---|---|---|---|---|
| Normal evening | 99.8% | 99.9% | 6.5 / 6.5 min | 2 / 2 |
| Rain over two central zones | 77.0% (66 to 97) | 93.6% (90 to 97) | 8.2 / 7.4 min | 6 / 3 |
| Busier evening and rain | 50.4% (47 to 55) | 78.3% (76 to 81) | 10.1 / 8.5 min | 225 / 13 |

Ranges are the lowest and highest seed. In one of the five rain runs the simple rule was slightly ahead (96.6% against 96.2%).

On a normal evening there are enough free riders that the simple rule is just as good. Matching pays off when riders are scarce. The Compare tab runs the same experiment live.

**Routing**, 2,000 random trips on 3,478 junctions: A* with landmarks settled 151 junctions per query on average, plain Dijkstra 1,738; about 31 and 171 microseconds.

**Engine step with its delta in Go**, one second of city time: about 0.08 ms.

The Platform tab shows event latency, lag, error rate and frame times as measured in the running session.

## Limits

- The log is an in-process implementation of partitions, offsets and consumer groups. It is not Kafka, and there is no Kafka, Redis or PostgreSQL adapter. A single Go process owns the city; it does not run as a cluster.
- Consumer workers are scheduled in turn inside the step rather than on separate machines, and each is capped at 60 events per step on purpose so that overload can be seen.
- The journal is synced before a command runs, so a very slow disk delays the whole step.
- Riders, shoppers and the phone network are simulated. Road speeds are fixed per road type; there is no traffic model. All roads are two-way.
- When closures leave no way to a customer, the rider keeps the order and waits for a road to open; the engine does not return it to the store.
- A rider carries one order and has at most one more queued.
- The hosted demo runs in one tab at a time, because one city has one owner. Replay covers the last 30 minutes of city time since the page or server started.
- Session tokens identify a chosen role; there are no accounts. Put real authentication and TLS in front before any real use.
- Built and tested on Windows with Chrome. Other browsers and systems have not been checked.

Built by [Bhaveet Kumar](https://bhaveet007.github.io).
