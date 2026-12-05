// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Like {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
}

interface IProofPayEscrowLike {
    function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        external
        returns (bytes32 escrowId);

    function tasks(bytes32 escrowId)
        external
        view
        returns (
            address requester,
            address token,
            uint256 amount,
            uint256 agentId,
            address verifier,
            uint64 deadline,
            uint8 status
        );
}

/// @title SpendLimiter
/// @notice A per-account, per-token daily spending cap in front of ProofPayEscrow, for governed smart accounts
///         (Bloxchain BasicAccount). It holds no keys and no standing balance: `fund` pulls exactly the amount from the
///         calling account and locks it in the escrow in the same call, with this contract as the escrow's requester.
///
///         The cap is keyed by msg.sender. The account sets its own cap through a governed call that its policy
///         permits to the OWNER role only; the agent role is allowlisted for `token.approve -> SpendLimiter` and
///         `SpendLimiter.fund` and nothing else, so an agent key can spend up to the cap but never raise it.
///         A cap of 0 allows nothing. A day is block.timestamp / 1 days (UTC). A refund does not restore the cap.
contract SpendLimiter {
    uint8 private constant ESCROW_REFUNDED = 3; // ProofPayEscrow.Status { None, Funded, Released, Refunded }

    IProofPayEscrowLike public immutable escrow;

    mapping(address account => mapping(address token => uint256)) public dailyCap;
    mapping(address account => mapping(address token => mapping(uint256 day => uint256))) public spentOn;
    mapping(bytes32 escrowId => address account) public accountOf;
    mapping(bytes32 escrowId => bool) public refundForwarded;

    event CapSet(address indexed account, address indexed token, uint256 cap);
    event Spent(
        address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, address token, uint256 amount, uint256 day
    );
    event RefundForwarded(address indexed account, bytes32 indexed escrowId, uint256 amount);

    error CapExceeded(uint256 spent, uint256 amount, uint256 cap);
    error UnknownEscrow();
    error NotRefunded();
    error AlreadyForwarded();
    error TransferFailed();
    error ZeroAddress();

    constructor(address escrow_) {
        if (escrow_ == address(0)) revert ZeroAddress();
        escrow = IProofPayEscrowLike(escrow_);
    }

    /// @notice Set the caller's daily cap for `token`. The caller is the governed account itself.
    function setDailyCap(address token, uint256 cap) external {
        if (token == address(0)) revert ZeroAddress();
        dailyCap[msg.sender][token] = cap;
        emit CapSet(msg.sender, token, cap);
    }

    /// @notice Lock `amount` of `token` from the calling account in ProofPayEscrow for `agentId`, within today's cap.
    ///         Requires the account's prior approve of this contract for at least `amount`.
    /// @param taskId the account's own name for the work; the escrow sees keccak256(abi.encode(account, taskId)).
    function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        external
        returns (bytes32 escrowId)
    {
        address account = msg.sender;
        uint256 day = block.timestamp / 1 days;
        uint256 spent = spentOn[account][token][day];
        uint256 cap = dailyCap[account][token];
        if (amount > cap || spent > cap - amount) revert CapExceeded(spent, amount, cap);
        spentOn[account][token][day] = spent + amount;

        if (!IERC20Like(token).transferFrom(account, address(this), amount)) revert TransferFailed();
        if (!IERC20Like(token).approve(address(escrow), amount)) revert TransferFailed();
        escrowId = escrow.fund(innerTaskId(account, taskId), token, amount, agentId, verifier, deadline);
        accountOf[escrowId] = account;
        emit Spent(account, escrowId, agentId, token, amount, day);
    }

    /// @notice Forward a refunded escrow's amount back to the account that funded it. Anyone may call, once.
    function claimRefund(bytes32 escrowId) external {
        address account = accountOf[escrowId];
        if (account == address(0)) revert UnknownEscrow();
        if (refundForwarded[escrowId]) revert AlreadyForwarded();
        (,address token, uint256 amount,,,, uint8 status) = escrow.tasks(escrowId);
        if (status != ESCROW_REFUNDED) revert NotRefunded();
        refundForwarded[escrowId] = true;
        if (!IERC20Like(token).transfer(account, amount)) revert TransferFailed();
        emit RefundForwarded(account, escrowId, amount);
    }

    // ------------------------------------------------------------------ views

    /// @notice What `account` has spent of `token` today (UTC day).
    function spentToday(address account, address token) external view returns (uint256) {
        return spentOn[account][token][block.timestamp / 1 days];
    }

    /// @notice What `account` may still spend of `token` today.
    function remainingToday(address account, address token) external view returns (uint256) {
        uint256 cap = dailyCap[account][token];
        uint256 spent = spentOn[account][token][block.timestamp / 1 days];
        return spent >= cap ? 0 : cap - spent;
    }

    /// @notice The task id the escrow sees for an account's `taskId`.
    function innerTaskId(address account, bytes32 taskId) public pure returns (bytes32) {
        return keccak256(abi.encode(account, taskId));
    }

    /// @notice The escrow id an account's `taskId` maps to (the escrow keys by requester = this contract).
    function escrowIdFor(address account, bytes32 taskId) external view returns (bytes32) {
        return keccak256(abi.encode(address(this), innerTaskId(account, taskId)));
    }
}
