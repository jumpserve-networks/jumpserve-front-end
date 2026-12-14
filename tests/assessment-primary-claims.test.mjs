import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePrimaryClaimInventory, preparePrimaryClaimCoverage, summarizePrimaryClaimCoverage } from '../lib/assessment-primary-claims.ts';

const primary = { id: 'delay', page: 4, claim: 'Directional delay changes round trip time.',
  criterion: 'Both matched directions show the prescribed RTT increase.', scope: 'An unloaded emulated link.' };
const other = { ...primary, id: 'queue', claim: 'Queue occupancy is bounded under load.' };
const finding = ({ id, page, claim, criterion }, outcome) => ({ id, page, claim, criterion, outcome });
const assessed = { claims: [finding(primary, 'reproduced'), finding(other, 'untested')],
  runs: [{ id: 'paired', measurements: [{ claim_id: 'delay' }] }] };
const fresh = { mode: 'independent', status: 'eligible', detail: 'Measured both directions in matched controls.', run_ids: ['paired'] };
const successful = { id: 'delay', design: 'Compare calibrated delay against a baseline.', attempts: [fresh], blocker: null };
const unresolved = { id: 'queue', design: 'Measure occupancy in the specified queue with and without competing traffic.',
  attempts: [{ mode: 'scoped', status: 'ruled_out', detail: 'A simulator lacks the scheduling semantics of the device.', run_ids: [] }],
  blocker: 'This testbed lacks the target scheduling implementation.' };

test('primary claim records preserve each source claim and attach only applicable measurement runs', () => {
  const inventory = parsePrimaryClaimInventory([primary, other]);
  const coverage = preparePrimaryClaimCoverage(inventory, [unresolved, successful], assessed);
  assert.deepEqual(coverage.map(({ id, outcome }) => [id, outcome]), [['delay', 'reproduced'], ['queue', 'untested']]);
  assert.throws(() => parsePrimaryClaimInventory([primary, primary]), /unique/);
  assert.throws(() => preparePrimaryClaimCoverage(inventory, [successful], assessed), /every inventoried/);
  assert.throws(() => preparePrimaryClaimCoverage(inventory, [successful, successful], assessed), /exactly once/);
  assert.throws(() => preparePrimaryClaimCoverage([{ ...primary, criterion: 'A different test.' }, other],
    [successful, unresolved], assessed), /preserve/);
  assert.throws(() => preparePrimaryClaimCoverage(inventory, [{ ...successful,
    attempts: [{ ...fresh, run_ids: ['unrelated'] }] }, unresolved], assessed), /measurement runs/);
});

test('replay and narrowed tests cannot establish the primary verdict, and unresolved claims need alternatives', () => {
  for (const mode of ['scoped', 'replay']) {
    assert.throws(() => preparePrimaryClaimCoverage([primary],
      [{ ...successful, attempts: [{ ...fresh, mode, status: 'partial', run_ids: [] }] }], assessed), /fresh evidence/);
  }
  assert.throws(() => preparePrimaryClaimCoverage([other], [{ ...unresolved, attempts: [] }], assessed), /alternative/);
  assert.throws(() => preparePrimaryClaimCoverage([other], [{ ...unresolved, blocker: null }], assessed), /blocker/);
});

test('coverage distinguishes comparisons, instrumentation qualification and blocked claims', () => {
  const qualified = { mode: 'scoped', status: 'qualification', detail: 'Validated the instrument under load.', run_ids: [] };
  const partial = { mode: 'scoped', status: 'partial', detail: 'The smaller workload produced observations.', run_ids: ['limited'] };
  const scoped = { ...other, id: 'limited' };
  const blocked = { ...other, id: 'missing' };
  const bundle = {
    claims: [...assessed.claims, finding(scoped, 'inconclusive'), finding(blocked, 'untested')],
    runs: [...assessed.runs, { id: 'limited', measurements: [{ claim_id: 'limited' }] }],
  };
  const input = [successful, { ...unresolved, attempts: [qualified] },
    { ...unresolved, id: 'limited', attempts: [qualified, partial] }, { ...unresolved, id: 'missing' }];
  const records = preparePrimaryClaimCoverage([primary, other, scoped, blocked], input, bundle);
  assert.deepEqual(summarizePrimaryClaimCoverage(records),
    { primary_claims: 4, full_scope: 1, scoped: 1, qualification_only: 1, blocked: 1 });
  assert.throws(() => preparePrimaryClaimCoverage([primary],
    [{ ...successful, attempts: [qualified] }], assessed), /fresh evidence/);
  assert.throws(() => preparePrimaryClaimCoverage([other],
    [{ ...unresolved, attempts: [{ ...qualified, run_ids: ['paired'] }] }], bundle), /ineligible/);
});
