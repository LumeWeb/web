/** A refused command keeps the provider's words on its own result, never in the snapshot. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessFailure, AccessIntent, AccessOutcome } from "@/index";
import type { PhraseValidation } from "@/index";
import { credentialStore, fixture } from "./helpers/core-fixture.ts";

void test("a refused registration returns the provider message on the command result", async () => {
  const f = fixture(credentialStore({}));
  await f.access.authorize(AccessIntent.Create);
  f.connection.register = async () => {
    throw Error("this key is not allowed here");
  };
  const result = await f.access.submitRecoveryPhrase("phrase");
  assert.equal(result.kind, AccessOutcome.Failed);
  if (result.kind !== AccessOutcome.Failed) return;
  assert.equal(result.failure, AccessFailure.Registration);
  assert.equal(result.refusal?.message, "this key is not allowed here");
  assert.equal("refusal" in f.access.getSnapshot().state, false);
});

void test("a refused approval returns the provider message on the command result", async () => {
  const f = fixture(credentialStore({}));
  f.connection.waitForApproval = async () => {
    throw Error("approval link expired");
  };
  const result = await f.access.authorize(AccessIntent.Create);
  assert.equal(result.kind, AccessOutcome.Failed);
  if (result.kind !== AccessOutcome.Failed) return;
  assert.equal(result.failure, AccessFailure.Approval);
  assert.equal(result.refusal?.message, "approval link expired");
  assert.equal("refusal" in f.access.getSnapshot().state, false);
});

void test("a refused phrase check returns the provider message on the command result", async () => {
  const f = fixture(credentialStore({}));
  await f.access.authorize(AccessIntent.Create);
  f.adapter.validateRecoveryPhrase = async () => {
    throw Error("phrase service unavailable");
  };
  const result = await f.access.submitRecoveryPhrase("phrase");
  assert.equal(result.kind, AccessOutcome.Failed);
  if (result.kind !== AccessOutcome.Failed) return;
  assert.equal(result.failure, AccessFailure.PhraseCheck);
  assert.equal(result.refusal?.message, "phrase service unavailable");
});

void test("a refusal drops the signed values an approval link carries", async () => {
  const cases = [
    {
      expected: "declined at https://sia.example/approve by owner",
      message:
        "declined at https://sia.example/approve?sv=1&sc=abc%3D&ss=def%3D%3D by owner",
    },
    {
      // Another parameter follows the signature, so its separator has to survive.
      expected: "moved to https://sia.example/approve?page=2",
      message: "moved to https://sia.example/approve?sc=abc%3D&page=2",
    },
    {
      // A provider that answers in HTML spells its separators as entities.
      expected: "denied at https://sia.example/approve",
      message:
        "denied at https://sia.example/approve?sv=1&amp;sc=abc%3D&amp;ss=def%3D",
    },
    {
      expected: "denied at https://sia.example/approve",
      message: "denied at https://sia.example/approve%3Fsv=1%26sc=abc%3D",
    },
    {
      expected: '{"error":"denied"}',
      message: '{"error":"denied","sv":"1","sc":"abc%3D","ss":"def%3D"}',
    },
  ];
  for (const { expected, message } of cases) {
    const f = fixture(credentialStore({}));
    await f.access.authorize(AccessIntent.Create);
    f.connection.register = async () => {
      throw Error(message);
    };
    const result = await f.access.submitRecoveryPhrase("phrase");
    assert.equal(result.kind, AccessOutcome.Failed);
    if (result.kind !== AccessOutcome.Failed) return;
    assert.equal(result.refusal?.message, expected);
  }
});

void test("only a provider's answer becomes a refusal", async () => {
  const refused = fixture(credentialStore({}));
  await refused.access.authorize(AccessIntent.Create);
  refused.connection.register = async () => {
    throw Error("key refused");
  };
  const registered = await refused.access.submitRecoveryPhrase("phrase");
  assert.equal(registered.kind, AccessOutcome.Failed);
  if (registered.kind !== AccessOutcome.Failed) return;
  assert.equal(registered.refusal?.message, "key refused");

  const badUrl = fixture(credentialStore({}));
  Object.defineProperty(badUrl.connection, "approvalUrl", {
    value: "javascript:alert(1)",
  });
  const approved = await badUrl.access.authorize(AccessIntent.Create);
  assert.equal(approved.kind, AccessOutcome.Failed);
  if (approved.kind !== AccessOutcome.Failed) return;
  assert.equal(approved.failure, AccessFailure.Approval);
  assert.equal("refusal" in approved, false);

  const badAnswer = fixture(credentialStore({}));
  await badAnswer.access.authorize(AccessIntent.Create);
  badAnswer.adapter.validateRecoveryPhrase = async () =>
    "unknown" as PhraseValidation;
  const checked = await badAnswer.access.submitRecoveryPhrase("phrase");
  assert.equal(checked.kind, AccessOutcome.Failed);
  if (checked.kind !== AccessOutcome.Failed) return;
  assert.equal(checked.failure, AccessFailure.PhraseCheck);
  assert.equal("refusal" in checked, false);
});
