// End-to-end for governed spending, on a local anvil fork of Ethereum Sepolia taken after blox/blox-setup.mjs has
// minted the BasicAccount and set its cap and the limiter's allowance (addresses from blox/state.sepolia.json).
// The agent's one call goes through blox/blox-spend.mjs's executeAsAccount: the agent key signs a meta-transaction,
// the broadcaster key submits it. Key files are read by that module and never printed. Needs `anvil` on PATH.
//   PROOFPAY_GOVERNED_E2E=1 npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, parseUnits, publicActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ProofPay, NETWORKS, taskIdFor, resultHashOf, permissionedResolverAbi, dnsEncode,
  fundByNameGoverned, spendingOf, spendLimiterAbi, limiterTaskId,
} from '../src/index.js';

const STATE_FILE = process.env.BLOX_STATE_FILE || fileURLToPath(new URL('../../blox/state.sepolia.json', import.meta.url));
const SPEND = new URL('../../blox/blox-spend.mjs', import.meta.url).href;
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
const RUN = process.env.PROOFPAY_GOVERNED_E2E === '1' && Boolean(state.account && state.limiter);
const PORT = 20000 + Math.floor(Math.random() * 20000);
const RPC = `http://127.0.0.1:${PORT}`;
const FORK = process.env.SEPOLIA_RPC || NETWORKS.sepolia.rpcUrl;

const PARENT_OWNER = '0xE30A19f737f97DA13745e45b94dC94b4081e6D3b'; // owner of proofpay-agents.eth and its resolver
const RESOLVER = '0x37A06f89C8278544aa6b0b9E148c90Ce676A97F2';
const SCOUT = 'scout.proofpay-agents.eth';
const FORGE = 'forge.proofpay-agents.eth';
const MOCK_USDC = getAddress(NETWORKS.sepolia.tokens.MockUSDC.address);
const ACCOUNT = RUN ? getAddress(state.account) : null;
const LIMITER = RUN ? getAddress(state.limiter) : null;

