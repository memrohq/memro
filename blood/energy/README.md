# Laptop energy comparison

## Single-engine measurements

For Node alone, use the updated #720 runner with `LOAD_ENGINE=node` and both binary variables unset. Both measurement commands will run two Node blocks with the inline driver. Use `LOAD_ENGINE=blood` to select only the fast coordinator with the same Node measurement harness and a specified binary. Without a filter the commands keep the four-block comparison. Compare measurements only with the same driver. The historical results used `blood-process`.

## Unplugged protocol

The original comparison requires the item 25 runner (#720), its two compiled test binaries and an unplugged Mac with at least 20% charge. Set the same absolute binary paths as in blood/load. Run `node blood/energy/measure.mjs --measure blood/load/run.mjs 100`. Keep brightness and power mode fixed, close other apps and avoid sleep. Stop if the machine is needed for other work.

Each block runs 100 fresh groups of 30 scripted agents. The order is Node, Blood, Blood, Node. Every group must pass its persistence and receipt audit. Sample battery current and voltage before and after each group, integrate discharge power over monotonic elapsed time with the trapezoid rule, and record start and end battery percentages. Compare watt-hours per equal amount of work. The reading covers the whole laptop, including clients, coordinator startup, background apps and sampling overhead. Sensor updates can lag, so keep all four blocks and repeat on another charge.

The development laptop was charging during the experiment below. Battery drain and unplugged runtime remain unmeasured.

## Plugged-in run on 2026-12-31

On a Mac14,2 running on AC, run `node blood/energy/ac.mjs --measure-ac blood/load/run.mjs` with the binaries and runner from #720. The measurement used the local release build described there. All requests use loopback. No AI tokens are needed. Each fresh group of 30 agents performs 180 loopback requests. After each group, the runner audits the store. A failed group aborts the experiment.

The four blocks repeat complete groups until at least 110 seconds of AppleSmartBattery telemetry have elapsed. Align the start with a sensor update. In each block divide the change in AccumulatedSystemLoad by the change in SystemLoadAccumulatorCount to get mean load in mW. Multiply watts by the telemetry interval in hours for Wh. This uses the same [SystemLoad units as Fleet's macOS energy query](https://github.com/fleetdm/fleet/blob/main/docs/solutions/dex-dashboards/dex-reports.yml). These fields are platform-specific. The script checks for counter resets and sampling gaps. See mac-arm64-ac.jsonl for the raw differences and elapsed times.

| Engine | Agents | Sensor seconds | Average W | Wh | Charge |
|---|---:|---:|---:|---:|---:|
| Node | 3690 | 129 | 10.32 | 0.370 | 16% to 18% |
| Blood | 3180 | 160 | 10.35 | 0.460 | 18% to 19% |
| Blood | 2310 | 129 | 9.78 | 0.351 | 19% to 21% |
| Node | 4410 | 165 | 10.54 | 0.483 | 21% to 22% |

Node completed 8,100 agents at 0.105 Wh per 1,000 agents. Blood completed 5,490 agents at 0.148 Wh per 1,000 agents. These are whole-laptop estimates under continuous load. Each block includes process startup, clients, auditing, unrelated background activity and other power draw. There is up to one group of timing uncertainty at each sensor boundary. Only two blocks per engine were measured. These observations cannot isolate coordinator power or predict battery life.
