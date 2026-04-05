// Copy this file to contract-config.js and set real values.
window.AG_CONTRACT_CONFIG = {
  enabled: true,
  chainIdHex: "0xaa36a7",
  contractAddress: "0xYourGameContractAddress",
  tokenSymbol: "AG",
  tokenDecimals: 18,
  abi: [
    "function pendingRewards(address user) view returns (uint256)",
    "function claimRewards()"
  ],
  methods: {
    pending: "pendingRewards",
    claim: "claimRewards"
  }
};
