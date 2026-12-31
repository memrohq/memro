# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Sample only the child coordinator, not the driver or file cache."""
import ctypes as c
import select
import sys

pid = int(sys.argv[1])
lib = c.CDLL("/usr/lib/libproc.dylib")
# Darwin sys/resource.h rusage_info_v2: UUID, then 18 uint64 fields.
info = (c.c_uint64 * 20)()
peak = 0
while lib.proc_pid_rusage(pid, 2, c.byref(info)) == 0:
    peak = max(peak, info[8])
    if select.select([sys.stdin], [], [], 0.005)[0]:
        if not sys.stdin.readline():
            break
        if lib.proc_pid_rusage(pid, 2, c.byref(info)):
            raise RuntimeError("lost coordinator")
        print(max(peak, info[8]), info[18], flush=True)
        peak = info[8]
