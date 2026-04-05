const CLIENT_STORAGE_KEY = "aggame.client.v2";
const SESSION_ID_KEY = "aggame.session.id.v1";
const PENDING_REF_KEY = "aggame.pending.ref.v1";
const AG_TO_USD = 0.045;
const BOOST_DURATION_MS = 12000;
const TICK_MS = 1000;
const EARN_FLUSH_INTERVAL_MS = 5000;
const LIVE_POLL_INTERVAL_MS = 4000;
const SESSION_PING_INTERVAL_MS = 10000;
const MIN_EARN_FLUSH = 0.01;
const API_BASE = window.AG_API_BASE || (window.location.protocol === "file:" ? "http://localhost:3000" : "");

const CHAIN_NAMES = {
  "0x1": "Ethereum Mainnet",
  "0xaa36a7": "Ethereum Sepolia",
  "0x89": "Polygon",
  "0x13881": "Polygon Mumbai",
  "0xa4b1": "Arbitrum One",
  "0x2105": "Base",
  "0x38": "BNB Smart Chain"
};

const state = {
  sessionId: getOrCreateSessionId(),
  account: null,
  chainId: null,
  balanceEth: 0,
  isPlaying: false,
  totalEarnedAg: 0,
  sessionEarnedAg: 0,
  referralCode: createReferralCode(),
  referredByCode: null,
  incomingReferralCode: null,
  totalReferrals: 0,
  referralBonusAg: 0,
  pendingClaimAg: 0,
  lastClaimId: null,
  boostUntil: 0,
  earnBufferAg: 0,
  lastFlushMs: 0,
  syncInFlight: false,
  serverAvailable: false,
  apiErrorShown: false,
  onchainPendingAg: 0,
  onchainBusy: false,
  contractStatusText: "Disabled",
  onlinePlayers: randomInt(240, 500),
  globalPayoutAg: 25000 + Math.random() * 12000,
  activity: [],
  walletListenersAttached: false,
  walletPollTimer: null
};

const els = {
  connectWalletBtn: document.getElementById("connectWalletBtn"),
  refreshWalletBtn: document.getElementById("refreshWalletBtn"),
  startGameBtn: document.getElementById("startGameBtn"),
  pauseGameBtn: document.getElementById("pauseGameBtn"),
  tapBoostBtn: document.getElementById("tapBoostBtn"),
  walletDot: document.getElementById("walletDot"),
  walletStatusText: document.getElementById("walletStatusText"),
  walletAddress: document.getElementById("walletAddress"),
  walletChain: document.getElementById("walletChain"),
  walletBalance: document.getElementById("walletBalance"),
  gameStatus: document.getElementById("gameStatus"),
  currentRate: document.getElementById("currentRate"),
  totalEarned: document.getElementById("totalEarned"),
  sessionEarned: document.getElementById("sessionEarned"),
  usdEarned: document.getElementById("usdEarned"),
  boostLabel: document.getElementById("boostLabel"),
  boostMeter: document.getElementById("boostMeter"),
  referralCode: document.getElementById("referralCode"),
  referredBy: document.getElementById("referredBy"),
  totalReferrals: document.getElementById("totalReferrals"),
  referralBonus: document.getElementById("referralBonus"),
  referralLink: document.getElementById("referralLink"),
  copyReferralBtn: document.getElementById("copyReferralBtn"),
  backendPending: document.getElementById("backendPending"),
  onchainPending: document.getElementById("onchainPending"),
  claimTicketId: document.getElementById("claimTicketId"),
  contractStatus: document.getElementById("contractStatus"),
  requestCashoutBtn: document.getElementById("requestCashoutBtn"),
  claimOnchainBtn: document.getElementById("claimOnchainBtn"),
  refreshOnchainBtn: document.getElementById("refreshOnchainBtn"),
  claimStatus: document.getElementById("claimStatus"),
  activityFeed: document.getElementById("activityFeed"),
  onlinePlayers: document.getElementById("onlinePlayers"),
  globalPayout: document.getElementById("globalPayout")
};

init();

