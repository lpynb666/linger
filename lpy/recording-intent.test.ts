import assert from "node:assert/strict";
import { test } from "node:test";
import { recognizeReminder } from "./recording-intent.ts";
import { createConfirmedReminder } from "./reminder-scheduler.ts";

test("declining a reminder proposal never calls the scheduler", async () => {
  let schedulerCalls = 0;
  const result = await createConfirmedReminder(
    {
      title: "Meeting",
      localDueAt: "2026-12-22T10:00",
      timeZone: "Asia/Shanghai",
    },
    false,
    async () => {
      schedulerCalls += 1;
      return {
        taskName: "unused",
        nextRunAt: "unused",
        status: "scheduled",
      };
    },
  );
  assert.equal(result, undefined);
  assert.equal(schedulerCalls, 0);
});

test("confirming a reminder returns the scheduler receipt", async () => {
  const expected = {
    taskName: "LPY-Reminder-test",
    nextRunAt: "2026-12-22T10:00:00+08:00",
    status: "scheduled" as const,
  };
  let schedulerCalls = 0;
  const result = await createConfirmedReminder(
    {
      title: "Meeting",
      localDueAt: "2026-12-22T10:00",
      timeZone: "Asia/Shanghai",
    },
    true,
    async () => {
      schedulerCalls += 1;
      return expected;
    },
  );
  assert.deepEqual(result, expected);
  assert.equal(schedulerCalls, 1);
});

test("reminder recognition preserves the extracted hour across a calendar boundary", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      message: {
        content: JSON.stringify({
          intent: "create_reminder",
          title: "Attend the meeting",
          daysAhead: 1,
          date: null,
          hour: 10,
          minute: 0,
        }),
      },
      prompt_eval_count: 123,
      eval_count: 50,
    }),
  );
  const result = await recognizeReminder(
    "Remind me to attend the meeting at 10 tomorrow morning.",
    { localNow: "2026-12-31T23:30", timeZone: "Asia/Shanghai" },
  );
  assert.ok(result.intent === "create_reminder");
  assert.equal(result.localDueAt, "2027-01-01T10:00");
  assert.equal(result.timeZone, "Asia/Shanghai");
  assert.equal(result.inputTokens, 123);
  assert.equal(result.outputTokens, 50);
});
