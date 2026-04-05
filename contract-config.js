window.AG_CONTRACT_CONFIG = {
  enabled: false,
  chainIdHex: "0xaa36a7",
  contractAddress: "",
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