function init() {
  loadClientState();
  readIncomingReferralFromUrl();
  bindEvents();
  setupWalletProviderListeners();

  setInterval(() => { void tick(); }, TICK_MS);
  setInterval(() => { void pollLiveStats(); }, LIVE_POLL_INTERVAL_MS);
  setInterval(() => { void pingSession(); }, SESSION_PING_INTERVAL_MS);

  void pingSession();
  void pollLiveStats();

  if (window.ethereum) {
    addActivity("Wallet provider detected. Connect to enable backend and on-chain features.", "info");
    void tryRestoreWalletSession();
  } else {
    addActivity("No browser wallet detected. Install MetaMask to use payout features.", "warn");
  }

  render();
}

function bindEvents() {
  els.connectWalletBtn.addEventListener("click", () => { void connectWallet(); });
  els.refreshWalletBtn.addEventListener("click", () => { void refreshWalletData(true); });
  els.startGameBtn.addEventListener("click", startGame);
  els.pauseGameBtn.addEventListener("click", pauseGame);
  els.tapBoostBtn.addEventListener("click", activateBoost);

  els.copyReferralBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(buildReferralLink());
      addActivity("Referral link copied.", "success");
    } catch {
      addActivity("Clipboard blocked. Copy manually.", "warn");
    }
  });

  els.requestCashoutBtn.addEventListener("click", () => { void requestCashout(); });
  els.claimOnchainBtn.addEventListener("click", () => { void claimOnchain(); });
  els.refreshOnchainBtn.addEventListener("click", () => { void refreshOnchainPending(); });
}

function setupWalletProviderListeners() {
  if (!window.ethereum || state.walletListenersAttached) {
    return;
  }

  window.ethereum.on("accountsChanged", (accounts) => {
    const nextAccount = accounts && accounts.length ? accounts[0] : null;

    if (!nextAccount) {
      state.account = null;
      state.balanceEth = 0;
      state.isPlaying = false;
      state.onchainPendingAg = 0;
      addActivity("Wallet disconnected.", "warn");
      render();
      saveClientState();
      return;
    }

    state.account = nextAccount;
    addActivity(`Account switched to ${shortAddress(nextAccount)}.`, "info");
    void refreshWalletData(false);
    void syncUserWithServer();
    void refreshOnchainPending();
  });

  window.ethereum.on("chainChanged", (chainId) => {
    state.chainId = chainId;
    addActivity(`Network changed to ${chainName(chainId)}.`, "info");
    void refreshWalletData(false);
    void refreshOnchainPending();
  });

  state.walletListenersAttached = true;
}

async function tryRestoreWalletSession() {
  if (!window.ethereum) {
    return;
  }

  try {
    const accounts = await window.ethereum.request({ method: "eth_accounts" });

    if (!accounts || !accounts.length) {
      return;
    }

    state.account = accounts[0];
    state.chainId = await window.ethereum.request({ method: "eth_chainId" });
    await refreshBalance();
    startWalletPolling();
    await syncUserWithServer();
    await refreshOnchainPending();
    addActivity(`Wallet restored for ${shortAddress(state.account)}.`, "success");
    render();
  } catch {
    addActivity("Could not restore wallet session.", "warn");
  }
}

async function connectWallet() {
  if (!window.ethereum) {
    addActivity("MetaMask (or another EVM wallet) is required.", "error");
    return;
  }

  try {
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });

    if (!accounts || !accounts.length) {
      addActivity("Wallet connection returned no account.", "warn");
      return;
    }

    state.account = accounts[0];
    state.chainId = await window.ethereum.request({ method: "eth_chainId" });
    await refreshBalance();
    startWalletPolling();
    await syncUserWithServer();
    await refreshOnchainPending();
    addActivity(`Wallet connected: ${shortAddress(state.account)}.`, "success");
    render();
    saveClientState();
  } catch (error) {
    const message = error && error.code === 4001 ? "Wallet connection rejected." : "Wallet connection failed.";
    addActivity(message, "error");
  }
}

async function refreshWalletData(showFeedback) {
  if (!state.account) {
    if (showFeedback) {
      addActivity("Connect wallet first.", "warn");
    }
    return;
  }

  try {
    state.chainId = await window.ethereum.request({ method: "eth_chainId" });
    await refreshBalance();

    if (showFeedback) {
      addActivity("Wallet data refreshed.", "success");
    }

    render();
    saveClientState();
  } catch {
    addActivity("Wallet refresh failed.", "error");
  }
}