const verifier = privateKeyToAccount(generatePrivateKey());
const transport = http(RPC);
let anvil, pub, testc, pp, executeAsAccount;
const bal = (a) => pub.readContract({ address: MOCK_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const readLimiter = (functionName, args) => pub.readContract({ address: LIMITER, abi: spendLimiterAbi, functionName, args });
const soon = () => BigInt(Math.floor(Date.now() / 1000) + 86400 * 3);
// Counts the calls the SDK hands the account, so a refusal can be shown to sign nothing.
const counted = () => { const c = { n: 0, fn: (call) => { c.n++; return executeAsAccount({ account: ACCOUNT, ...call }); } }; return c; };

before(async () => {
  if (!RUN) return;
  anvil = spawn('anvil', ['--fork-url', FORK, '--retries', '10', '--fork-retry-backoff', '1000', '--port', String(PORT), '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let anvilErr = '';
  let anvilExit = null;
  anvil.stderr.on('data', (d) => { anvilErr += d; });
  anvil.on('exit', (code) => { anvilExit = code; });
  pub = createPublicClient({ chain: sepolia, transport });
  const ready = Date.now() + 180_000;
  for (;;) {
    try { await pub.getChainId(); break; } catch {}
    if (anvilExit !== null) throw new Error(`anvil exited ${anvilExit}: ${anvilErr.slice(-500)}`);
    if (Date.now() > ready) throw new Error(`anvil not ready after 180 s: ${anvilErr.slice(-500)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  testc = createTestClient({ chain: sepolia, mode: 'anvil', transport }).extend(publicActions);
  for (const a of [state.broadcaster, state.owner, verifier.address, PARENT_OWNER]) await testc.setBalance({ address: a, value: 10n ** 20n });
  // blox/common.mjs builds its clients from BLOX_RPC_URL when first imported: point it at the fork first.
  process.env.BLOX_RPC_URL = RPC;
  ({ executeAsAccount } = await import(SPEND));
  pp = new ProofPay({ network: 'sepolia', escrow: state.escrow, rpcUrl: RPC });
}, { timeout: 600_000 });

after(() => anvil?.kill('SIGKILL'));

test('the governed account is what blox-setup says: cap set, limiter approved, funds on hand', { skip: !RUN }, async () => {
  const s = await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC });
  assert.ok(s.cap > 0n, 'owner has set a daily cap');
  const allowance = await pub.readContract({ address: MOCK_USDC, abi: erc20Abi, functionName: 'allowance', args: [ACCOUNT, LIMITER] });
  assert.ok(allowance >= s.cap, 'owner approved the limiter');
  assert.ok((await bal(ACCOUNT)) >= s.left, 'account holds what it may spend today');
  assert.equal(getAddress(await readLimiter('escrow', [])), getAddress(state.escrow));
});

test('an agent pays a verified ENS name from its governed account; the verifier releases and reputation rises', { skip: !RUN, timeout: 300_000 }, async () => {
  const s0 = await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC });
  const amount = 1_000_000n;
  assert.ok(s0.left >= amount, `need ${amount} left today, have ${s0.left}`);
  const taskId = taskIdFor(`governed-e2e:${Date.now()}`);
  const acct0 = await bal(ACCOUNT);
  const c = counted();
  const f = await fundByNameGoverned(pp, { name: SCOUT, account: ACCOUNT, limiter: LIMITER, taskId, amount, verifier: verifier.address, deadline: soon(), execute: c.fn });
  assert.equal(c.n, 1);
  assert.equal(f.agent.agentId, 11659n);
  assert.equal(f.token, MOCK_USDC, 'token came from the name\'s ENSIP-31 preference');
  const inner = limiterTaskId(ACCOUNT, taskId);
  const task = await pp.getTask({ taskId: inner, requester: LIMITER });
  assert.equal(task.escrowId, f.escrowId);
  assert.equal(task.status, 'Funded');
  assert.equal(task.amount, amount);
  assert.equal(task.agentId, 11659n);
  assert.equal(getAddress(await readLimiter('accountOf', [f.escrowId])), ACCOUNT);
  assert.equal(acct0 - (await bal(ACCOUNT)), amount, 'the money left the governed account');
  assert.equal((await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC })).spent, s0.spent + amount);

  const v = new ProofPay({ network: 'sepolia', escrow: state.escrow, rpcUrl: RPC, account: verifier });
  const payee0 = await bal(f.agent.payee);
  const rep0 = await pp.reputation(11659n);
  const resultHash = resultHashOf('governed-e2e deliverable');
  const signature = await v.signRelease({ taskId: inner, requester: LIMITER, resultHash, score: 90 });
  const rel = await v.release({ taskId: inner, requester: LIMITER, resultHash, score: 90, signature });
  assert.equal(rel.feedbackRecorded, true);
  assert.equal((await bal(f.agent.payee)) - payee0, amount, 'scout\'s own wallet was paid');
  assert.equal((await pp.reputation(11659n)).count, rep0.count + 1n);
});

test('a name whose address no longer matches its agent is refused before the account signs anything', { skip: !RUN, timeout: 300_000 }, async () => {
  await testc.impersonateAccount({ address: PARENT_OWNER });
  const w = createWalletClient({ chain: sepolia, transport, account: PARENT_OWNER });
  await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: RESOLVER, abi: permissionedResolverAbi, functionName: 'setAddress', args: [dnsEncode(FORGE), 60n, verifier.address] }) });
  await testc.stopImpersonatingAccount({ address: PARENT_OWNER });
  const s0 = await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC });
  const b0 = await bal(ACCOUNT);
  const c = counted();
  await assert.rejects(
    fundByNameGoverned(pp, { name: FORGE, account: ACCOUNT, limiter: LIMITER, taskId: taskIdFor('governed-e2e:hijack'), amount: 1n, verifier: verifier.address, deadline: soon(), execute: c.fn }),
    /refusing to pay forge\.proofpay-agents\.eth/,
  );
  await assert.rejects(
    fundByNameGoverned(pp, { name: 'sc0ut.proofpay-agents.eth', account: ACCOUNT, limiter: LIMITER, taskId: taskIdFor('governed-e2e:lookalike'), amount: 1n, verifier: verifier.address, deadline: soon(), execute: c.fn }),
    /refusing to pay/,
  );
  assert.equal(c.n, 0);
  assert.equal(await bal(ACCOUNT), b0);
  assert.equal((await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC })).spent, s0.spent);
});

test('past today\'s cap: the SDK refuses unsigned, and the limiter refuses the same call sent straight to the account', { skip: !RUN, timeout: 300_000 }, async () => {
  const s0 = await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC });
  const over = s0.left + 1n;
  const c = counted();
  await assert.rejects(
    fundByNameGoverned(pp, { name: SCOUT, account: ACCOUNT, limiter: LIMITER, taskId: taskIdFor('governed-e2e:over'), amount: over, verifier: verifier.address, deadline: soon(), execute: c.fn }),
    /would pass today's cap/,
  );
  assert.equal(c.n, 0);
  // Skip the SDK's check: the agent signs the over-cap fund itself. On chain the inner call fails (CapExceeded).
  const data = encodeFunctionData({ abi: spendLimiterAbi, functionName: 'fund', args: [taskIdFor('governed-e2e:over-direct'), MOCK_USDC, over, 11659n, verifier.address, soon()] });
  await assert.rejects(executeAsAccount({ account: ACCOUNT, to: LIMITER, data }), /inner|FAILED|revert/i);
  assert.equal((await spendingOf(pp, { account: ACCOUNT, limiter: LIMITER, token: MOCK_USDC })).spent, s0.spent);
});

test('the agent cannot raise its own cap or approve a spender of its choosing', { skip: !RUN, timeout: 300_000 }, async () => {
  const cap0 = await readLimiter('dailyCap', [ACCOUNT, MOCK_USDC]);
  const raise = encodeFunctionData({ abi: spendLimiterAbi, functionName: 'setDailyCap', args: [MOCK_USDC, cap0 * 1000n] });
  await assert.rejects(executeAsAccount({ account: ACCOUNT, to: LIMITER, data: raise }));
  assert.equal(await readLimiter('dailyCap', [ACCOUNT, MOCK_USDC]), cap0);
  const thief = privateKeyToAccount(generatePrivateKey()).address;
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [thief, 2n ** 255n] });
  await assert.rejects(executeAsAccount({ account: ACCOUNT, to: MOCK_USDC, data: approve }));
  assert.equal(await pub.readContract({ address: MOCK_USDC, abi: erc20Abi, functionName: 'allowance', args: [ACCOUNT, thief] }), 0n);
});

test('MCP: an agent checks its budget and pays an ENS name from its governed account over stdio', { skip: !RUN, timeout: 300_000 }, async () => {
  const t = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: {
      ...process.env, PROOFPAY_NETWORK: 'sepolia', PROOFPAY_ESCROW: state.escrow, PROOFPAY_RPC_URL: RPC, BLOX_RPC_URL: RPC,
      PROOFPAY_BLOX_ACCOUNT: ACCOUNT, PROOFPAY_BLOX_LIMITER: LIMITER, PROOFPAY_BLOX_EXECUTOR: SPEND,
    },
  });
  const mcp = new Client({ name: 'governed-e2e', version: '0' });
  await mcp.connect(t);
  try {
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      if (r.isError) throw new Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const before = await call('proofpay_spending', { token: MOCK_USDC });
    const f = await call('proofpay_fund_by_name_governed', { name: SCOUT, task_ref: `governed-e2e:mcp:${Date.now()}`, amount: '0.5', verifier: verifier.address });
    assert.equal(String(f.agentId ?? f.agent?.agentId), '11659');
    const after = await call('proofpay_spending', { token: MOCK_USDC });
    assert.equal(parseUnits(after.spent, 6) - parseUnits(before.spent, 6), 500_000n);
    const refused = await mcp.callTool({ name: 'proofpay_fund_by_name_governed', arguments: { name: 'sc0ut.proofpay-agents.eth', task_ref: 'governed-e2e:mcp2', amount: '0.5', verifier: verifier.address } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /refusing to pay/);
    const toolNames = (await mcp.listTools()).tools.map((x) => x.name);
    assert.ok(!toolNames.some((n) => /cap|approve/i.test(n)), 'no tool lets the agent change its cap or approve');
  } finally {
    await mcp.close();
  }
});
