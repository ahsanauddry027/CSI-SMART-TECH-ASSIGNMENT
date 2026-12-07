# Interlock

**Factory Floor Traffic & Bay Interlock System** · CSI Smart Tech intern technical assessment (Industrial IoT, V3)

A northbound truck has green. An emergency vehicle arrives from the east. Interlock requests yellow immediately, then waits for the controller to confirm each clearance phase before it gives the emergency vehicle green.

[Quick start](#quick-start) · [Try the emergency scenario](#try-the-emergency-scenario) · [Run the tests](#verification) · [API reference](docs/API.md)

![Junction A in emergency mode. North–south still shows confirmed green while the requested yellow awaits acknowledgment. One vehicle is queued on each of the north and east approaches.](docs/images/operator-console.png)

*Read the lamps in pairs. The solid dot is the last controller report. The ring is the requested signal. In this frame, the five-second yellow timer has yet to start.*

## Quick start

Use **Node.js 24.x** and npm. Run these commands from the repository root.

```sh
npm ci
npm start
```

Open the [local operator console](http://127.0.0.1:3000). The first launch creates **Junction A** and requests all-red. On later launches, each junction reconciles with its controller by itself and releases traffic once the controller confirms a full clearance.

SQLite stores its data in `data/interlock.sqlite`. Use `HOST`, `PORT`, or `DB_PATH` to override the defaults. To serve an existing build, run `node server/main.js`. To rebuild the console separately, run `npm run build`.

The same process starts an MQTT broker on `127.0.0.1:1883`. Set `MQTT_PORT` or `MQTT_HOST` to move it, `MQTT_URL` to use an existing broker instead, or `MQTT=off` to disable it. If the port is taken, the service logs a warning and REST keeps working.

## Try the emergency scenario

1. In **Traffic**, choose **North** and **Truck**, then **Add vehicle**. Wait for **Last confirmed** to show **NS green**.
2. Add an **Emergency** on the **East** approach. Watch **Desired phase** and **Last confirmed** as the controller applies yellow, all-red, and finally EW green.
3. In **Event history**, expand the signal records. Each expanded record shows `at`, its server time in Unix milliseconds. Subtract the `at` of **SIGNAL_CONFIRMED** for yellow from the `at` of **SIGNAL_REQUESTED** for all-red. Repeat from confirmed all-red to the next green request.

| Try another case | What to look for |
|---|---|
| Choose **+ New junction**, then **Run test** on the empty junction | Five concurrent requests produce three queued vehicles. The truck retry is a duplicate. The audit shows whether the manual request was rejected or accepted and then preempted. |
| Select **Controller → Go offline** during a phase change | The mode changes to **Degraded**. The last reported signal stays visible. **Recover controller** starts reconciliation. |
| Disable automatic acknowledgments before requesting a change | Send an ACK, NACK, or delayed ACK by hand. A response arriving at or after the four-second deadline is stale. |
| Stop the service during a phase change, then start it again | The junction shows **Degraded** with *Recovery in progress*. Once the controller confirms yellow and all-red again, traffic resumes without operator action. |

### Try it over MQTT

With the service running, watch one junction in a second terminal, then publish the example arrival from the repository root:

```sh
npx mqtt sub -t 'interlock/junctions/A/#' -v
npx mqtt pub -t interlock/junctions/A/telemetry -s < docs/examples/mqtt-arrival.json
```

In PowerShell, publish with `Get-Content docs/examples/mqtt-arrival.json -Raw | npx mqtt pub -t interlock/junctions/A/telemetry -s`. The subscriber shows the outcome on `results`, then the new `state`, the audit entries and the green command on `controller/command`. Publishing the same file again returns `duplicate`. [MQTT topics](docs/API.md#mqtt)

## Architecture and concurrency strategy

| Layer | Responsibility |
|---|---|
| Operator console | React components poll live snapshots, submit intents and show each junction’s audit history. [App](client/App.jsx) · [Components](client/components/) |
| Transports | REST routes and MQTT topics validate input with the same functions and call the same service. [REST](server/transport/http.js) · [MQTT](server/transport/mqtt.js) · [Validation](server/transport/validation.js) |
| Application service | One method per use case. Each runs as one SQLite transaction, then announces the committed change. [Service](server/application/interlock-service.js) |
| Domain engine | Framework-agnostic state machine, scheduler and safety rules. It has no I/O and receives the time from its caller. [Engine](server/domain/engine.js) · [Scheduler](server/domain/scheduler.js) · [Signals](server/domain/signals.js) |
| Persistence | Schema and repository for junction state, telemetry receipts, the append-only audit log and scheduled controller replies. [Repository](server/persistence/junction-repository.js) |
| Controller adapter | A simulated programmable logic controller (PLC) that acknowledges a specific command ID. Over MQTT, every command is also published for an external controller. [Adapter](server/controller/simulated-plc.js) |

Dependencies point inward: transports call the service, the service calls the domain and the repository, and the domain imports nothing outside itself.

Each input acquires a SQLite write lock with `BEGIN IMMEDIATE` **before reading the junction**. Reading, deciding and writing then run synchronously with no `await` in between. If two arrivals race, the second transaction sees the first commit. If the audit write fails, SQLite rolls back the state change and event receipt together. The service announces a change, for example to MQTT subscribers, only after `COMMIT`, so nobody observes a decision that was rolled back. Database triggers protect audit rows from updates and deletes.

One worker checks deadlines and pending replies about every 100 ms. HTTP and MQTT handlers submit work without sleeping. The simulator normally acknowledges a command after 800 ms. Every command has an increasing ID scoped to its junction, so a delayed reply to a superseded command cannot advance the lights.

## Scheduling and state machine

North and south share a phase. East and west share the opposing phase. Only one axis can show green.

```mermaid
flowchart LR
    A["NS green"] -->|"East emergency arrives"| B["NS yellow"]
    B -->|"Yellow confirmed for 5 s"| C["All red"]
    C -->|"All-red confirmed for 2 s"| D["EW green"]
    classDef green fill:#d4efdf,stroke:#286346,color:#133726
    classDef yellow fill:#fff0bd,stroke:#8b6812,color:#493500
    classDef red fill:#fbe1db,stroke:#a84c40,color:#54251f
    class A,D green
    class B yellow
    class C red
```

**Emergency.** The oldest active emergency takes priority, with vehicle ID breaking equal-time ties. An opposing emergency can supersede an unconfirmed green. The engine requests yellow on the potentially energized axis and completes clearance before selecting the next green.

**Manual.** The first accepted request takes a 30-second lease. Competing manual green requests receive HTTP 409. **Return to automatic** releases the lease early. An emergency cancels it. A fault suspends its effect while its expiry clock continues.

**Automatic.** The scheduler scores each nonempty axis using queue length, vehicle class, and wait time.

```text
score = 2 × queue length + 3 × highest vehicle weight + whole seconds waiting
```

Weights are employee vehicle **1**, forklift **2**, truck **3**, and emergency **4**. Waiting starts at the later of the oldest active arrival and the axis’s last service. The green axis accrues zero wait. At **30 seconds**, a starved axis outranks an unstarved one. Among starved axes, longest wait wins, followed by score. Remaining ties go to north–south. Automatic switching gives the current axis at least **8 seconds** of confirmed green. An empty intersection holds its current safe phase.

## Crash recovery protocol

A NACK, offline report, mismatched signal, or command timeout latches **Degraded** mode and blocks new greens. If an axis might be energized, the engine requests yellow on that axis and observes its clearance interval before all-red. A second failed protective command suspends retries until the operator requests recovery.

The service reconciles each saved junction on restart. Nothing was watching the lamps while it was down, so it trusts no earlier timer.

1. It reads the saved queue, vehicle sequence numbers, lease, controller state, and pending command. It records the interrupted command and previous mode in the audit log.
2. It issues a protective command with a higher ID: yellow on any axis that may be lit, otherwise all-red. Any acknowledgment for the old ID, including a delayed one scheduled before the crash, is recorded as stale.
3. After fresh confirmation, it runs a full five-second yellow and two seconds of confirmed all-red. It then releases traffic **without operator action**, so a waiting emergency vehicle is not held for a person. A still-valid manual lease resumes.
4. If the controller does not confirm within four seconds, reconciliation fails like any timeout and an operator must request recovery. A controller fault that was still awaiting an operator before the crash also still needs one; a restart never clears a fault.

## Verification

```sh
npm test
npm run test:browser
```

The first command runs **21 automated tests**. The second builds the UI and exercises the console in Chrome, including mobile layout and reconnection. Both suites use isolated databases. The browser suite uses installed Google Chrome or a Chromium executable specified by `CHROME_PATH`.

| Test | Evidence |
|---|---|
| Signal timing and arbitration | A seeded random sequence of 6,000 inputs exercises clearance, emergencies, manual requests, and faults. [Domain tests](tests/domain.test.js) |
| Concurrent ingestion and rollback | 32 concurrent copies of one event produce one vehicle. A forced audit failure rolls back both state and receipt, and no change notification is sent for it. [API tests](tests/api.test.js) |
| Restart mid-transition | A hard process kill leaves a yellow command outstanding. The reopened service preserves the queue, rejects the old acknowledgment and starts reconciliation. Domain tests cover release after confirmed clearance, fallback to an operator when the controller is silent, and a pre-crash fault that survives the restart. [Restart test](tests/restart.test.js) |
| MQTT transport | Telemetry, operator commands and controller replies over MQTT get the same validation, idempotency and conflict policy as REST. A full confirmation cycle runs through the controller command topic. [MQTT test](tests/mqtt.test.js) |
| Operator workflow | Browser checks drive manual feedback, fault recovery, stress testing, audit filtering, and junction switching. [Browser checks](tests/browser.mjs) |

In real-clock runs of this build, **5,015–5,104 ms** elapsed from confirmed yellow to the all-red request, then **2,050–2,085 ms** from confirmed all-red to the green request.

## Assumptions, questions, and requirement issues

- **Vehicle identity.** A vehicle has an increasing sequence number per junction. Clearance retains the latest sequence number even when the vehicle is absent. A late arrival therefore cannot put a cleared vehicle back in the queue. Only a clearance event removes a vehicle.
- **Retries and time.** Event IDs are globally unique. Replaying an identical normalized payload returns `duplicate`. Reusing its ID with different data returns HTTP 409. Source timestamps are retained for audit. Safety timers use a server clock that is monotonic within a process run. After a restart, the pending command is replaced and its clearance timer starts again from fresh confirmation.
- **Traffic classes.** The plant description mentions AGVs. The telemetry contract defines the four vehicle classes used above. Sustained emergency demand can defer ordinary traffic.
- **Hardware boundary.** The simulator applies a complete phase and accepts the latest command ID. A physical PLC would need device-side interlocks, verified lamp feedback, and defined behavior on link loss.
- **Restart versus fault.** A service restart is not evidence of a controller fault, so recovery after a restart completes once the controller confirms a fresh clearance. A NACK, mismatch, timeout or offline report is evidence of one, so those still need an operator. This trades a little caution for not holding emergency vehicles after a routine restart.
- **MQTT delivery.** Inbound messages use QoS 1, so a broker may deliver one twice. Telemetry is idempotent by event ID and controller replies are fenced by command ID. A repeated manual green request is rejected as a conflicting lease, and the other commands are safe to repeat.

## Implementation status and next steps

**Completed.** The required REST endpoints, scheduler, emergency and manual arbitration, controller fault handling, crash recovery with automatic reconciliation, persistent audit history, and multi-junction console are implemented. The optional MQTT transport is implemented with an embedded broker or an external one. The service runs as a single process with SQLite. [API and MQTT reference](docs/API.md)

**Partial or not implemented.**

- The console refreshes by polling. MQTT subscribers receive changes as they happen, but the browser does not use them.
- `POST /api/junctions` creates a junction from an ID and a name. Signal timings are fixed in the engine. The only per-junction setting is the simulator's automatic acknowledgment.
- Operators are not authenticated, and neither are MQTT clients. The console has no role separation.

**Next steps.** For a plant deployment: PLC hardware testing, authenticated operators and MQTT clients with TLS, per-junction timing configuration, push updates to the console, and retention policies for telemetry receipts.

## AI and tool usage

OpenAI Codex assisted with interpreting the brief, designing and implementing the system, writing the documentation, and running verification. Claude Code (Anthropic) then reviewed the project against the brief, reran both test suites, and exercised the timing, controller-fault, restart and console scenarios independently. It also made small documentation and console fixes and published the repository. Later, Claude Code restructured the code into domain, application, persistence, controller and transport layers, added the MQTT transport, and made restart recovery reconcile automatically, with tests for each change. The project uses React and Vite for the console, Node.js and SQLite for the service, Aedes and MQTT.js for MQTT, and Node’s test runner and Playwright with Chrome for verification.
