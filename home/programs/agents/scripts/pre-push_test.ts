import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { pushedToMain } from "./pre-push.ts";

const NONE = "0".repeat(40);
const SHA = "a".repeat(40);

test("pushedToMain: the commit sent to main, whatever the local branch is called", () => {
  assertEquals(
    pushedToMain(
      `refs/heads/x ${NONE.replace("0", "b")} refs/heads/x ${NONE}\n` +
        `refs/heads/topic ${SHA} refs/heads/main ${NONE}\n`,
    ),
    SHA,
  );
});

test("pushedToMain: nothing for another branch, a deletion, or an empty push", () => {
  assertEquals(
    pushedToMain(`refs/heads/x ${SHA} refs/heads/x ${NONE}\n`),
    undefined,
  );
  assertEquals(
    pushedToMain(`(delete) ${NONE} refs/heads/main ${SHA}\n`),
    undefined,
  );
  assertEquals(pushedToMain(""), undefined);
});
