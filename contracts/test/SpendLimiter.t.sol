// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";
import "../src/SpendLimiter.sol";
import "./Mocks.sol";

/// A stand-in for a Bloxchain BasicAccount's policy: each role may call only (target, selector) pairs on its
/// allowlist, and only the owner edits the allowlist. The real account enforces the same thing through RuntimeRBAC
/// permissions and GuardController's per-selector target whitelist; this mock lets the cap be tested end to end.
contract MockGovernedAccount {
    address public owner;
    mapping(address signer => mapping(address target => mapping(bytes4 selector => bool))) public allowed;

    error NotPermitted(address signer, address target, bytes4 selector);

    constructor(address owner_) { owner = owner_; }

    function permit(address signer, address target, bytes4 selector) external {
        require(msg.sender == owner, "owner only");
        allowed[signer][target][selector] = true;
    }

    function execute(address target, bytes calldata data) external returns (bytes memory) {
        bytes4 sel = bytes4(data[:4]);
        if (!allowed[msg.sender][target][sel]) revert NotPermitted(msg.sender, target, sel);
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        return ret;
    }
}

contract SpendLimiterTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd;
    ProofPayEscrow esc;
    SpendLimiter lim;
    MockGovernedAccount acct;

    address ownerKey = makeAddr("accountOwner");
    address agentKey = makeAddr("agentKey");
    address workerOwner = makeAddr("workerOwner");
    address workerWallet = makeAddr("workerWallet");
    uint256 verifierPk = 0xA11CE;
    address verifier;
    uint256 constant WORKER = 7;
    uint256 constant CAP = 100e6;

    function setUp() public {
        vm.warp(1_780_000_000); // a fixed mid-day timestamp
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        esc = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        lim = new SpendLimiter(address(esc));
        acct = new MockGovernedAccount(ownerKey);
        verifier = vm.addr(verifierPk);
        idr.set(WORKER, workerOwner, workerWallet);
        usd.mint(address(acct), 1_000e6);

        // Policy: the OWNER may set the cap and approve the limiter; the AGENT may only call SpendLimiter.fund.
        vm.startPrank(ownerKey);
        acct.permit(ownerKey, address(lim), SpendLimiter.setDailyCap.selector);
        acct.permit(ownerKey, address(usd), MockToken.approve.selector);
        acct.permit(agentKey, address(lim), SpendLimiter.fund.selector);
        acct.execute(address(lim), abi.encodeCall(SpendLimiter.setDailyCap, (address(usd), CAP)));
        acct.execute(address(usd), abi.encodeCall(MockToken.approve, (address(lim), type(uint256).max)));
        vm.stopPrank();
    }

    function _agentFund(bytes32 taskId, uint256 amount) internal returns (bytes32 escrowId) {
        bytes memory call_ = abi.encodeCall(
            SpendLimiter.fund, (taskId, address(usd), amount, WORKER, verifier, uint64(block.timestamp + 1 days))
        );
        vm.prank(agentKey);
        escrowId = abi.decode(acct.execute(address(lim), call_), (bytes32));
    }

    function _expectAgentFundReverts(bytes32 taskId, uint256 amount, bytes memory err) internal {
        bytes memory call_ = abi.encodeCall(
            SpendLimiter.fund, (taskId, address(usd), amount, WORKER, verifier, uint64(block.timestamp + 1 days))
        );
        vm.prank(agentKey);
        vm.expectRevert(err);
        acct.execute(address(lim), call_);
    }

    function _sign(bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(verifierPk, digest);
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------ funding within the cap

    function test_agent_funds_the_escrow_through_the_account_within_the_cap() public {
        bytes32 id = _agentFund("t1", 40e6);
        assertEq(id, lim.escrowIdFor(address(acct), "t1"));
        assertEq(lim.accountOf(id), address(acct));
        assertEq(usd.balanceOf(address(esc)), 40e6);
        assertEq(usd.balanceOf(address(acct)), 960e6);
        assertEq(usd.balanceOf(address(lim)), 0, "the limiter keeps no balance");
        assertEq(lim.spentToday(address(acct), address(usd)), 40e6);
        assertEq(lim.remainingToday(address(acct), address(usd)), 60e6);
        (address rq,, uint256 amt, uint256 aid, address vf,, ProofPayEscrow.Status st) = esc.tasks(id);
        assertEq(rq, address(lim)); assertEq(amt, 40e6); assertEq(aid, WORKER); assertEq(vf, verifier);
        assertEq(uint8(st), uint8(ProofPayEscrow.Status.Funded));
    }

    function test_spending_exactly_the_cap_is_allowed() public {
        _agentFund("a", 60e6);
        _agentFund("b", 40e6);
        assertEq(lim.spentToday(address(acct), address(usd)), CAP);
        assertEq(lim.remainingToday(address(acct), address(usd)), 0);
    }

    function test_release_pays_the_worker_from_a_limiter_funded_escrow() public {
        bytes32 id = _agentFund("t1", 25e6);
        esc.release(id, keccak256("result"), 95, _sign(esc.releaseDigest(id, keccak256("result"), 95)));
        assertEq(usd.balanceOf(workerWallet), 25e6);
        assertEq(rep.count(), 1);
    }

    // ------------------------------------------------------------------ the cap

    function test_cap_exceeded_by_one_payment() public {
        _expectAgentFundReverts("big", CAP + 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 0, CAP + 1, CAP));
        assertEq(usd.balanceOf(address(acct)), 1_000e6);
    }

    function test_cap_exceeded_across_payments_in_one_day() public {
        _agentFund("a", 70e6);
        _expectAgentFundReverts("b", 31e6, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 70e6, 31e6, CAP));
        assertEq(lim.spentToday(address(acct), address(usd)), 70e6);
        assertEq(usd.balanceOf(address(acct)), 930e6);
    }

    function test_cap_resets_the_next_utc_day() public {
        _agentFund("a", CAP);
        _expectAgentFundReverts("b", 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, CAP, 1, CAP));
        vm.warp((block.timestamp / 1 days + 1) * 1 days); // 00:00 UTC next day
        assertEq(lim.spentToday(address(acct), address(usd)), 0);
        _agentFund("b", CAP);
        assertEq(lim.spentToday(address(acct), address(usd)), CAP);
        assertEq(usd.balanceOf(address(esc)), 2 * CAP);
    }

    function test_the_last_second_of_a_day_still_counts_toward_that_day() public {
        vm.warp((block.timestamp / 1 days + 1) * 1 days - 1); // 23:59:59 UTC
        _agentFund("a", CAP);
        _expectAgentFundReverts("b", 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, CAP, 1, CAP));
    }

    function test_a_zero_cap_allows_nothing() public {
        vm.prank(ownerKey);
        acct.execute(address(lim), abi.encodeCall(SpendLimiter.setDailyCap, (address(usd), 0)));
        _expectAgentFundReverts("a", 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 0, 1, 0));
    }

    function test_a_cap_on_one_token_does_not_cover_another() public {
        MockToken other = new MockToken();
        other.mint(address(acct), 1_000e6);
        bytes memory call_ = abi.encodeCall(
            SpendLimiter.fund, ("x", address(other), 1, WORKER, verifier, uint64(block.timestamp + 1 days))
        );
        vm.prank(agentKey);
        vm.expectRevert(abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 0, 1, 0));
        acct.execute(address(lim), call_);
    }

    function test_owner_lowering_the_cap_takes_effect_on_the_next_fund() public {
        _agentFund("a", 50e6);
        vm.prank(ownerKey);
        acct.execute(address(lim), abi.encodeCall(SpendLimiter.setDailyCap, (address(usd), 50e6)));
        _expectAgentFundReverts("b", 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 50e6, 1, 50e6));
    }

    function testFuzz_spent_never_exceeds_the_cap(uint64[6] memory amounts) public {
        uint256 spent;
        for (uint256 i; i < amounts.length; i++) {
            uint256 a = bound(amounts[i], 1, 2 * CAP);
            bytes32 t = bytes32(i + 1);
            if (spent + a <= CAP) {
                _agentFund(t, a);
                spent += a;
            } else {
                _expectAgentFundReverts(t, a, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, spent, a, CAP));
            }
            assertLe(lim.spentToday(address(acct), address(usd)), CAP);
        }
        assertEq(usd.balanceOf(address(esc)), spent);
    }

    // ------------------------------------------------------------------ the agent cannot widen its own access

    function test_agent_cannot_raise_the_cap_through_the_account() public {
        bytes memory raise = abi.encodeCall(SpendLimiter.setDailyCap, (address(usd), type(uint256).max));
        vm.prank(agentKey);
        vm.expectRevert(
            abi.encodeWithSelector(MockGovernedAccount.NotPermitted.selector, agentKey, address(lim), SpendLimiter.setDailyCap.selector)
        );
        acct.execute(address(lim), raise);
        assertEq(lim.dailyCap(address(acct), address(usd)), CAP);
    }

    function test_agent_calling_the_limiter_directly_sets_only_its_own_cap() public {
        vm.prank(agentKey);
        lim.setDailyCap(address(usd), type(uint256).max);
        assertEq(lim.dailyCap(address(acct), address(usd)), CAP, "the account's cap is untouched");
        assertEq(lim.dailyCap(agentKey, address(usd)), type(uint256).max, "keyed by msg.sender: the agent's own EOA");
        _expectAgentFundReverts("a", CAP + 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, 0, CAP + 1, CAP));
    }

    function test_agent_calling_fund_directly_spends_only_its_own_eoa_money() public {
        // The limiter pulls from msg.sender, so an agent key calling it directly cannot touch the account's balance.
        vm.prank(agentKey);
        lim.setDailyCap(address(usd), type(uint256).max);
        vm.prank(agentKey);
        vm.expectRevert(bytes("allow"));
        lim.fund("direct", address(usd), 1e6, WORKER, verifier, uint64(block.timestamp + 1 days));
        assertEq(usd.balanceOf(address(acct)), 1_000e6);
    }

    function test_agent_cannot_approve_a_spender_or_move_tokens_directly() public {
        bytes4 sel = MockToken.approve.selector;
        vm.prank(agentKey);
        vm.expectRevert(abi.encodeWithSelector(MockGovernedAccount.NotPermitted.selector, agentKey, address(usd), sel));
        acct.execute(address(usd), abi.encodeCall(MockToken.approve, (agentKey, type(uint256).max)));
        sel = MockToken.transfer.selector;
        vm.prank(agentKey);
        vm.expectRevert(abi.encodeWithSelector(MockGovernedAccount.NotPermitted.selector, agentKey, address(usd), sel));
        acct.execute(address(usd), abi.encodeCall(MockToken.transfer, (agentKey, 1)));
    }

    /// Why the agent role is NOT given token.approve: an allowlist names the token contract, not the spender, so an
    /// agent permitted approve could name its own key as spender and drain the account past any cap.
    function test_an_agent_permitted_approve_could_bypass_the_cap() public {
        vm.prank(ownerKey);
        acct.permit(agentKey, address(usd), MockToken.approve.selector);
        vm.prank(agentKey);
        acct.execute(address(usd), abi.encodeCall(MockToken.approve, (agentKey, type(uint256).max)));
        vm.prank(agentKey);
        usd.transferFrom(address(acct), agentKey, 1_000e6);
        assertEq(usd.balanceOf(agentKey), 1_000e6, "the drain the policy forbids");
    }

    // ------------------------------------------------------------------ refunds

    function test_refund_is_forwarded_to_the_account_once_and_does_not_restore_the_cap() public {
        bytes32 id = _agentFund("t1", 30e6);
        vm.warp(block.timestamp + 1 days + 1);
        esc.refundExpired(id);
        assertEq(usd.balanceOf(address(lim)), 30e6);
        vm.prank(makeAddr("anyone"));
        lim.claimRefund(id);
        assertEq(usd.balanceOf(address(acct)), 1_000e6);
        assertEq(usd.balanceOf(address(lim)), 0);
        vm.expectRevert(SpendLimiter.AlreadyForwarded.selector);
        lim.claimRefund(id);
    }

    function test_a_rejected_task_refund_returns_to_the_account_and_today_stays_spent() public {
        bytes32 id = _agentFund("t1", CAP);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(verifierPk, esc.rejectDigest(id, keccak256("bad")));
        esc.reject(id, keccak256("bad"), abi.encodePacked(r, s, v));
        lim.claimRefund(id);
        assertEq(usd.balanceOf(address(acct)), 1_000e6);
        assertEq(lim.spentToday(address(acct), address(usd)), CAP);
        _expectAgentFundReverts("t2", 1, abi.encodeWithSelector(SpendLimiter.CapExceeded.selector, CAP, 1, CAP));
    }

    function test_claim_refund_refuses_a_funded_or_released_or_unknown_escrow() public {
        bytes32 id = _agentFund("t1", 10e6);
        vm.expectRevert(SpendLimiter.NotRefunded.selector);
        lim.claimRefund(id);
        esc.release(id, keccak256("r"), 90, _sign(esc.releaseDigest(id, keccak256("r"), 90)));
        vm.expectRevert(SpendLimiter.NotRefunded.selector);
        lim.claimRefund(id);
        vm.expectRevert(SpendLimiter.UnknownEscrow.selector);
        lim.claimRefund(keccak256("nope"));
    }

    function test_two_accounts_with_the_same_task_id_do_not_collide() public {
        MockGovernedAccount acct2 = new MockGovernedAccount(ownerKey);
        usd.mint(address(acct2), 100e6);
        vm.startPrank(ownerKey);
        acct2.permit(ownerKey, address(lim), SpendLimiter.setDailyCap.selector);
        acct2.permit(ownerKey, address(usd), MockToken.approve.selector);
        acct2.permit(agentKey, address(lim), SpendLimiter.fund.selector);
        acct2.execute(address(lim), abi.encodeCall(SpendLimiter.setDailyCap, (address(usd), CAP)));
        acct2.execute(address(usd), abi.encodeCall(MockToken.approve, (address(lim), type(uint256).max)));
        vm.stopPrank();
        bytes32 a = _agentFund("same", 5e6);
        vm.prank(agentKey);
        bytes32 b = abi.decode(
            acct2.execute(
                address(lim),
                abi.encodeCall(SpendLimiter.fund, ("same", address(usd), 5e6, WORKER, verifier, uint64(block.timestamp + 1 days)))
            ),
            (bytes32)
        );
        assertTrue(a != b);
        assertEq(lim.accountOf(a), address(acct));
        assertEq(lim.accountOf(b), address(acct2));
    }

    function test_constructor_refuses_a_zero_escrow() public {
        vm.expectRevert(SpendLimiter.ZeroAddress.selector);
        new SpendLimiter(address(0));
    }
}
