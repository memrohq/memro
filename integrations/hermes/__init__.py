# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Memro for Hermes Agent. The code is in the `memro` package on PyPI
(memro.integrations.hermes); this folder is what `hermes plugins install` reads."""


def register(ctx):
    from memro.integrations.hermes import register as register_memro

    register_memro(ctx)  # calls ctx.register_memory_provider(...)
