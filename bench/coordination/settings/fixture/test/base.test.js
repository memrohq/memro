import { test } from "node:test";
import assert from "node:assert/strict";
import { readTheme, setTheme, load, save } from "../src/index.js";

test("base behaviour", () => {
  assert.equal(readTheme({}), "system");
  assert.equal(readTheme(load(save(setTheme({}, "dark")))), "dark");
});