async function refreshBalance() {
  if (!state.account || !window.ethereum) {
    state.balanceEth = 0;
    return;
  }

  const balanceHex = await window.ethereum.request({ method: "eth_getBalance", params: [state.account, "latest"] });
  state.balanceEth = Number(BigInt(balanceHex)) / 1e18;
}

function startWalletPolling() {
  if (state.walletPollTimer) {
    clearInterval(state.walletPollTimer);
  }

  state.walletPollTimer = setInterval(() => { void refreshWalletData(false); }, 15000);
}
function startGame() {
  if (!state.account) {
    addActivity("Connect wallet to unlock earning mode.", "warn");
    return;
  }

  if (state.isPlaying) {
    addActivity("Game is already active.", "info");
    return;
  }

  state.isPlaying = true;
  addActivity("Game started. Earnings are tracked in real time.", "success");
  render();
}

function pauseGame() {
  if (!state.isPlaying) {
    addActivity("Game is already paused.", "info");
    return;
  }

  state.isPlaying = false;
  addActivity("Game paused.", "warn");
  render();
}

function activateBoost() {
  if (!state.account) {
    addActivity("Connect wallet before boost.", "warn");
    return;
  }

  if (!state.isPlaying) {
    addActivity("Start game first.", "warn");
    return;
  }

  state.boostUntil = Math.max(state.boostUntil, Date.now()) + BOOST_DURATION_MS;
  addActivity("Boost active: 2.5x speed.", "success");
  render();
}

async function tick() {
  if (state.isPlaying && state.account) {
    const earned = currentEarnRate();
    state.totalEarnedAg = roundAg(state.totalEarnedAg + earned);
    state.sessionEarnedAg = roundAg(state.sessionEarnedAg + earned);
    state.earnBufferAg = roundAg(state.earnBufferAg + earned);

    const now = Date.now();

    if (!state.syncInFlight && state.earnBufferAg >= MIN_EARN_FLUSH && now - state.lastFlushMs >= EARN_FLUSH_INTERVAL_MS) {
      state.lastFlushMs = now;
      void flushEarnBuffer();
    }
  }

  if (!state.serverAvailable) {
    mutateFallbackLiveStats();
  }

  if (Math.random() < 0.2) {
    emitRandomGlobalActivity();
  }

  render();
  saveClientState();
}

function mutateFallbackLiveStats() {
  state.onlinePlayers += randomInt(-2, 4);
  state.onlinePlayers = Math.max(200, Math.min(980, state.onlinePlayers));
  state.globalPayoutAg = roundAg(state.globalPayoutAg + 8 + Math.random() * 20);
}

function currentEarnRate() {
  let rate = 0.2;

  if (state.account) {
    rate += 0.08;
  }

  if (state.totalReferrals > 0) {
    rate += Math.min(0.2, state.totalReferrals * 0.02);
  }

  if (Date.now() < state.boostUntil) {
    rate *= 2.5;
  }

  return roundAg(rate);
}

async function flushEarnBuffer() {
  if (!state.account || state.syncInFlight) {
    return;
  }

  const amount = roundAg(state.earnBufferAg);

  if (amount < MIN_EARN_FLUSH) {
    return;
  }

  state.syncInFlight = true;

  try {
    const payload = await apiRequest("/api/game/earn", {
      method: "POST",
      body: { wallet: state.account, earnedAg: amount }
    });

    state.earnBufferAg = roundAg(Math.max(0, state.earnBufferAg - amount));
    applyUserPayload(payload.user);
    applyLivePayload(payload.live);

    if (payload.inviterShareAg > 0) {
      addActivity(`Referral upstream bonus: ${formatAg(payload.inviterShareAg)} AG.`, "info");
    }

    state.serverAvailable = true;
    state.apiErrorShown = false;
  } catch {
    state.serverAvailable = false;

    if (!state.apiErrorShown) {
      addActivity("Backend sync failed. Run `node server.js`.", "warn");
      state.apiErrorShown = true;
    }
  } finally {
    state.syncInFlight = false;
  }
}

