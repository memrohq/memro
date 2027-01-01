# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import unittest

from check_team import PACKAGE, REQUIRED, check


def event(action, name="", output=""):
    return {"Action": action, "Package": PACKAGE, "Test": name, "Output": output}


def fixture():
    yield event("start")
    for name in sorted(REQUIRED | {"TestTicketsNode", "TestTicketsBlood"}):
        yield event("run", name)
        yield event("pass", name)
    for engine in ("Node", "Blood"):
        for n in (5, 10, 16):
            name = f"TestConcurrentTeams{engine}/{n}-devices"
            yield event("run", name)
            yield event("output", name, f"    concurrency_test.go:122: independent grants={n}/{n}, "
                        f"overlapping grants=1/{n}, blocked={n-1}/{n-1}, stale releases accepted=0/1\n")
            yield event("pass", name)
    yield event("pass")


class TeamEvidence(unittest.TestCase):
    def test_complete(self):
        report = check(fixture())
        self.assertEqual([(row["engine"], row["devices"]) for row in report["waves"]],
                         [(e, n) for e in ("Node", "Blood") for n in (5, 10, 16)])

    def test_missing_tests_and_counts(self):
        for omitted in ("Blood", "before_write", "10-devices", "independent grants=16"):
            with self.subTest(omitted=omitted), self.assertRaisesRegex(ValueError, "missing evidence"):
                check(row for row in fixture() if omitted not in row["Test"] + row["Output"])

    def test_bad_run(self):
        rows = list(fixture())
        for bad in ([], rows[:-1], rows + rows, rows[1:], rows[:2] + rows[1:],
                    [rows[0], event("skip", "TestTicketsBlood"), *rows[1:]],
                    [*rows[:-1], event("fail")], [{**rows[0], "Package": "other"}, *rows[1:]]):
            with self.assertRaises(ValueError):
                check(bad)

    def test_stale_release_or_duplicate_observation(self):
        rows = list(fixture())
        sample = rows[-3]
        for replacement in ([sample, sample], [{**sample, "Output": sample["Output"].replace("0/1", "1/1")}]):
            with self.assertRaisesRegex(ValueError, "inconsistent claim counts"):
                check(rows[:-3] + replacement + rows[-2:])


if __name__ == "__main__":
    unittest.main()
