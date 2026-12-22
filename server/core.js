// Shared by the local Express server (server/index.js) and the Vercel functions (api/).
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { Contract, JsonRpcProvider } from "ethers";
import { RAINCHECK_ABI } from "../shared/abi.js";
import { mockRainProof, RAIN_FIELD, SETTLE_WINDOW, STATUS } from "../shared/weather.js";
import { CHAINS } from "../web/chains.js";

const require = createRequire(import.meta.url);

// Public Anvil test key #9, local chain only: the mock attestor.
const MOCK_ATTESTOR_KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6";
const CIPHER = "ECDHE-ECDSA-AES128-GCM-SHA256";
const PROOF_TIMEOUT_MS = 45_000;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readEnv() {
  // Local runs default to Anvil, Vercel deployments to BNB Smart Chain Testnet.
  const chainId = Number(process.env.CHAIN_ID || (process.env.VERCEL ? 97 : 31337));
  if (!CHAINS[chainId]) throw new HttpError(500, `CHAIN_ID ${chainId} is not supported`);
  return { chainId, appId: process.env.PRIMUS_APP_ID?.trim(), appSecret: process.env.PRIMUS_APP_SECRET?.trim() };
}

function readDeployment(chainId) {
  const file = new URL(`../contracts/deployments/${chainId}.json`, import.meta.url);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

export function getConfig() {
  const env = readEnv();
  const d = readDeployment(env.chainId);
  return {
    chain: CHAINS[env.chainId],
    rainCheck: d?.rainCheck ?? null,
    verifier: d?.verifier ?? null,
    settleDelay: d?.settleDelay ?? null,
    hiddenCovers: d?.hiddenCovers ?? [], // finished demo covers the page leaves out, they stay onchain
    realProofs: Boolean(env.appId && env.appSecret),
    mockProofs: env.chainId === 31337 && Boolean(d?.mockProofs),
    sourceUrl: process.env.SOURCE_URL?.trim() || null,
  };
}

// ---------------------------------------------------------------------------
// Rain proofs
// ---------------------------------------------------------------------------

/// The cover's own weather request, only if the contract would accept a proof of it right now. The server never
/// proves anything else, so its Primus quota cannot be spent on other requests.
async function readyCover(id) {
  if (!/^\d{1,12}$/.test(String(id ?? ""))) throw new HttpError(400, "Invalid cover id");
  const env = readEnv();
  const d = readDeployment(env.chainId);
  if (!d?.rainCheck) throw new HttpError(503, "The contract is not deployed on this network yet");
  const rpc = new JsonRpcProvider(CHAINS[env.chainId].rpcUrl, env.chainId, { staticNetwork: true });
  const c = new Contract(d.rainCheck, RAINCHECK_ABI, rpc);
  let cover, ready, url, block;
  try {
    [cover, ready, url, block] = await Promise.all([c.getCover(id), c.settleTime(id), c.weatherUrl(id), rpc.getBlock("latest")]);
  } catch (err) {
    if (err?.revert?.name === "UnknownCover") throw new HttpError(404, "This cover does not exist");
    throw new HttpError(502, "The chain did not answer. Try again in a moment");
  } finally {
    rpc.destroy();
  }
  if (STATUS[Number(cover.status)] !== "Active") throw new HttpError(409, "This cover is not waiting to be settled");
  if (block.timestamp < Number(ready)) throw new HttpError(409, "The hours of this cover are not over yet");
  if (block.timestamp >= Number(ready) + SETTLE_WINDOW) throw new HttpError(409, "The time to settle this cover has passed");
  return { env, url, hours: Number(cover.hoursCount), now: block.timestamp };
}

let sdk; // one instance per process, it loads a 5 MB WASM module
function primus(env) {
  sdk ??= (async () => {
    const { PrimusCoreTLS } = require("@primuslabs/zktls-core-sdk");
    const z = new PrimusCoreTLS();
    await z.init(env.appId, env.appSecret, "wasm");
    return z;
  })().catch((err) => {
    sdk = undefined;
    throw err;
  });
  return sdk;
}

const proofs = new Map(); // cover id -> promise of a finished proof
let queue = Promise.resolve(); // the SDK makes one proof at a time

async function makeProof(env, url) {
  const z = await primus(env);
  const request = z.generateRequestParams({ url, method: "GET", header: {}, body: "" }, [{ ...RAIN_FIELD, parseType: "string" }]);
  request.setAttMode({ algorithmType: "proxytls", resultType: "plain" });
  request.setSslCipher(CIPHER);
  const attestation = await z.startAttestation(request, PROOF_TIMEOUT_MS);
  if (!z.verifyAttestation(attestation)) throw new Error("The proof did not verify");
  return attestation;
}

export async function rainProof(body = {}) {
  const { env, url } = await readyCover(body.id);
  if (!env.appId || !env.appSecret) throw new HttpError(503, "Proofs are not set up on this server yet");
  const key = `${env.chainId}:${body.id}`;
  if (!proofs.has(key)) {
    const job = queue.then(() => makeProof(env, url));
    queue = job.catch(() => {});
    proofs.set(key, job);
    job.catch(() => proofs.delete(key));
    if (proofs.size > 200) proofs.delete(proofs.keys().next().value);
  }
  try {
    return { attestation: await proofs.get(key) };
  } catch (err) {
    console.error("Proof failed:", err?.code, err?.message, err?.data);
    throw new HttpError(502, "Primus could not finish the proof. Try again in a minute");
  }
}

// ---------------------------------------------------------------------------
// Local chain only
// ---------------------------------------------------------------------------

function localOnly() {
  if (!getConfig().mockProofs) throw new HttpError(404, "Only available on the local chain");
}

/// A test proof with the rain you ask for: { id, rain: [0.2, 1.4] }
export async function mockProof(body = {}) {
  localOnly();
  const { url, hours, now } = await readyCover(body.id);
  const rain = Array.from({ length: hours }, (_, i) => Number(body.rain?.[i] ?? 0));
  if (rain.some((x) => !(x >= 0 && x < 1000))) throw new HttpError(400, "Invalid rain");
  return { attestation: mockRainProof({ attestorKey: MOCK_ATTESTOR_KEY, url, rain, timestampMs: now * 1000 }) };
}

/// Moves the local chain clock forward.
export async function warpLocal(body = {}) {
  localOnly();
  const seconds = Number(body.seconds);
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 400 * 86400) throw new HttpError(400, "Invalid seconds");
  const rpc = new JsonRpcProvider(CHAINS[31337].rpcUrl);
  await rpc.send("evm_increaseTime", [seconds]);
  await rpc.send("evm_mine", []);
  rpc.destroy();
  return { ok: true };
}

export function errorResponse(err) {
  if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
  console.error(err);
  return { status: 500, body: { error: "Server error" } };
}