async function syncUserWithServer() {
  if (!state.account) {
    return;
  }

  try {
    const payload = await apiRequest("/api/user/sync", {
      method: "POST",
      body: {
        wallet: state.account,
        referredByCode: state.incomingReferralCode,
        sessionId: state.sessionId
      }
    });

    state.sessionId = payload.sessionId || state.sessionId;
    applyUserPayload(payload.user);
    applyLivePayload(payload.live);
    state.serverAvailable = true;
    state.apiErrorShown = false;

    if (payload.referralApplied && state.incomingReferralCode) {
      addActivity(`Referral linked: ${state.incomingReferralCode}.`, "success");
      clearPendingReferralCode();
    }

    saveClientState();
    render();
  } catch {
    state.serverAvailable = false;

    if (!state.apiErrorShown) {
      addActivity("Could not sync with backend. Start `node server.js`.", "warn");
      state.apiErrorShown = true;
    }
  }
}

async function pollLiveStats() {
  try {
    const payload = await apiRequest("/api/stats/live", { method: "GET" });
    applyLivePayload(payload);
    state.serverAvailable = true;
    state.apiErrorShown = false;
    render();
  } catch {
    state.serverAvailable = false;
  }
}

async function pingSession() {
  try {
    const payload = await apiRequest("/api/session/ping", {
      method: "POST",
      body: {
        sessionId: state.sessionId,
        wallet: state.account
      }
    });

    state.sessionId = payload.sessionId || state.sessionId;

    if (payload.onlinePlayers) {
      state.onlinePlayers = Number(payload.onlinePlayers);
    }
  } catch {
    // No-op.
  }
}

async function requestCashout() {
  if (!state.account) {
    addActivity("Connect wallet first.", "warn");
    return;
  }

  try {
    const payload = await apiRequest("/api/rewards/claim", {
      method: "POST",
      body: { wallet: state.account }
    });

    applyUserPayload(payload.user);
    addActivity(`Cashout ticket: ${payload.claimTicket.id.slice(0, 8)} (${formatAg(payload.claimTicket.amountAg)} AG).`, "success");
    els.claimStatus.textContent = `Cashout queued: ${payload.claimTicket.id}`;
    render();
  } catch (error) {
    const message = error.message === "no_pending_rewards" ? "No backend pending rewards yet." : "Cashout request failed.";
    addActivity(message, "warn");
    els.claimStatus.textContent = message;
  }
}

async function apiRequest(path, options) {
  const method = options && options.method ? options.method : "GET";
  const body = options && options.body ? options.body : null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    let payload = {};

    try {
      payload = await response.json();
    } catch {
      // no-op
    }

    if (!response.ok || payload.ok === false) {
      const err = new Error(payload.error || `HTTP_${response.status}`);
      err.payload = payload;
      throw err;
    }

    return payload;
  } finally {
    clearTimeout(timeout);
  }
}
async function refreshOnchainPending() {
  if (!state.account) {
    state.onchainPendingAg = 0;
    updateContractStatusText();
    render();
    return;
  }

  try {
    const contract = await getConfiguredContract(false);
    const config = getContractConfig();
    const pendingMethod = config.methods && config.methods.pending ? config.methods.pending : "pendingRewards";

    if (typeof contract[pendingMethod] !== "function") {
      throw new Error(`Missing method: ${pendingMethod}`);
    }

    const rawValue = await contract[pendingMethod](state.account);
    state.onchainPendingAg = Number(window.ethers.formatUnits(rawValue, Number(config.tokenDecimals || 18)));
    updateContractStatusText("Enabled");
    render();
  } catch (error) {
    state.onchainPendingAg = 0;
    updateContractStatusText(error.message || "Disabled");
    render();
  }
}

async function claimOnchain() {
  if (!state.account) {
    addActivity("Connect wallet before claiming on-chain.", "warn");
    return;
  }

  if (state.onchainBusy) {
    return;
  }

  try {
    state.onchainBusy = true;
    els.claimStatus.textContent = "Submitting on-chain claim transaction...";

    const contract = await getConfiguredContract(true);
    const config = getContractConfig();
    const claimMethod = config.methods && config.methods.claim ? config.methods.claim : "claimRewards";

    if (typeof contract[claimMethod] !== "function") {
      throw new Error(`Missing method: ${claimMethod}`);
    }

    const tx = await contract[claimMethod]();
    addActivity(`Claim tx sent: ${shortHash(tx.hash)}.`, "info");
    els.claimStatus.textContent = `Claim tx submitted: ${tx.hash}`;

    await tx.wait();

    addActivity("On-chain claim confirmed.", "success");
    els.claimStatus.textContent = "On-chain claim confirmed.";
    await refreshOnchainPending();
  } catch (error) {
    const message = normalizeChainError(error);
    addActivity(message, "error");
    els.claimStatus.textContent = message;
  } finally {
    state.onchainBusy = false;
    render();
  }
}

