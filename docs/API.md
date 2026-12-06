# REST API

Use the same origin as the console. The default base URL is `http://127.0.0.1:3000/api`. POST requests take a JSON object and `Content-Type: application/json`. Times in snapshots and audit rows are Unix milliseconds. Event inputs carry an ISO timestamp with a timezone. Identifiers are case-sensitive, start with an ASCII letter or digit and allow letters, digits, period, hyphen and underscore, up to 80 characters. Controller command IDs come from the snapshot.

| Method | Path relative to /api | Success |
|---|---|---|
| GET | `/junctions` | Array of junction IDs and display names |
| POST | `/junctions` | 201 with the initial snapshot |
| GET | `/junctions/{id}` | Current junction snapshot |
| POST | `/telemetry/events` | 200 with an ingestion outcome |
| POST | `/junctions/{id}/commands` | 200 with an accepted command, or 409 with the arbitration reason |
| POST | `/controller/ack` | 200 with the feedback outcome |
| POST | `/junctions/{id}/controller-config` | 200 with the current simulator setting |
| GET | `/junctions/{id}/history` | Newest-first array of matching audit rows |

## Create and read a junction

```http
POST /api/junctions
Content-Type: application/json

{"id":"B","name":"Receiving bay"}
```

The state endpoint returns `id`, `name`, `mode`, queue counts keyed by direction, active `vehicles`, `controller_status`, and `auto_ack`. It includes both `desired_state` and `actual_state` and their four-direction lamp maps. `actual_state` is the last controller report and starts at `UNKNOWN`. `confirmed_at` and `clearance_until` are nullable. `manual` carries the axis and lease expiry. `fault` carries the reason, trip time, recovery request and suspended-retry flag. A pending command has this shape:

```json
{"command_id":"B/1","phase":"ALL_RED","sent_at":1800000000000,"expires_at":1800000004000}
```

## Telemetry

```http
POST /api/telemetry/events
Content-Type: application/json

{"junction_id":"B","event_id":"arrival-17","type":"VEHICLE_ARRIVED","vehicle_id":"truck-17","vehicle_type":"TRUCK","direction":"NORTH","sequence_no":1,"timestamp":"2026-12-07T08:30:00Z"}
```

Use `VEHICLE_ARRIVED` or `VEHICLE_CLEARED`. A clearance for the example uses a fresh event ID, the same junction and vehicle ID, and a higher sequence number. Directions are NORTH, EAST, SOUTH and WEST. Vehicle classes are EMERGENCY, TRUCK, FORKLIFT and EMPLOYEE_VEHICLE. Sequence numbers are nonnegative safe integers.

The `outcome` is `applied`, `duplicate` for an exact normalized replay, or `stale` for an old or equal sequence. An event ID collision with different content returns 409. The junction snapshot exposes the active vehicle IDs and latest sequence numbers.

## Operator commands

Send one of these objects to `POST /api/junctions/{id}/commands`:

```json
{"type":"MANUAL_GREEN_REQUEST","direction":"EAST"}
```
```json
{"type":"RETURN_TO_AUTOMATIC"}
```
```json
{"type":"RECOVER_CONTROLLER"}
```

The success outcome is `accepted`. For a manual command this means the lease was accepted. Read the snapshot to observe when a lamp change is actually confirmed. Manual commands do not take raw signal values.

## Controller simulation

To drive each acknowledgment by hand, send `{"auto_ack":false}` to `POST /api/junctions/{id}/controller-config`. Switch it to `true` to restore simulated feedback. Manual feedback remains available in either setting. Read the latest `pending.command_id` from the state endpoint and use it in place of the example ID.

Each example is a separate request to `POST /api/controller/ack`:

```json
{"junction_id":"B","command_id":"B/1","response":"ACK"}
```
```json
{"junction_id":"B","command_id":"B/1","response":"NACK"}
```
```json
{"junction_id":"B","response":"OFFLINE"}
```
```json
{"junction_id":"B","command_id":"B/1","response":"DELAYED_ACK","delay_ms":1500}
```

ACK and DELAYED_ACK optionally accept `actual_state` to simulate discrepant feedback. Valid feedback phases are ALL_RED, NS_GREEN, NS_YELLOW, EW_GREEN and EW_YELLOW. Omission echoes the command's phase. A delayed ACK accepts 1–60000 ms and suppresses the default ACK for that command. An uncorrelated OFFLINE is a link-level outage. An OFFLINE with a command ID applies only if that command is current.

Feedback outcomes are `applied`, `degraded`, `offline`, `stale`, `scheduled`, and `already_scheduled`. A stale ACK is recorded and has no effect on the signals. Use RECOVER_CONTROLLER after a fault. When automatic acknowledgment is off, continue acknowledging the protective commands manually.

## Audit and errors

Example: `GET /api/junctions/B/history?type=VEHICLE_ARRIVED&direction=NORTH&mode=AUTOMATIC&limit=25`. Every filter is optional. Exact filters combine with AND. Direction filters apply to direction-tagged events such as arrivals and operator requests. Axis-wide signal commands carry their phase in `details`. Modes are AUTOMATIC, MANUAL, EMERGENCY and DEGRADED. Limit defaults to 50, maximum 200. Supply `before=<last id>` for the next page, exclusive of that ID.

```json
[{"id":4,"at":1800000000020,"type":"VEHICLE_ARRIVED","direction":"NORTH","mode":"AUTOMATIC","details":{"event_id":"arrival-17","vehicle_id":"truck-17","vehicle_type":"TRUCK","sequence_no":1,"timestamp":"2026-12-07T08:30:00.000Z"}}]
```

Errors have an `error` string. HTTP 400 covers invalid fields or malformed JSON, 404 an unknown junction or route, 405 unsupported methods on junction resources, 409 duplicate junction IDs, conflicting event IDs or rejected commands, 413 bodies above 16 KiB, and 415 incorrect media types.
