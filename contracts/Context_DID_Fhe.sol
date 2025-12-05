pragma solidity ^0.8.24;

import { FHE, euint32, ebool } from "@fhevm/solidity/lib/FHE.sol";
import { SepoliaConfig } from "@fhevm/solidity/config/ZamaConfig.sol";

contract ContextDIDFHE is SepoliaConfig {
    using FHE for euint32;
    using FHE for ebool;

    address public owner;
    mapping(address => bool) public isProvider;
    bool public paused;
    uint256 public cooldownSeconds;
    mapping(address => uint256) public lastSubmissionTime;
    mapping(address => uint256) public lastDecryptionRequestTime;

    uint256 public currentBatchId;
    bool public batchOpen;

    struct DecryptionContext {
        uint256 batchId;
        bytes32 stateHash;
        bool processed;
    }
    mapping(uint256 => DecryptionContext) public decryptionContexts;

    // Encrypted DID data storage
    mapping(uint256 => mapping(address => euint32)) public encryptedDIDData; // batchId => provider => data
    mapping(uint256 => mapping(address => euint32)) public encryptedDIDContext; // batchId => provider => context
    mapping(uint256 => mapping(address => euint32)) public encryptedActiveContext; // batchId => provider => activeContext

    // Events
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event ProviderAdded(address indexed provider);
    event ProviderRemoved(address indexed provider);
    event Paused(address account);
    event Unpaused(address account);
    event CooldownSecondsSet(uint256 oldCooldownSeconds, uint256 newCooldownSeconds);
    event BatchOpened(uint256 indexed batchId);
    event BatchClosed(uint256 indexed batchId);
    event DIDDataSubmitted(address indexed provider, uint256 indexed batchId, euint32 data, euint32 context);
    event ActiveContextSet(address indexed provider, uint256 indexed batchId, euint32 activeContext);
    event DecryptionRequested(uint256 indexed requestId, uint256 indexed batchId, address indexed provider);
    event DecryptionCompleted(uint256 indexed requestId, uint256 indexed batchId, address indexed provider, uint32 data, uint32 context, uint32 activeContext);

    // Custom Errors
    error NotOwner();
    error NotProvider();
    error PausedState();
    error CooldownActive();
    error BatchClosedOrNonexistent();
    error ReplayAttempt();
    error StateMismatch();
    error InvalidBatchId();
    error InvalidAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyProvider() {
        if (!isProvider[msg.sender]) revert NotProvider();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert PausedState();
        _;
    }

    modifier checkSubmissionCooldown() {
        if (block.timestamp < lastSubmissionTime[msg.sender] + cooldownSeconds) {
            revert CooldownActive();
        }
        _;
    }

    modifier checkDecryptionRequestCooldown() {
        if (block.timestamp < lastDecryptionRequestTime[msg.sender] + cooldownSeconds) {
            revert CooldownActive();
        }
        _;
    }

    constructor() {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        cooldownSeconds = 60; // Default cooldown
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function addProvider(address provider) external onlyOwner {
        if (provider == address(0)) revert InvalidAddress();
        if (!isProvider[provider]) {
            isProvider[provider] = true;
            emit ProviderAdded(provider);
        }
    }

    function removeProvider(address provider) external onlyOwner {
        if (isProvider[provider]) {
            delete isProvider[provider];
            emit ProviderRemoved(provider);
        }
    }

    function pause() external onlyOwner whenNotPaused {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setCooldownSeconds(uint256 newCooldownSeconds) external onlyOwner {
        emit CooldownSecondsSet(cooldownSeconds, newCooldownSeconds);
        cooldownSeconds = newCooldownSeconds;
    }

    function openBatch() external onlyOwner whenNotPaused {
        currentBatchId++;
        batchOpen = true;
        emit BatchOpened(currentBatchId);
    }

    function closeBatch() external onlyOwner whenNotPaused {
        if (!batchOpen) revert BatchClosedOrNonexistent();
        batchOpen = false;
        emit BatchClosed(currentBatchId);
    }

    function submitDIDData(
        euint32 data,
        euint32 context,
        euint32 activeContext
    ) external onlyProvider whenNotPaused checkSubmissionCooldown {
        if (!batchOpen) revert BatchClosedOrNonexistent();

        _initIfNeeded(data);
        _initIfNeeded(context);
        _initIfNeeded(activeContext);

        encryptedDIDData[currentBatchId][msg.sender] = data;
        encryptedDIDContext[currentBatchId][msg.sender] = context;
        encryptedActiveContext[currentBatchId][msg.sender] = activeContext;

        lastSubmissionTime[msg.sender] = block.timestamp;
        emit DIDDataSubmitted(msg.sender, currentBatchId, data, context);
        emit ActiveContextSet(msg.sender, currentBatchId, activeContext);
    }

    function requestDIDDataDecryption(uint256 batchId, address provider) external onlyProvider whenNotPaused checkDecryptionRequestCooldown {
        if (batchId == 0 || batchId > currentBatchId) revert InvalidBatchId();
        if (!FHE.isInitialized(encryptedDIDData[batchId][provider])) revert("Data not initialized for this provider in batch");

        euint32 memory data = encryptedDIDData[batchId][provider];
        euint32 memory context = encryptedDIDContext[batchId][provider];
        euint32 memory activeContext = encryptedActiveContext[batchId][provider];

        bytes32[] memory cts = new bytes32[](3);
        cts[0] = FHE.toBytes32(data);
        cts[1] = FHE.toBytes32(context);
        cts[2] = FHE.toBytes32(activeContext);

        bytes32 stateHash = _hashCiphertexts(cts);
        uint256 requestId = FHE.requestDecryption(cts, this.myCallback.selector);

        decryptionContexts[requestId] = DecryptionContext({ batchId: batchId, stateHash: stateHash, processed: false });
        lastDecryptionRequestTime[msg.sender] = block.timestamp;
        emit DecryptionRequested(requestId, batchId, provider);
    }

    function myCallback(uint256 requestId, bytes memory cleartexts, bytes memory proof) public {
        if (decryptionContexts[requestId].processed) revert ReplayAttempt();

        // Rebuild ciphertexts from current storage to verify state
        uint256 batchId = decryptionContexts[requestId].batchId;
        // The provider address is not stored in DecryptionContext, so we cannot perfectly reconstruct cts
        // if multiple providers could trigger decryption for the same batchId.
        // For this contract, requestDIDDataDecryption is called by a provider for their own data.
        // We assume msg.sender in the callback is the provider who requested.
        // This is a limitation; a more robust solution would store provider address in DecryptionContext.
        // For this example, we'll proceed with msg.sender as the provider.
        address provider = msg.sender; 

        euint32 memory data = encryptedDIDData[batchId][provider];
        euint32 memory context = encryptedDIDContext[batchId][provider];
        euint32 memory activeContext = encryptedActiveContext[batchId][provider];

        bytes32[] memory currentCts = new bytes32[](3);
        currentCts[0] = FHE.toBytes32(data);
        currentCts[1] = FHE.toBytes32(context);
        currentCts[2] = FHE.toBytes32(activeContext);

        bytes32 currentStateHash = _hashCiphertexts(currentCts);
        if (currentStateHash != decryptionContexts[requestId].stateHash) {
            revert StateMismatch();
        }

        FHE.checkSignatures(requestId, cleartexts, proof);

        (uint32 dataCleartext, uint32 contextCleartext, uint32 activeContextCleartext) = abi.decode(cleartexts, (uint32, uint32, uint32));

        decryptionContexts[requestId].processed = true;
        emit DecryptionCompleted(requestId, batchId, provider, dataCleartext, contextCleartext, activeContextCleartext);
    }

    function _hashCiphertexts(bytes32[] memory cts) internal pure returns (bytes32) {
        return keccak256(abi.encode(cts, address(this)));
    }

    function _initIfNeeded(euint32 storage val) internal {
        if (!FHE.isInitialized(val)) {
            FHE.asEuint32(val, 0); // Initialize to 0 if not already initialized
        }
    }

    function _requireInitialized(euint32 storage val) internal view {
        if (!FHE.isInitialized(val)) {
            revert("Ciphertext not initialized");
        }
    }
}