async function getConfiguredContract(useSigner) {
  const config = getContractConfig();

  if (!config.enabled) {
    throw new Error("Contract mode disabled in contract-config.js");
  }

  if (!config.contractAddress) {
    throw new Error("Set contract address in contract-config.js");
  }

  if (!window.ethereum) {
    throw new Error("Wallet provider unavailable");
  }

  if (!window.ethers) {
    throw new Error("Ethers library not loaded");
  }

  const chainId = await window.ethereum.request({ method: "eth_chainId" });

  if (config.chainIdHex && chainId.toLowerCase() !== config.chainIdHex.toLowerCase()) {
    throw new Error(`Switch to ${chainName(config.chainIdHex)} before claiming.`);
  }

  const provider = new window.ethers.BrowserProvider(window.ethereum);
  const runner = useSigner ? await provider.getSigner() : provider;
  return new window.ethers.Contract(config.contractAddress, config.abi || [], runner);
}

function getContractConfig() {
  const fallback = {
    enabled: false,
    chainIdHex: "",
    contractAddress: "",
    tokenSymbol: "AG",
    tokenDecimals: 18,
    abi: [],
    methods: {
      pending: "pendingRewards",
      claim: "claimRewards"
    }
  };

  if (!window.AG_CONTRACT_CONFIG || typeof window.AG_CONTRACT_CONFIG !== "object") {
    return fallback;
  }

  return {
    ...fallback,
    ...window.AG_CONTRACT_CONFIG,
    methods: {
      ...fallback.methods,
      ...(window.AG_CONTRACT_CONFIG.methods || {})
    }
  };
}

function updateContractStatusText(reasonText) {
  const config = getContractConfig();

  if (!config.enabled) {
    state.contractStatusText = "Disabled";
    return;
  }

  if (reasonText && reasonText !== "Enabled") {
    state.contractStatusText = reasonText;
    return;
  }

  if (!state.account) {
    state.contractStatusText = "Connect wallet";
    return;
  }

  if (config.chainIdHex && state.chainId && state.chainId.toLowerCase() !== config.chainIdHex.toLowerCase()) {
    state.contractStatusText = `Switch to ${chainName(config.chainIdHex)}`;
    return;
  }

  state.contractStatusText = "Enabled";
}

