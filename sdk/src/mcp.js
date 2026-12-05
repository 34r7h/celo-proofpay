#!/usr/bin/env node
// proofpay-mcp: an MCP server (stdio) giving any agent verify-then-pay on Celo.
// Env: PROOFPAY_NETWORK (celo | celo-sepolia | sepolia), PROOFPAY_ESCROW, PROOFPAY_ENS_RPC_URL (optional), PROOFPAY_RPC_URL, PROOFPAY_PRIVATE_KEY (omit for read-only).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { parseUnits, formatUnits, isHex } from 'viem';
import { fromEnv } from './config.js';
import { taskIdFor, escrowIdOf, resultHashOf } from './client.js';
import { preferredToken } from './ens.js';
import { fundByNameGoverned, spendingOf } from './governed.js';

const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.shortMessage || e.message || String(e) }] });
const wrap = (fn) => async (a) => { try { return json(await fn(a)); } catch (e) { return fail(e); } };

const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const taskRef = {
  task_id: bytes32.optional().describe('the requester\'s task id (bytes32)'),
  task_ref: z.string().optional().describe('an off-chain reference hashed to the task id, e.g. "handoff:<task uuid>"'),
};
// Settlement names one requester's escrow: escrow_id, or the task with the requester who funded it.
const escrowRef = {
  escrow_id: bytes32.optional().describe('the escrow id proofpay_fund returned: keccak256(requester, task id)'),
  ...taskRef,
  requester: address.optional().describe('who funded the task (with task_id or task_ref)'),
};
const resolveTask = ({ task_id, task_ref }) => {
  if (task_id) return task_id;
  if (task_ref) return taskIdFor(task_ref);
  throw new Error('give task_id or task_ref');
};
const fundArgs = {
  ...taskRef,
  amount: z.string().describe('amount in token units, e.g. "2.50"'),
  token: z.string().default('USDC'),
  agent_id: z.string().describe('the worker\'s ERC-8004 agentId'),
  verifier: address.describe('address whose signature releases or rejects the payment'),
  deadline_hours: z.number().positive().default(72).describe('after this, anyone can refund the requester'),
};

