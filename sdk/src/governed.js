// Governed spending: a hiring agent pays only through its Bloxchain BasicAccount, whose agent role may call
// nothing but SpendLimiter.fund. The limiter holds a daily cap per account and
// token that only the account's owner role can set, and funds ProofPay with itself as requester. So the agent
// can neither raise its cap nor reach any other contract, and its money still only moves for a verified name.
import { encodeFunctionData, getAddress, keccak256, encodeAbiParameters, parseAbi } from 'viem';
import { preferredToken } from './ens.js';

export const spendLimiterAbi = parseAbi([
  'constructor(address escrow)',
  'function escrow() view returns (address)',
  'function setDailyCap(address token, uint256 cap)',
  'function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline) returns (bytes32)',
  'function claimRefund(bytes32 escrowId)',
  'function dailyCap(address account, address token) view returns (uint256)',
  'function spentToday(address account, address token) view returns (uint256)',
  'function accountOf(bytes32 escrowId) view returns (address)',
  'function escrowIdFor(address account, bytes32 taskId) view returns (bytes32)',
  'event CapSet(address indexed account, address indexed token, uint256 cap)',
  'event Spent(address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, address token, uint256 amount, uint256 day)',
  'event RefundForwarded(address indexed account, bytes32 indexed escrowId, uint256 amount)',
  'error CapExceeded(uint256 spent, uint256 amount, uint256 cap)',
]);

const erc20 = parseAbi(['function allowance(address,address) view returns (uint256)']);

/** The ProofPay task id the limiter opens for an account's own task id: accounts cannot occupy each other's. */
export function limiterTaskId(account, taskId) {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [getAddress(account), taskId]));
}

/**
 * Pays the agent an ENS name names, from a governed account, within the account's daily cap.
 *
 * `execute({ to, data })` submits one call AS the governed account (for Bloxchain: the agent's one-signature
 * request, relayed by a broadcaster) and resolves to { hash }. It is injected so this module stays free of
 * keys and of the Bloxchain transport.
 *
 * Refuses before anything is signed when the name fails any ENS/ERC-8004 check, or when the amount would pass
 * today's cap. The limiter enforces the cap again on chain, so a stale read cannot overspend.
 */
export async function fundByNameGoverned(pp, { name, account, limiter, taskId, amount, verifier, deadline, token, execute, fetchImpl }) {
  if (typeof execute !== 'function') throw new Error('execute({ to, data }) is required');
  const agent = await pp.resolveAgent(name, { fetchImpl });
  if (!agent.verified) throw new Error(`refusing to pay ${agent.name}: ${agent.problems.join('; ')}`);
  let t = token;
  if (!t) {
    const pref = preferredToken(agent.paymentPreference, pp.chain.id);
    if (!pref) throw new Error(`${agent.name} names no payment token on chain ${pp.chain.id}; pass token`);
    t = pp.token(pref).address;
  }
  t = getAddress(t);
  account = getAddress(account);
  limiter = getAddress(limiter);
  amount = BigInt(amount);
  const read = (functionName, args, abi = spendLimiterAbi, address = limiter) => pp.public.readContract({ address, abi, functionName, args });
  const [cap, spent] = await Promise.all([read('dailyCap', [account, t]), read('spentToday', [account, t])]);
  if (spent + amount > cap) throw new Error(`refusing to pay ${agent.name}: ${amount} would pass today's cap (${spent} of ${cap} spent)`);

  // The agent role may call SpendLimiter.fund and nothing else: never token.approve, whose allowlist names the
  // token, not the spender, so an agent allowed it could approve its own key and drain the account. The owner
  // approves the limiter once through a governed call; here we only check that it did.
  const allowance = await read('allowance', [account, limiter], erc20, t);
  if (allowance < amount) throw new Error(`refusing to pay ${agent.name}: the account's owner has not approved the limiter for ${amount} (allowance ${allowance})`);
  const data = encodeFunctionData({
    abi: spendLimiterAbi, functionName: 'fund', args: [taskId, t, amount, BigInt(agent.agentId), getAddress(verifier), BigInt(deadline)],
  });
  const r = await execute({ to: limiter, data });
  const escrowId = await read('escrowIdFor', [account, taskId]);
  return { hash: r.hash, escrowId, requester: limiter, token: t, agent };
}

/** Today's cap and spend for an account and token, as the agent would see them. */
export async function spendingOf(pp, { account, limiter, token }) {
  const args = [getAddress(account), getAddress(token)];
  const [cap, spent] = await Promise.all([
    pp.public.readContract({ address: getAddress(limiter), abi: spendLimiterAbi, functionName: 'dailyCap', args }),
    pp.public.readContract({ address: getAddress(limiter), abi: spendLimiterAbi, functionName: 'spentToday', args }),
  ]);
  return { cap, spent, left: cap > spent ? cap - spent : 0n };
}
