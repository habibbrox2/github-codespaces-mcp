import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCreateCodespaceArgs,
  buildForwardArgs,
  buildReadCommand,
  buildRemoteCommandArgs,
  buildStartCommand,
  buildStopCommand,
  parseDeviceLoginOutput,
  validateCodespaceName,
  validateCommand,
  validatePort,
} from "../src/core.js";

test("validates Codespace names and rejects option-like input", () => {
  assert.equal(validateCodespaceName("blue-sky-123"), "blue-sky-123");
  assert.throws(() => validateCodespaceName("--help"));
});

test("validates ports and command bounds", () => {
  assert.equal(validatePort(3000), 3000);
  assert.throws(() => validatePort(0));
  assert.throws(() => validatePort(65_536));
  assert.equal(validateCommand("npm run dev"), "npm run dev");
  assert.throws(() => validateCommand(" "));
  assert.throws(() => validateCommand("echo \0 unsafe"));
});

test("builds safe Codespace create arguments and rejects invalid repositories", () => {
  assert.deepEqual(
    buildCreateCodespaceArgs({
      repository: "habibbrox2/sample",
      branch: "feature/new-ui",
      displayName: "sample-dev",
      machine: "standardLinux32gb",
    }),
    [
      "codespace",
      "create",
      "--repo",
      "habibbrox2/sample",
      "--branch",
      "feature/new-ui",
      "--display-name",
      "sample-dev",
      "--machine",
      "standardLinux32gb",
      "--default-permissions",
    ],
  );
  assert.throws(() => buildCreateCodespaceArgs({ repository: "--help/other" }));
});

test("builds CLI arguments without invoking a local shell", () => {
  assert.deepEqual(buildRemoteCommandArgs("blue-sky-123", "pwd"), [
    "codespace",
    "ssh",
    "--codespace",
    "blue-sky-123",
    "--",
    "pwd",
  ]);
  assert.deepEqual(buildForwardArgs("blue-sky-123", 3000, 4300), [
    "codespace",
    "ports",
    "forward",
    "3000:4300",
    "--codespace",
    "blue-sky-123",
  ]);
});

test("encodes remote background commands and scopes output files to generated session IDs", () => {
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const start = buildStartCommand(sessionId, "echo 'hello'; npm run dev");
  assert.match(start, /base64 -d \| bash/);
  assert.doesNotMatch(start, /echo 'hello'; npm run dev/);
  assert.match(buildReadCommand(sessionId, 1234, 10), /tail -c \+11/);
  assert.match(buildStopCommand(sessionId, 1234), /kill -TERM/);
  assert.throws(() => buildReadCommand("../../tmp/nope", 1234, 0));
});

test("extracts the device code and URL from GitHub CLI login output", () => {
  assert.deepEqual(
    parseDeviceLoginOutput(
      "! First copy your one-time code: ABCD-1234\nOpen this URL: https://github.com/login/device",
    ),
    { code: "ABCD-1234", url: "https://github.com/login/device" },
  );
  assert.equal(parseDeviceLoginOutput("gh auth login failed"), undefined);
});
