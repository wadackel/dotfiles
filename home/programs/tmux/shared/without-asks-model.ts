// Imported by the tests that end a turn: they must not depend on whether the
// machine has the model that asks-user.ts runs, so all of them do without it.
process.env.AGENTOWER_ASKS_DIR = "/nonexistent";
