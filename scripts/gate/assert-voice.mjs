// What every refusal has in common (#575). Test helper.
import assert from 'node:assert/strict';
import { NEW_HEAD_STEP } from './guidance.mjs';

const BARE_COMMAND = /(?<!exec -- )\bgh (?:pr|issue|run) /;
// "Owner: open", "the owner opens" and the like; a step for the owner starts with "Ask the owner to".
const OWNER_STEP = /\bowner(?::| (?:sets|opens|comments|approves|merges)\b)/i;

export function assertVoice(failure) {
  const { next } = failure;
  const seen = JSON.stringify(failure);
  assert.doesNotMatch(next, BARE_COMMAND, seen);
  assert.doesNotMatch(next, OWNER_STEP, seen);
  if (/\bpush\b/.test(next)) assert.ok(next.includes(NEW_HEAD_STEP), seen);
}
