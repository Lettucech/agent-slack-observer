import assert from "node:assert/strict";
import test from "node:test";
import { backfillWindow, Database, detectedRecoveryWindow, historyCheckpointStatement, textForSlackMessageEvent, toConsumerProgress } from "../src/db.js";

test("finishes the last history page without binding an untyped null cursor", () => {
  const statement = historyCheckpointStatement(42, null);
  assert.match(statement.text, /cursor = NULL/);
  assert.match(statement.text, /state = 'completed'/);
  assert.deepEqual(statement.values, [42]);
});

test("keeps a typed cursor bind only when a next history page exists", () => {
  const statement = historyCheckpointStatement(42, "next-page");
  assert.match(statement.text, /cursor = \$2/);
  assert.match(statement.text, /state = 'queued'/);
  assert.deepEqual(statement.values, [42, "next-page"]);
});

test("reports acknowledgement and agent-reported usage for a consumer", () => {
  assert.deepEqual(toConsumerProgress({ consumer_id: "hermes-vault-digest", total_messages: "121", acknowledged_messages: "120", pending_messages: "1", last_acknowledged_at: "2026-08-19 01:00:00+00", reported_runs: "4", input_tokens: "500", output_tokens: "125", total_duration_ms: "8000", last_consumed_at: "2026-08-19 01:02:00+00" }), {
    consumerId: "hermes-vault-digest", totalMessages: 121, acknowledgedMessages: 120, pendingMessages: 1, lastAcknowledgedAt: "2026-08-19 01:00:00+00", reportedRuns: 4, inputTokens: 500, outputTokens: 125, totalTokens: 625, totalDurationMs: 8000, lastConsumedAt: "2026-08-19 01:02:00+00",
  });
});

test("uses the requested backfill start without reading beyond retention", () => {
  const end = new Date("2026-08-31T12:00:00.000Z");
  assert.deepEqual(backfillWindow(new Date("2026-08-31T11:00:00.000Z"), end, 30), {
    startAt: new Date("2026-08-31T11:00:00.000Z"), endAt: end,
  });
  assert.deepEqual(backfillWindow(new Date("2026-07-01T00:00:00.000Z"), end, 30), {
    startAt: new Date("2026-08-01T12:00:00.000Z"), endAt: end,
  });
});

test("detects only qualifying Socket Mode gaps and bounds recovery to retention", () => {
  const recoveredAt = new Date("2026-08-31T12:00:00.000Z");
  assert.equal(detectedRecoveryWindow(new Date("2026-08-31T11:56:59.000Z"), recoveredAt, 300, 30), undefined);
  assert.deepEqual(detectedRecoveryWindow(new Date("2026-07-01T00:00:00.000Z"), recoveredAt, 300, 30), {
    startAt: new Date("2026-08-01T12:00:00.000Z"), endAt: recoveredAt,
  });
});

test("uses the changed message text from a Slack message_changed event", () => {
  assert.equal(textForSlackMessageEvent({ subtype: "message_changed", text: "", message: { text: "After edit" } }), "After edit");
});

test("uses the previous message text from a Slack message_deleted event", () => {
  assert.equal(textForSlackMessageEvent({ subtype: "message_deleted", text: "", previous_message: { text: "Before deletion" } }), "Before deletion");
});

test("does not create a consumer message for a disabled observation target", async () => {
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const database = Object.create(Database.prototype) as Database;
  (database as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }).pool = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes("INSERT INTO slack_events")) return { rowCount: 1, rows: [{ event_sequence: "1" }] };
      if (text.includes("INSERT INTO observation_targets")) return { rowCount: 1, rows: [{ enabled: false }] };
      throw new Error(`Unexpected query: ${text}`);
    },
  };

  await database.storeEnvelope({ event_id: "Ev-disabled", team_id: "T1", type: "event_callback", event: { type: "message", channel: "C-disabled", ts: "1.0", text: "ignored" } });

  assert.equal(queries.length, 2);
  assert.equal(queries.some((query) => query.text.includes("INSERT INTO messages")), false);
  const upsert = queries.find((query) => query.text.includes("INSERT INTO observation_targets"));
  assert.ok(upsert);
  assert.equal(upsert.text.includes("false"), false, "the upsert must rely on the enabled column default, never pin false");
});

