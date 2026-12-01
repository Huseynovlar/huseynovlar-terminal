import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeDiagnosticText } from "../lib/error-logger.ts";
import { parseTerminalCommand } from "../services/commandParser.ts";

test("sanitizeDiagnosticText redacts tokens, Bearer headers, api_key, and password", () => {
  const raw =
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def api_key=secret123 password=hunter2 token=htk_live_987654321 htd_drop_111 htro_readonly_222";
  const cleaned = sanitizeDiagnosticText(raw);

  assert.equal(cleaned.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(cleaned.includes("secret123"), false);
  assert.equal(cleaned.includes("hunter2"), false);
  assert.equal(cleaned.includes("htk_live_987654321"), false);
  assert.equal(cleaned.includes("htd_drop_111"), false);
  assert.equal(cleaned.includes("htro_readonly_222"), false);
  assert.ok(cleaned.includes("[REDACTED"));
});

test("commandParser supports ERRORS, LOGS, and DOWNLOAD commands", () => {
  const errCmd = parseTerminalCommand("ERRORS");
  assert.equal(errCmd.kind, "route");
  if (errCmd.kind === "route") {
    assert.equal(errCmd.path, "/settings/errors");
  }

  const logsCmd = parseTerminalCommand("LOGS");
  assert.equal(logsCmd.kind, "route");
  if (logsCmd.kind === "route") {
    assert.equal(logsCmd.path, "/settings/errors");
  }

  const dlCmd = parseTerminalCommand("DOWNLOAD");
  assert.equal(dlCmd.kind, "route");
  if (dlCmd.kind === "route") {
    assert.equal(dlCmd.path, "/download");
  }
});
