import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData } from 'viem';
import { fundByNameGoverned, spendLimiterAbi } from '../src/index.js';

const TOKEN = '0x240b0316df57887dbbe58b586508b19e633a14aa';
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const LIMITER = '0x2222222222222222222222222222222222222222';
const VERIFIER = '0x3333333333333333333333333333333333333333';
const TASK = `0x${'ab'.repeat(32)}`;

function fakePP({ verified = true, cap = 10n, spent = 0n, allowance = 100n } = {}) {
  return {
    chain: { id: 11155111 },
    token: () => ({ address: TOKEN }),
    resolveAgent: async (name) => ({ name, verified, problems: verified ? [] : ['ensip25: no attestation'], agentId: 11659n, paymentPreference: [{ chainId: 11155111n, address: TOKEN }] }),
    public: { readContract: async ({ functionName }) => ({ dailyCap: cap, spentToday: spent, allowance, escrowIdFor: `0x${'cd'.repeat(32)}` })[functionName] },
  };
}

test('an unverified name is refused before anything is signed', async () => {
  const calls = [];
  await assert.rejects(fundByNameGoverned(fakePP({ verified: false }), { name: 'x.eth', account: ACCOUNT, limiter: LIMITER, taskId: TASK, amount: 1n, verifier: VERIFIER, deadline: 1n, token: TOKEN, execute: async (c) => { calls.push(c); return { hash: '0x' }; } }), /refusing to pay x.eth: ensip25/);
  assert.equal(calls.length, 0);
});

test('an amount past today\'s cap is refused before anything is signed', async () => {
  const calls = [];
  await assert.rejects(fundByNameGoverned(fakePP({ cap: 10n, spent: 8n }), { name: 'scout.proofpay-agents.eth', account: ACCOUNT, limiter: LIMITER, taskId: TASK, amount: 3n, verifier: VERIFIER, deadline: 1n, token: TOKEN, execute: async (c) => { calls.push(c); return { hash: '0x' }; } }), /pass today's cap \(8 of 10 spent\)/);
  assert.equal(calls.length, 0);
});

test('without the owner\'s approval of the limiter it refuses before anything is signed', async () => {
  const calls = [];
  await assert.rejects(fundByNameGoverned(fakePP({ allowance: 2n }), { name: 'scout.proofpay-agents.eth', account: ACCOUNT, limiter: LIMITER, taskId: TASK, amount: 3n, verifier: VERIFIER, deadline: 1n, token: TOKEN, execute: async (c) => { calls.push(c); return { hash: '0x' }; } }), /not approved the limiter/);
  assert.equal(calls.length, 0);
});

test('within the cap it makes exactly one call, SpendLimiter.fund, for the resolved agent, and never approve', async () => {
  const calls = [];
  const r = await fundByNameGoverned(fakePP({ cap: 10n, spent: 2n }), { name: 'scout.proofpay-agents.eth', account: ACCOUNT, limiter: LIMITER, taskId: TASK, amount: 3n, verifier: VERIFIER, deadline: 99n, execute: async (c) => { calls.push(c); return { hash: `0x0${calls.length}` }; } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to.toLowerCase(), LIMITER);
  const { functionName, args } = decodeFunctionData({ abi: spendLimiterAbi, data: calls[0].data });
  assert.equal(functionName, 'fund');
  assert.deepEqual([args[0], args[2], args[3], args[5]], [TASK, 3n, 11659n, 99n]);
  assert.equal(r.requester.toLowerCase(), LIMITER);
});
