// Whole flow on a private Anvil chain with the real server code: open, back, settle, refund.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { Contract, JsonRpcProvider, NonceManager, parseEther, Wallet } from "ethers";
import { RAINCHECK_ABI } from "../shared/abi.js";
import { encodeAttestation, toAttestationStruct, weatherUrl } from "../shared/weather.js";

process.env.CHAIN_ID = "31337";
const RPC = "http://127.0.0.1:8548";
const anvil = spawn("anvil", ["--silent", "--port", "8548"], { stdio: "inherit" });
const rpc = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
let failed = 0;
const step = async (name, fn) => {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (err) {
    failed++;
    console.log("FAIL", name, "\n", err.message);
  }
};

try {
  for (let i = 0; ; i++) {
    try {
      await rpc.send("eth_chainId", []);
      break;
    } catch (err) {
      if (i > 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const out = spawnSync("sh", ["scripts/deploy.sh", "local"], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(out.stderr);
  const core = await import("../server/core.js");
  const { rainCheck, verifier } = core.getConfig();
  const mnemonicKeys = ["0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"];
  const [holder, backer] = mnemonicKeys.map((k) => new NonceManager(new Wallet(k, rpc)));
  const asHolder = new Contract(rainCheck, RAINCHECK_ABI, holder);
  const asBacker = asHolder.connect(backer);
  const start = async () => Math.floor((await rpc.getBlock("latest")).timestamp / 3600) * 3600 + 7200;
  const make = async (hours, backed = true) => {
    const id = await asHolder.coverCount();
    const at = await start();
    await (await asHolder.getFunction("open")(-3387, 15121, at, hours, 100, parseEther("1"), "Sydney, Australia|Australia/Sydney", { value: parseEther("0.2") })).wait();
    if (backed) await (await asBacker.back(id, { value: parseEther("1") })).wait();
    return { id: Number(id), at, hours };
  };
  const refuses = (p, text) => assert.rejects(p, (e) => (e.message.includes(text) || e.revert?.name === text ? true : assert.fail(e.message)));
  const settle = async (id, rain) => (await asHolder.settle(id, toAttestationStruct((await core.mockProof({ id, rain })).attestation))).wait();
  const passed = async (id) => core.warpLocal({ seconds: Number(await asHolder.settleTime(id)) - (await rpc.getBlock("latest")).timestamp + 5 });

  await step("our attestation hash equals the verifier's", async () => {
    const c = await make(1);
    await passed(c.id);
    const { attestation } = await core.mockProof({ id: c.id, rain: [0.3] });
    const v = new Contract(verifier, ["function encodeAttestation(tuple(address recipient, tuple(string url,string header,string method,string body) request, tuple(string keyName,string parseType,string parsePath)[] reponseResolve, string data, string attConditions, uint64 timestamp, string additionParams, tuple(address attestorAddr,string url)[] attestors, bytes[] signatures) a) view returns (bytes32)"], rpc);
    assert.equal(await v.encodeAttestation(toAttestationStruct(attestation)), encodeAttestation(attestation));
  });
  await step("the web app and the contract build the same weather URL", async () => {
    const c = await make(5, false);
    assert.equal(await asHolder.weatherUrl(c.id), weatherUrl({ lat: -3387, lon: 15121, start: c.at, hours: 5 }));
  });
  await step("the server refuses proofs for covers that are not ready", async () => {
    const open = await make(2, false);
    await refuses(core.rainProof({ id: open.id }), "not waiting");
    const early = await make(2);
    await refuses(core.rainProof({ id: early.id }), "not over yet");
    await refuses(core.rainProof({ id: 9999 }), "does not exist");
    await refuses(core.rainProof({ id: "1; x" }), "Invalid cover id");
  });
  await step("rain pays the holder", async () => {
    const c = await make(3);
    await passed(c.id);
    const before = await rpc.getBalance(await holder.getAddress());
    await settle(c.id, [0.4, 0, 0.7]);
    assert.ok((await rpc.getBalance(await holder.getAddress())) > before + parseEther("1.19"));
    const s = await asHolder.getCover(c.id);
    assert.equal(Number(s.status), 3);
    assert.equal(Number(s.rain), 110);
  });
  await step("a dry window pays the backer", async () => {
    const c = await make(3);
    await passed(c.id);
    const before = await rpc.getBalance(await backer.getAddress());
    await settle(c.id, [0.4, 0, 0.59]);
    assert.equal((await rpc.getBalance(await backer.getAddress())) - before, parseEther("1.2"));
  });
  await step("a proof for one cover does not settle another", async () => {
    const a = await make(2);
    const b = await make(3);
    await passed(b.id);
    const { attestation } = await core.mockProof({ id: a.id, rain: [5, 5] });
    await refuses(asHolder.settle.staticCall(b.id, toAttestationStruct(attestation)), "WrongDataSource");
  });
  await step("cancel, and refund after 14 quiet days", async () => {
    const o = await make(2, false);
    await (await asHolder.cancel(o.id)).wait();
    const c = await make(2);
    await passed(c.id);
    await refuses(asHolder.refund.staticCall(c.id), "TooEarly");
    await core.warpLocal({ seconds: 14 * 86400 });
    await refuses(core.rainProof({ id: c.id }), "has passed");
    await (await asHolder.refund(c.id)).wait();
    assert.equal(Number((await asHolder.getCover(c.id)).status), 6);
  });
} finally {
  anvil.kill("SIGTERM");
}
console.log(failed ? `${failed} failed` : "All end to end checks passed");
process.exit(failed ? 1 : 0);
