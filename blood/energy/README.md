# Laptop energy comparison

Requires the item 25 runner (#720), its two compiled test binaries and an unplugged Mac with at least 20% charge. Set the same absolute binary paths as in blood/load. Run `node blood/energy/measure.mjs --measure blood/load/run.mjs 100`. Keep brightness and power mode fixed, close other apps and avoid sleep. Stop if the machine is needed for other work.

Each block runs 100 fresh groups of 30 scripted agents. The order is Node, Blood, Blood, Node. Every group must pass its persistence and receipt audit. Sample battery current and voltage before and after each group, integrate discharge power over monotonic elapsed time with the trapezoid rule, and record start and end battery percentages. Compare watt-hours per equal amount of work. The reading covers the whole laptop, including clients, coordinator startup, background apps and sampling overhead. Sensor updates can lag, so keep all four blocks and repeat on another charge.

No comparison recorded yet. The development laptop reported 6% charge, below the test cutoff.