function render() {
  const online = Boolean(state.account);
  const boostRemaining = Math.max(0, state.boostUntil - Date.now());
  const boostPercent = Math.max(0, Math.min(100, (boostRemaining / BOOST_DURATION_MS) * 100));
  const rate = state.isPlaying ? currentEarnRate() : 0;

  updateContractStatusText();

  els.walletDot.classList.toggle("online", online);
  els.walletDot.classList.toggle("offline", !online);
  els.walletStatusText.textContent = online ? "Online" : "Offline";

  els.connectWalletBtn.textContent = online ? "Wallet Connected" : "Connect Wallet";
  els.refreshWalletBtn.disabled = !online;

  els.walletAddress.textContent = online ? shortAddress(state.account) : "Not connected";
  els.walletChain.textContent = online ? chainName(state.chainId) : "-";
  els.walletBalance.textContent = `${formatNumber(state.balanceEth, 4)} ETH`;

  els.currentRate.textContent = `${formatAg(rate)} AG/s`;
  els.totalEarned.textContent = `${formatAg(state.totalEarnedAg)} AG`;
  els.sessionEarned.textContent = `${formatAg(state.sessionEarnedAg)} AG`;
  els.usdEarned.textContent = `$${formatCurrency(state.totalEarnedAg * AG_TO_USD)}`;

  els.gameStatus.textContent = state.isPlaying
    ? `Live mode active. Earning ${formatAg(rate)} AG per second.`
    : (online ? "Game paused. Press Start Playing to resume." : "Game paused. Connect wallet to activate earning mode.");

  els.boostLabel.textContent = boostRemaining > 0 ? `${Math.ceil(boostRemaining / 1000)}s left` : "Ready";
  els.boostMeter.style.width = `${boostPercent}%`;

  els.referralCode.textContent = state.referralCode;
  els.referredBy.textContent = state.referredByCode || state.incomingReferralCode || "None";
  els.totalReferrals.textContent = String(state.totalReferrals);
  els.referralBonus.textContent = `${formatAg(state.referralBonusAg)} AG`;
  els.referralLink.value = buildReferralLink();

  els.backendPending.textContent = `${formatAg(state.pendingClaimAg)} AG`;
  els.onchainPending.textContent = `${formatAg(state.onchainPendingAg)} AG`;
  els.claimTicketId.textContent = state.lastClaimId ? shortHash(state.lastClaimId) : "None";
  els.contractStatus.textContent = state.contractStatusText;

  const contractEnabled = getContractConfig().enabled;
  els.requestCashoutBtn.disabled = !online || !state.serverAvailable;
  els.claimOnchainBtn.disabled = !online || !contractEnabled || state.onchainBusy;
  els.refreshOnchainBtn.disabled = !online || !contractEnabled;

  if (!online) {
    els.claimStatus.textContent = "Connect wallet to load payout data.";
  } else if (!state.serverAvailable) {
    els.claimStatus.textContent = "Backend offline. Start `node server.js` for payout tracking.";
  }

  els.onlinePlayers.textContent = formatNumber(state.onlinePlayers, 0);
  els.globalPayout.textContent = `${formatAg(state.globalPayoutAg)} AG`;

  renderActivity();
}

function applyUserPayload(user) {
  if (!user) {
    return;
  }

  state.referralCode = user.referralCode || state.referralCode;
  state.referredByCode = user.referredByCode || null;
  state.totalEarnedAg = Number(user.totalEarnedAg || 0);
  state.sessionEarnedAg = Number(user.sessionEarnedAg || 0);
  state.pendingClaimAg = Number(user.pendingClaimAg || 0);
  state.referralBonusAg = Number(user.referralBonusAg || 0);
  state.totalReferrals = Number(user.totalReferrals || 0);
  state.lastClaimId = user.lastClaimId || null;

  if (state.referredByCode) {
    clearPendingReferralCode();
  }
}

function applyLivePayload(payload) {
  if (!payload) {
    return;
  }

  if (typeof payload.onlinePlayers === "number") {
    state.onlinePlayers = payload.onlinePlayers;
  }

  if (typeof payload.communityPayoutAg === "number") {
    state.globalPayoutAg = payload.communityPayoutAg;
  }
}

function readIncomingReferralFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const codeFromUrl = normalizeReferralCode(params.get("ref"));

  if (codeFromUrl) {
    setPendingReferralCode(codeFromUrl);
    void reportReferralVisit(codeFromUrl);
  }

  state.incomingReferralCode = getPendingReferralCode();

  if (state.incomingReferralCode) {
    addActivity(`Referral code detected: ${state.incomingReferralCode}.`, "success");
  }
}

async function reportReferralVisit(code) {
  const visitKey = `aggame.ref.visit.${code}`;

  if (localStorage.getItem(visitKey)) {
    return;
  }

  try {
    await apiRequest("/api/referral/visit", {
      method: "POST",
      body: {
        code,
        sessionId: state.sessionId
      }
    });
    localStorage.setItem(visitKey, "1");
  } catch {
    // no-op
  }
}

function renderActivity() {
  if (!state.activity.length) {
    els.activityFeed.innerHTML = "<li class=\"activity-item info\">Waiting for activity...</li>";
    return;
  }

  const markup = state.activity
    .map((item) => `<li class="activity-item ${item.type}"><span class="activity-time">${item.time}</span>${escapeHtml(item.message)}</li>`)
    .join("");

  els.activityFeed.innerHTML = markup;
}

function emitRandomGlobalActivity() {
  const names = ["TurboFox", "NovaPilot", "GridRunner", "EchoRider", "PixelCaptain", "ArcPulse"];
  const actions = ["joined a new match", "claimed a reward", "hit a boost streak", "connected a wallet", "shared a referral link"];

  addActivity(`${names[randomInt(0, names.length - 1)]} ${actions[randomInt(0, actions.length - 1)]}.`, "info");
}