export function buildServer(pp, governed = null) {
  const server = new McpServer({ name: 'celo-proofpay', version: '0.1.0' });
  // signerDefault: a read or refund may mean the signer's own escrow; a verifier's signature never guesses.
  const resolveId = (a, signerDefault = false) => {
    if (a.escrow_id) return a.escrow_id;
    const requester = a.requester || (signerDefault ? pp.account?.address : undefined);
    if (!requester) throw new Error('give escrow_id, or task_id/task_ref with requester');
    return escrowIdOf(requester, resolveTask(a));
  };
  const funding = (a) => {
    const t = pp.token(a.token);
    return {
      taskId: resolveTask(a), token: a.token, amount: parseUnits(a.amount, t.decimals), agentId: BigInt(a.agent_id),
      verifier: a.verifier, deadline: BigInt(Math.floor(Date.now() / 1000) + Math.round(a.deadline_hours * 3600)),
    };
  };

  server.registerTool('proofpay_info', { description: 'Network, escrow, registries, tokens and the signer address this server uses.', inputSchema: {} },
    wrap(async () => ({ network: pp.network, chainId: pp.chain.id, escrow: pp.escrow, identity: pp.net.identity, reputation: pp.net.reputation, tokens: pp.net.tokens, signer: pp.account?.address ?? null })));

  server.registerTool('proofpay_task_id', { description: 'The bytes32 task id for an off-chain reference, and with requester its escrow id.', inputSchema: { ref: z.string(), requester: address.optional() } },
    wrap(async ({ ref, requester }) => ({ ref, taskId: taskIdFor(ref), ...(requester ? { escrowId: escrowIdOf(requester, taskIdFor(ref)) } : {}) })));

  server.registerTool('proofpay_get_task', { description: 'Read an escrow: requester, token, amount, worker agentId, verifier, deadline, status (None|Funded|Released|Refunded). Without escrow_id or requester, reads the signer\'s own task.', inputSchema: escrowRef },
    wrap(async (a) => {
      const t = await pp.getTask(resolveId(a, true));
      let amountFormatted;
      try { amountFormatted = formatUnits(t.amount, pp.token(t.token).decimals); } catch {}
      return { ...t, amountFormatted };
    }));

  server.registerTool('proofpay_reputation', { description: 'ERC-8004 reputation this escrow wrote for an agent: count of paid, verified tasks and the average score (0-100).', inputSchema: { agent_id: z.string() } },
    wrap(async ({ agent_id }) => pp.reputation(agent_id)));

  server.registerTool('proofpay_payee', { description: 'Where a release to this agent pays: its ERC-8004 agentWallet, else its owner.', inputSchema: { agent_id: z.string() } },
    wrap(async ({ agent_id }) => ({ agentId: agent_id, payee: await pp.payeeOf(agent_id) })));

  server.registerTool('proofpay_self_agent', { description: 'Self Agent ID check: is this Self agent backed by a fresh human passport proof? With other_self_agent_id, also whether both prove the same human (a requester and its verifier should not).', inputSchema: { self_agent_id: z.string(), other_self_agent_id: z.string().optional() } },
    wrap(async ({ self_agent_id, other_self_agent_id }) => ({
      ...(await pp.selfAgent(self_agent_id)),
      ...(other_self_agent_id ? { sameHuman: await pp.sameHuman(self_agent_id, other_self_agent_id) } : {}),
    })));

  server.registerTool('proofpay_register_agent', { description: 'Register an ERC-8004 agent identity owned by the signer (its wallet becomes the payee).', inputSchema: { agent_uri: z.string().describe('URL of the agent registration JSON') } },
    wrap(async ({ agent_uri }) => pp.registerAgent(agent_uri)));

  server.registerTool('proofpay_fund', { description: 'Lock a stablecoin payment for one task (approves the escrow first when needed). The money moves only on the verifier\'s signature, or back to the signer on rejection or after the deadline.', inputSchema: fundArgs },
    wrap(async (a) => { const f = funding(a); return { taskId: f.taskId, ...(await pp.fund(f)) }; })); // returns escrowId

  server.registerTool('proofpay_resolve_name', { description: 'Resolve an ENS agent name (e.g. scout.proofpay-agents.eth) to its ERC-8004 agent and check that name and agent vouch for each other: the name declares the agent (agent-context), attests it (ENSIP-25), the agent\'s registration file claims the name, and the name\'s address is the agent\'s payee. verified is true only if all four hold. Also returns its endpoints (ENSIP-26) and accepted payment assets (ENSIP-31).', inputSchema: { name: z.string() } },
    wrap(async ({ name }) => {
      const r = await pp.resolveAgent(name);
      return { name: r.name, verified: r.verified, checks: r.checks, problems: r.problems, agentId: r.agentId, registry: r.registry, payee: r.payee, endpoints: r.endpoints, paymentPreference: r.paymentPreference, description: r.context?.description ?? null };
    }));

  server.registerTool('proofpay_fund_by_name', { description: 'Lock a payment for one task to the agent an ENS name names. Refuses unless proofpay_resolve_name would return verified. Without token, pays in the first asset on this chain from the name\'s payment-preference.', inputSchema: { name: z.string(), ...taskRef, amount: z.string().describe('amount in token units, e.g. "2.50"'), token: z.string().optional(), verifier: fundArgs.verifier, deadline_hours: fundArgs.deadline_hours } },
    wrap(async (a) => {
      const agent = await pp.resolveAgent(a.name);
      if (!agent.verified) throw new Error(`refusing to pay ${agent.name}: ${agent.problems.join('; ')}`);
      const token = pp.token(a.token || preferredToken(agent.paymentPreference, pp.chain.id) || 'none named by the name');
      const taskId = resolveTask(a);
      const r = await pp.fundByName({
        name: a.name, taskId, token: token.address, amount: parseUnits(a.amount, token.decimals), verifier: a.verifier,
        deadline: BigInt(Math.floor(Date.now() / 1000) + Math.round(a.deadline_hours * 3600)),
      });
      return { taskId, escrowId: r.escrowId, hash: r.hash, agentId: r.agent.agentId, payee: r.agent.payee, token: token.address };
    }));

  server.registerTool('proofpay_sign_funding_authorization', { description: 'Gasless funding: the requester signs an EIP-3009 authorization bound to this task\'s worker, verifier and deadline. Hand the result to anyone to submit with proofpay_fund_with_authorization.', inputSchema: { ...fundArgs, valid_minutes: z.number().positive().default(60) } },
    wrap(async (a) => pp.signFundingAuthorization({ ...funding(a), validBefore: Math.floor(Date.now() / 1000) + Math.round(a.valid_minutes * 60) })));

  server.registerTool('proofpay_fund_with_authorization', { description: 'Submit a requester\'s signed funding authorization (the signer here pays the gas only).', inputSchema: { authorization: z.object({ taskId: bytes32, token: address, from: address, amount: z.string(), agentId: z.string(), verifier: address, deadline: z.string(), validAfter: z.string(), validBefore: z.string(), signature: z.string() }) } },
    wrap(async ({ authorization }) => pp.fundWithAuthorization(authorization)));

  server.registerTool('proofpay_sign_release', { description: 'As the escrow\'s verifier, sign the release of its payment over the result. Give result (hashed for you) or result_hash.', inputSchema: { ...escrowRef, result: z.string().optional(), result_hash: bytes32.optional(), score: z.number().int().min(0).max(100) } },
    wrap(async (a) => {
      const escrowId = resolveId(a);
      const resultHash = a.result_hash || resultHashOf(a.result ?? '');
      return { escrowId, resultHash, score: a.score, signature: await pp.signRelease({ escrowId, resultHash, score: a.score }) };
    }));

  server.registerTool('proofpay_release', { description: 'Submit a verifier\'s release signature: pays the worker\'s wallet and writes ERC-8004 feedback from the escrow.', inputSchema: { ...escrowRef, result_hash: bytes32, score: z.number().int().min(0).max(100), signature: z.string().refine(isHex) } },
    wrap(async (a) => pp.release({ escrowId: resolveId(a), resultHash: a.result_hash, score: a.score, signature: a.signature })));

  server.registerTool('proofpay_sign_reject', { description: 'As the escrow\'s verifier, sign a rejection that refunds the requester. Give reason (hashed for you) or reason_hash.', inputSchema: { ...escrowRef, reason: z.string().optional(), reason_hash: bytes32.optional() } },
    wrap(async (a) => {
      const escrowId = resolveId(a);
      const reasonHash = a.reason_hash || resultHashOf(a.reason ?? '');
      return { escrowId, reasonHash, signature: await pp.signReject({ escrowId, reasonHash }) };
    }));

  server.registerTool('proofpay_reject', { description: 'Submit a verifier\'s rejection signature: refunds the requester.', inputSchema: { ...escrowRef, reason_hash: bytes32, signature: z.string().refine(isHex) } },
    wrap(async (a) => pp.reject({ escrowId: resolveId(a), reasonHash: a.reason_hash, signature: a.signature })));

  server.registerTool('proofpay_refund_expired', { description: 'After an escrow\'s deadline, return its unreleased payment to the requester (anyone may call). Without escrow_id or requester, the signer\'s own task.', inputSchema: escrowRef },
    wrap(async (a) => pp.refundExpired(resolveId(a, true))));

  // Governed spending (Bloxchain): registered only when this server is given a governed account. The agent's
  // key here can only ask its account to call SpendLimiter.fund; the cap and the allowlist belong to the owner.
  if (governed) {
    const { account, limiter, execute } = governed;
    server.registerTool('proofpay_spending', { description: 'The governed account\'s daily cap for a token, what it has spent today and what is left. The cap is set by the account\'s owner; this agent cannot change it.', inputSchema: { token: z.string().optional() } },
      wrap(async (a) => {
        const t = pp.token(a.token || 'MockUSDC');
        const s = await spendingOf(pp, { account, limiter, token: t.address });
        return { account, limiter, token: t.address, cap: formatUnits(s.cap, t.decimals), spent: formatUnits(s.spent, t.decimals), left: formatUnits(s.left, t.decimals) };
      }));
    server.registerTool('proofpay_fund_by_name_governed', { description: 'Pay the agent an ENS name names from this agent\'s governed account, within its daily cap. Refuses, before anything is signed, a name that fails any ENS/ERC-8004 check or an amount past today\'s cap.', inputSchema: { name: z.string(), ...taskRef, amount: z.string().describe('amount in token units, e.g. "2.50"'), token: z.string().optional(), verifier: fundArgs.verifier, deadline_hours: fundArgs.deadline_hours } },
      wrap(async (a) => {
        const agent = await pp.resolveAgent(a.name);
        if (!agent.verified) throw new Error(`refusing to pay ${agent.name}: ${agent.problems.join('; ')}`);
        const token = pp.token(a.token || preferredToken(agent.paymentPreference, pp.chain.id) || 'none named by the name');
        const taskId = resolveTask(a);
        const r = await fundByNameGoverned(pp, {
          name: a.name, account, limiter, taskId, token: token.address, amount: parseUnits(a.amount, token.decimals), verifier: a.verifier,
          deadline: BigInt(Math.floor(Date.now() / 1000) + Math.round(a.deadline_hours * 3600)), execute,
        });
        return { taskId, escrowId: r.escrowId, requester: r.requester, hash: r.hash, agentId: r.agent.agentId, payee: r.agent.payee, token: token.address };
      }));
  }

  return server;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('proofpay-mcp')) {
  // PROOFPAY_BLOX_ACCOUNT + PROOFPAY_BLOX_LIMITER + PROOFPAY_BLOX_EXECUTOR (a module exporting
  // executeAsAccount({ account, to, data }) => { hash }) turn on the governed tools.
  const env = process.env;
  let governed = null;
  if (env.PROOFPAY_BLOX_ACCOUNT && env.PROOFPAY_BLOX_LIMITER && env.PROOFPAY_BLOX_EXECUTOR) {
    const { executeAsAccount } = await import(env.PROOFPAY_BLOX_EXECUTOR);
    const account = env.PROOFPAY_BLOX_ACCOUNT;
    governed = { account, limiter: env.PROOFPAY_BLOX_LIMITER, execute: ({ to, data }) => executeAsAccount({ account, to, data }) };
  }
  const server = buildServer(fromEnv(), governed);
  await server.connect(new StdioServerTransport());
}
