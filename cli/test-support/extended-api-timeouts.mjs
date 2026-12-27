// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Installed-hook conformance uses a local fake API while the full test suite
// runs many workers. Keep the hook's local HTTP request from timing out only
// because this test process was descheduled; dedicated budget tests exercise
// the production timeout separately.
const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (milliseconds) => nativeTimeout(Math.max(Number(milliseconds) || 0, 10_000));