function addActivity(message, type) {
  state.activity.unshift({
    message,
    type,
    time: new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    })
  });

  state.activity = state.activity.slice(0, 10);
}
function loadClientState() {
  try {
    const raw = localStorage.getItem(CLIENT_STORAGE_KEY);

    if (!raw) {
      return;
    }

    const saved = JSON.parse(raw);

    state.totalEarnedAg = Number(saved.totalEarnedAg || 0);
    state.sessionEarnedAg = Number(saved.sessionEarnedAg || 0);
    state.referralCode = saved.referralCode || state.referralCode;
    state.referredByCode = saved.referredByCode || null;
    state.totalReferrals = Number(saved.totalReferrals || 0);
    state.referralBonusAg = Number(saved.referralBonusAg || 0);
    state.pendingClaimAg = Number(saved.pendingClaimAg || 0);
    state.lastClaimId = saved.lastClaimId || null;
    state.boostUntil = Number(saved.boostUntil || 0);
  } catch {
    addActivity("Local state reset due to invalid data.", "warn");
  }
}

function saveClientState() {
  const payload = {
    totalEarnedAg: state.totalEarnedAg,
    sessionEarnedAg: state.sessionEarnedAg,
    referralCode: state.referralCode,
    referredByCode: state.referredByCode,
    totalReferrals: state.totalReferrals,
    referralBonusAg: state.referralBonusAg,
    pendingClaimAg: state.pendingClaimAg,
    lastClaimId: state.lastClaimId,
    boostUntil: state.boostUntil
  };

  localStorage.setItem(CLIENT_STORAGE_KEY, JSON.stringify(payload));
}

function buildReferralLink() {
  const cleanUrl = window.location.href.split("#")[0].split("?")[0];
  return `${cleanUrl}?ref=${encodeURIComponent(state.referralCode)}`;
}

function getOrCreateSessionId() {
  const current = localStorage.getItem(SESSION_ID_KEY);

  if (current && /^[a-zA-Z0-9-]{8,80}$/.test(current)) {
    return current;
  }

  const next = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  localStorage.setItem(SESSION_ID_KEY, next);
  return next;
}

function setPendingReferralCode(code) {
  localStorage.setItem(PENDING_REF_KEY, code);
  state.incomingReferralCode = code;
}

function getPendingReferralCode() {
  const code = localStorage.getItem(PENDING_REF_KEY);
  return normalizeReferralCode(code);
}

function clearPendingReferralCode() {
  localStorage.removeItem(PENDING_REF_KEY);
  state.incomingReferralCode = null;
}

function createReferralCode() {
  return `AG${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
}

function normalizeReferralCode(value) {
  if (typeof value !== "string") {
    return null;
  }

  const code = value.trim().toUpperCase();
  return /^AG[A-Z0-9]{4,12}$/.test(code) ? code : null;
}

function shortAddress(address) {
  if (!address || address.length < 10) {
    return "Unknown";
  }

  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

function shortHash(hash) {
  if (!hash || hash.length < 10) {
    return hash || "-";
  }

  return `${hash.slice(0, 6)}...${hash.slice(-4)}`;
}

function normalizeChainError(error) {
  if (!error) {
    return "On-chain claim failed.";
  }

  const text = String(error.reason || error.message || "On-chain claim failed.");

  if (text.includes("user rejected") || text.includes("4001")) {
    return "Transaction rejected in wallet.";
  }

  return text;
}

function chainName(chainId) {
  if (!chainId) {
    return "-";
  }

  if (CHAIN_NAMES[chainId]) {
    return CHAIN_NAMES[chainId];
  }

  if (typeof chainId === "string" && chainId.startsWith("0x")) {
    return `Chain ${parseInt(chainId, 16)}`;
  }

  return String(chainId);
}

function formatAg(value) {
  return formatNumber(value, 2);
}

function formatCurrency(value) {
  return formatNumber(value, 2);
}

function formatNumber(value, fractionDigits) {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits
  }).format(Number(value) || 0);
}

function roundAg(value) {
  return Math.round((Number(value) || 0) * 1000000) / 1000000;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