test("stores normalized changed text for an enabled observation target", async () => {
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const database = Object.create(Database.prototype) as Database;
  (database as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }).pool = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes("INSERT INTO slack_events")) return { rowCount: 1, rows: [{ event_sequence: "1" }] };
      if (text.includes("INSERT INTO observation_targets")) return { rowCount: 1, rows: [{ enabled: true }] };
      if (text.includes("INSERT INTO channel_metadata")) return { rowCount: 1, rows: [] };
      if (text.includes("SELECT event_id FROM messages")) return { rowCount: 0, rows: [] };
      if (text.includes("INSERT INTO messages")) return { rowCount: 1, rows: [] };
      throw new Error(`Unexpected query: ${text}`);
    },
  };

  await database.storeEnvelope({ event_id: "Ev-changed", team_id: "T1", type: "event_callback", event: { type: "message", channel: "C-enabled", ts: "1.0", subtype: "message_changed", message: { text: "After edit" } } });

  const insert = queries.find((query) => query.text.includes("INSERT INTO messages"));
  assert.equal(insert?.values?.[8], "After edit");
});

test("registers newly discovered conversations as enabled without flipping existing targets", async () => {
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const client = {
    query: async (text: string, values?: unknown[]) => { queries.push({ text, values }); return { rowCount: 1, rows: [] }; },
    release: () => {},
  };
  const database = Object.create(Database.prototype) as Database;
  (database as unknown as { pool: { connect: () => Promise<typeof client> } }).pool = { connect: async () => client };

  await database.registerUserVisibleConversations("T1", "Workspace", [{ channelId: "C-new", channelName: "new-channel", conversationType: "public_channel" }]);

  const target = queries.find((query) => query.text.includes("INSERT INTO observation_targets"));
  assert.deepEqual(target?.values, ["T1", "C-new"]);
  assert.match(target?.text ?? "", /VALUES \(\$1, \$2, true\)/);
  assert.equal(target?.text.includes("SET enabled"), false, "the conflict path must not touch enabled, so exclusions survive re-discovery");
});

test("excludes and purges a conversation whose display name matches the coverage filter", async () => {
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const client = {
    query: async (text: string, values?: unknown[]) => { queries.push({ text, values }); return { rowCount: 1, rows: [] }; },
    release: () => {},
  };
  const database = Object.create(Database.prototype) as Database;
  (database as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown>; connect: () => Promise<typeof client> } }).pool = {
    query: async (text: string, values?: unknown[]) => { queries.push({ text, values }); return { rowCount: 1, rows: [{ enabled: true }] }; },
    connect: async () => client,
  };

  assert.equal(await database.disableChannelIfNameFiltered("T1", "C-hr", "hr-salary-talk", "hr"), true);
  const disable = queries.find((query) => query.text.includes("UPDATE observation_targets SET enabled"));
  assert.equal(disable?.values?.[2], false);
  assert.equal(queries.some((query) => query.text.includes("DELETE FROM messages")), true, "filter exclusions must purge stored data");

  queries.length = 0;
  assert.equal(await database.disableChannelIfNameFiltered("T1", "C-app", "app-team-discussion", "hr"), false);
  assert.equal(queries.length, 0);
});

test("reports database connectivity and keeps the last connection error visible", async () => {
  const database = Object.create(Database.prototype) as Database;
  let failing = false;
  const incidentInserts: string[] = [];
  (database as unknown as { pool: { query: (text: string) => Promise<unknown> } }).pool = {
    query: async (text: string) => {
      if (text === "SELECT 1") { if (failing) throw new Error("server closed the connection unexpectedly"); return { rows: [] }; }
      if (text.includes("INSERT INTO connection_incidents")) { incidentInserts.push(text); return { rowCount: 1 }; }
      throw new Error(`Unexpected query: ${text}`);
    },
  };

  assert.deepEqual(await database.databaseHealth(), { connected: true, lastError: null });
  failing = true;
  const unhealthy = await database.databaseHealth();
  assert.equal(unhealthy.connected, false);
  assert.equal(unhealthy.lastError?.message, "server closed the connection unexpectedly");
  assert.equal(incidentInserts.length, 1);
});

test("collapses repeated identical incidents inside a one-minute window", async () => {
  const database = Object.create(Database.prototype) as Database;
  let inserts = 0;
  (database as unknown as { pool: { query: (text: string) => Promise<unknown> } }).pool = {
    query: async (text: string) => {
      if (text.includes("INSERT INTO connection_incidents")) { inserts += 1; return { rowCount: 1 }; }
      throw new Error(`Unexpected query: ${text}`);
    },
  };

  await database.recordIncident("postgres-pool", "terminating connection due to administrator command");
  await database.recordIncident("postgres-pool", "terminating connection due to administrator command");
  await database.recordIncident("postgres-pool", "terminating connection due to administrator command");
  await database.recordIncident("process", "Observer process started");
  assert.equal(inserts, 2);
});

test("keeps the process alive when an idle Postgres client fails", async () => {
  const database = new Database("postgres://observer:invalid@127.0.0.1:1/observer");
  assert.doesNotThrow(() => database.pool.emit("error", new Error("terminating connection due to administrator command")));
  const health = await database.databaseHealth();
  assert.equal(health.connected, false);
  assert.ok(health.lastError);
  await database.close();
});
