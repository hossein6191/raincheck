import { BrowserProvider, Contract, formatEther, getAddress, JsonRpcProvider, parseEther, Wallet } from "ethers";
import { RAINCHECK_ABI } from "../shared/abi.js";
import { degrees, HOUR, hoursOfDay, isoHour, kmApart, localDay, mm, mm100, packPlace, SETTLE_WINDOW, STATUS, toAttestationStruct, toCenti, unpackPlace, weatherUrl } from "../shared/weather.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const state = { config: null, rpc: null, signer: null, account: null, covers: [], tab: "all", now: 0, place: null, slots: [], from: null, to: null, busy: new Map() };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 6000);
}

const ERRORS = {
  BadPlace: "Pick a place from the list",
  BadWindow: "Those hours cannot be covered. Pick hours that have not started, 24 at most",
  BadThreshold: "Rain has to be between 0.01 and 500 mm",
  BadAmount: "Both amounts have to be above zero",
  NotOpen: "This cover is no longer open",
  NotActive: "This cover is already closed",
  NotHolder: "Only the person who opened this cover can cancel it",
  OwnCover: "You cannot back your own cover",
  AlreadyStarted: "The hours of this cover have already started",
  TooEarly: "It is too early for that",
  TooLate: "The time to settle this cover has passed",
  ProofTooEarly: "The proof was made before the hours were over",
  ProofFromFuture: "The proof is ahead of the chain. Try again in a minute",
  WrongDataSource: "The proof is for another place or other hours",
  WrongDataField: "The proof carries the wrong field",
  BadRainData: "The weather data has a gap in these hours. Try again later",
};
function explain(err) {
  const name = err?.revert?.name;
  if (name) return ERRORS[name] ?? `The contract refused: ${name}`;
  if (err?.code === "ACTION_REJECTED" || err?.code === 4001) return "You cancelled it in your wallet";
  if (err?.code === "INSUFFICIENT_FUNDS" || /insufficient funds/i.test(err?.message ?? "")) return `Not enough ${coin()} in this wallet`;
  if (err?.code === -32002) return "Your wallet already has a request open. Check it";
  return err?.shortMessage ?? err?.message ?? "Something went wrong";
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "The server did not answer. Try again");
  return json;
}

const coin = () => state.config?.chain.currency.symbol ?? "tBNB";
const money = (wei) => String(+Number(formatEther(wei)).toFixed(5));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const isLocal = () => state.config.chain.id === 31337;
const same = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

// ------------------------------------------------------------------ wallet

// Public Anvil keys #1 to #3, local chain only: open the page with ?wallet=1
const ANVIL_KEYS = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const testWallet = () => (isLocal() && params.get("wallet") ? new Wallet(ANVIL_KEYS[Number(params.get("wallet")) - 1] ?? ANVIL_KEYS[0], state.rpc) : null);

async function useSigner(signer) {
  state.signer = signer;
  state.account = signer ? getAddress(await signer.getAddress()) : null;
  $("wallet").textContent = state.account ? short(state.account) : "Connect wallet";
  renderCovers();
  renderOwed();
}

async function connect() {
  const test = testWallet();
  if (test) return useSigner(test);
  if (!window.ethereum) throw new Error("No wallet found. Install MetaMask or Rabby, or open this page in a wallet browser");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  await rightChain();
  await useSigner(await new BrowserProvider(window.ethereum).getSigner());
}

async function rightChain() {
  const { chain } = state.config;
  const chainId = `0x${chain.id.toString(16)}`;
  if ((await window.ethereum.request({ method: "eth_chainId" })) === chainId) return;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (err) {
    if (err.code !== 4902) throw err;
    await window.ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: chain.name, rpcUrls: [chain.rpcUrl], nativeCurrency: chain.currency, blockExplorerUrls: chain.explorer ? [chain.explorer] : [] }],
    });
  }
}

/// Dry run first, so contract errors show up before any gas is paid.
async function send(method, args, value, say) {
  if (!state.account) await connect();
  if (!testWallet()) {
    await rightChain();
    await useSigner(await new BrowserProvider(window.ethereum).getSigner());
  }
  const fn = new Contract(state.config.rainCheck, RAINCHECK_ABI, state.signer).getFunction(method);
  const opts = value ? { value } : {};
  say("Checking with the contract…");
  await fn.staticCall(...args, opts);
  say("Confirm in your wallet…");
  const tx = await fn(...args, opts);
  say("Waiting for the block…");
  await tx.wait();
  return tx.hash;
}

const txLink = (hash) => (state.config.chain.explorer ? el("a", { href: `${state.config.chain.explorer}/tx/${hash}`, target: "_blank", rel: "noreferrer" }, "View transaction") : null);

async function renderOwed() {
  $("owed").hidden = true;
  if (!state.account) return;
  const who = state.account;
  const amount = await reader().owed(who).catch(() => 0n);
  if (!amount || who !== state.account) return;
  const button = el("button", { class: "btn small dark", type: "button" }, "Withdraw");
  button.onclick = async () => {
    button.disabled = true;
    try {
      await send("withdraw", [who], null, (t) => (button.textContent = t));
    } catch (err) {
      toast(explain(err));
    }
    renderOwed();
  };
  $("owed").replaceChildren(`${money(amount)} ${coin()} could not be delivered to you and is waiting`, button);
  $("owed").hidden = false;
}

// ------------------------------------------------------------------ choosing a place and hours

const START_PLACE = { name: "Bergen, Norway", lat: 6039, lon: 532, tz: "Europe/Oslo" };
const FORECAST_DAYS = 14;

function choosePlace(place) {
  state.place = place;
  $("place").value = place.name;
  closePlaces();
  const today = localDay(Date.now() / 1000, place.tz);
  $("day").min = today;
  $("day").max = localDay(Date.now() / 1000 + FORECAST_DAYS * 86400, place.tz);
  if (!$("day").value || $("day").value < today) $("day").value = localDay(Date.now() / 1000 + 86400, place.tz);
  loadDay();
}

const geocode = async (name, count) =>
  (await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=${count}&language=en&format=json`)).json()).results ?? [];

let searchTimer;
let searchRun = 0;
let found = [];
let active = -1;
function closePlaces() {
  searchRun++;
  $("places").hidden = true;
  $("place").setAttribute("aria-expanded", "false");
  $("place").removeAttribute("aria-activedescendant");
}
function markActive(i) {
  active = i;
  [...$("places").children].forEach((li, n) => li.setAttribute("aria-selected", String(n === i)));
  if (i >= 0) $("place").setAttribute("aria-activedescendant", `place-${i}`);
}
async function searchPlaces() {
  const text = $("place").value.trim();
  const run = ++searchRun;
  if (text.length < 2) return closePlaces();
  let results;
  try {
    results = await geocode(text, 6);
  } catch {
    return toast("Place search did not answer. Try again");
  }
  if (run !== searchRun) return;
  found = results.map((r) => ({
    // "|" separates the time zone in the stored label; 80 characters stay well under the contract's limit
    name: [r.name, r.country].filter(Boolean).join(", ").replaceAll("|", " ").slice(0, 50),
    detail: [r.name, r.admin1, r.country].filter(Boolean).join(", "),
    lat: toCenti(r.latitude),
    lon: toCenti(r.longitude),
    tz: r.timezone ?? "UTC",
  }));
  $("places").replaceChildren(
    ...(found.length
      ? found.map((p, i) => el("li", { id: `place-${i}`, role: "option", onmousedown: (e) => (e.preventDefault(), choosePlace(p)) }, p.detail))
      : [el("li", { "aria-disabled": "true" }, "No place with that name")]),
  );
  $("places").hidden = false;
  $("place").setAttribute("aria-expanded", "true");
  markActive(found.length ? 0 : -1);
}

const clock = (unix, tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(unix * 1000);
const dayName = (unix, tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(unix * 1000);

async function forecast(lat, lon, firstStart, lastEnd) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${degrees(lat)}&longitude=${degrees(lon)}&hourly=precipitation,precipitation_probability&timezone=GMT` +
    `&start_hour=${isoHour(firstStart + HOUR)}&end_hour=${isoHour(lastEnd)}`;
  const json = await (await fetch(url)).json();
  if (!json.hourly) throw new Error(json.reason ?? "No forecast");
  return json.hourly.precipitation.map((rain, i) => ({ rain, chance: json.hourly.precipitation_probability?.[i] ?? null }));
}

let dayRun = 0;
async function loadDay() {
  const { place } = state;
  const day = $("day").value;
  if (!place || !day) return;
  const run = ++dayRun;
  const now = Date.now() / 1000;
  state.slots = hoursOfDay(day, place.tz).map((start) => ({ start, past: start <= now + 120, rain: null, chance: null }));
  const free = state.slots.findIndex((s) => !s.past);
  const noon = state.slots.findIndex((s) => clock(s.start, place.tz) >= "14:00");
  state.from = free < 0 ? null : Math.max(free, noon);
  state.to = state.from === null ? null : Math.min(state.from + 3, state.slots.length - 1);
  renderBars();
  try {
    const rows = await forecast(place.lat, place.lon, state.slots[0].start, state.slots.at(-1).start + HOUR);
    if (run !== dayRun) return;
    rows.forEach((r, i) => state.slots[i] && Object.assign(state.slots[i], r));
    renderBars();
  } catch {
    if (run === dayRun) $("sum").textContent = "The forecast did not load. You can still open a cover";
  }
}

function renderBars() {
  const { slots, place } = state;
  const top = Math.max(2, ...slots.map((s) => s.rain ?? 0));
  $("chartTitle").textContent = `Hourly rain forecast, ${place.name.split(",")[0]} time`;
  $("bars").replaceChildren(
    ...slots.map((s, i) => {
      const on = state.from !== null && i >= state.from && i <= state.to;
      const time = clock(s.start, place.tz);
      const label = `${time}, ${s.rain === null ? "no forecast" : `${s.rain} mm`}`;
      return el(
        "button",
        { type: "button", class: on ? "on" : "", disabled: s.past, "data-i": i, "aria-pressed": String(on), "aria-label": label, title: label },
        el("span", { class: "slot" }, el("i", { style: `height:${((s.rain ?? 0) / top) * 100}%` })),
        el("small", {}, i % 4 === 0 ? time : ""),
      );
    }),
  );
  renderSum();
}

function chosen() {
  const { slots, from, to, place } = state;
  if (!place || from === null) return null;
  return { place, start: slots[from].start, hours: to - from + 1, rows: slots.slice(from, to + 1) };
}

function renderSum() {
  const c = chosen();
  if (!c) return void ($("sum").textContent = "This day is over in that place. Pick a later one");
  const known = c.rows.every((r) => r.rain !== null);
  const total = c.rows.reduce((a, r) => a + mm100(r.rain ?? 0), 0);
  const need = mm100($("threshold").value || 0);
  const chance = Math.max(...c.rows.map((r) => r.chance ?? 0));
  const tz = c.place.tz;
  $("sum").replaceChildren(
    el("b", {}, `${clock(c.start, tz)} to ${clock(c.start + c.hours * HOUR, tz)}`),
    known ? `: ${mm(total)} mm expected, up to ${chance}% chance. ` : ". ",
    known && need > 0 ? (total >= need ? "The forecast is on your side, so a backer may want better terms" : "The forecast says it stays below your limit") : "",
  );
}

function renderStub() {
  let premium, payout;
  try {
    premium = parseEther($("premium").value || "0");
    payout = parseEther($("payout").value || "0");
  } catch {
    return;
  }
  const total = `${money(premium + payout)}`;
  $("ifRain").textContent = total;
  $("ifDry").textContent = total;
}

// Drag, tap or use the keyboard (Shift extends) to choose hours.
let anchor = null;
function pickTo(i) {
  if (state.slots[i]?.past) return;
  const range = [Math.min(anchor, i), Math.max(anchor, i)];
  if (state.slots.slice(range[0], range[1] + 1).some((s) => s.past) || range[1] - range[0] > 23) return;
  [state.from, state.to] = range;
  [...$("bars").children].forEach((b, n) => {
    const on = n >= state.from && n <= state.to;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  renderSum();
}
function setUpBars() {
  const at = (e) => {
    const b = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[data-i]");
    return b ? Number(b.dataset.i) : null;
  };
  let dragging = false;
  $("bars").addEventListener("pointerdown", (e) => {
    const i = at(e);
    if (i === null || state.slots[i].past) return;
    dragging = true;
    if (!e.shiftKey || anchor === null) anchor = i;
    pickTo(i);
  });
  window.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const i = at(e);
    if (i !== null) pickTo(i);
  });
  for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, () => (dragging = false));
  $("bars").addEventListener("keydown", (e) => {
    const i = Number(e.target.dataset?.i);
    if (Number.isNaN(i)) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const next = i + (e.key === "ArrowRight" ? 1 : -1);
      const b = $("bars").children[next];
      if (!b || b.disabled) return;
      b.focus();
      if (e.shiftKey) {
        anchor ??= i;
        pickTo(next);
      }
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      anchor = i;
      pickTo(i);
    }
  });
}

async function openCover(e) {
  e.preventDefault();
  const say = (text, bad) => {
    $("openStatus").replaceChildren(...[text].flat().filter(Boolean));
    $("openStatus").classList.toggle("bad", Boolean(bad));
  };
  const c = chosen();
  if (!c || $("place").value !== c.place.name) return say("Pick a place from the list first", true);
  let premium, payout;
  try {
    premium = parseEther($("premium").value);
    payout = parseEther($("payout").value);
  } catch {
    return say("Enter both amounts as numbers", true);
  }
  const threshold = mm100($("threshold").value || 0);
  if (premium <= 0n || payout <= 0n) return say(ERRORS.BadAmount, true);
  if (threshold < 1 || threshold > 50000) return say(ERRORS.BadThreshold, true);
  $("open").disabled = true;
  try {
    const hash = await send("open", [c.place.lat, c.place.lon, c.start, c.hours, threshold, payout, packPlace(c.place.name, c.place.tz)], premium, say);
    say(["Your cover is open. ", txLink(hash)]);
    state.tab = "all";
    await loadCovers();
  } catch (err) {
    say(explain(err), true);
  } finally {
    $("open").disabled = false;
  }
}

// ------------------------------------------------------------------ covers

const reader = () => new Contract(state.config.rainCheck, RAINCHECK_ABI, state.rpc);

async function loadCovers() {
  try {
    const [count, block] = await Promise.all([reader().coverCount(), state.rpc.getBlock("latest")]);
    state.now = block.timestamp;
    const from = count > 200n ? count - 200n : 0n;
    const rows = count ? await reader().getCovers(from, 200) : [];
    const old = new Map(state.covers.map((c) => [c.id, c]));
    state.covers = rows
      .map((c, i) => {
        const id = Number(from) + i;
        const start = Number(c.start);
        const hours = Number(c.hoursCount);
        const end = start + hours * HOUR;
        return {
          ...unpackPlace(c.place), id, start, hours, end, holder: c.holder, backer: c.backer, status: STATUS[Number(c.status)],
          lat: Number(c.lat), lon: Number(c.lon), threshold: Number(c.threshold), rain: Number(c.rain), premium: c.premium, payout: c.payout,
          ready: end + state.config.settleDelay, outlook: old.get(id)?.outlook, misplaced: old.get(id)?.misplaced,
        };
      })
      .filter((c) => !(state.config.hiddenCovers ?? []).includes(c.id))
      .reverse();
    renderCovers();
    loadExtras();
  } catch (err) {
    console.error(err);
    $("list").replaceChildren(el("p", { class: "empty" }, "The chain did not answer. ", el("button", { class: "btn small", type: "button", onclick: loadCovers }, "Try again")));
  }
}

/// Current forecast for covers someone can still act on, and a check that the label matches the coordinates.
async function loadExtras() {
  const live = state.covers.filter((c) => ["Open", "Active"].includes(c.status)).slice(0, 24);
  await Promise.all(
    live.map(async (c) => {
      const jobs = [];
      if (c.outlook === undefined && c.end < Date.now() / 1000 + FORECAST_DAYS * 86400) {
        jobs.push(forecast(c.lat, c.lon, c.start, c.end).then((rows) => (c.outlook = rows.some((r) => r.rain === null) ? null : rows.reduce((a, r) => a + mm100(r.rain), 0))));
      }
      if (c.misplaced === undefined) {
        jobs.push(
          geocode(c.name.split(",")[0], 20).then((list) => {
            c.misplaced = !list.some((p) => kmApart(p.latitude, p.longitude, c.lat / 100, c.lon / 100) < 5);
          }),
        );
      }
      await Promise.allSettled(jobs);
    }),
  );
  renderCovers();
}

const phase = (c) => {
  if (c.status === "Open") return state.now >= c.start ? "expired" : "open";
  if (c.status !== "Active") return "over";
  if (state.now < c.start) return "waiting";
  if (state.now < c.ready) return "running";
  return state.now < c.ready + SETTLE_WINDOW ? "ready" : "stale";
};
const mine = (c) => same(c.holder, state.account) || same(c.backer, state.account);
const TABS = {
  all: ["All", () => true],
  open: ["Needs a backer", (c) => phase(c) === "open"],
  running: ["Running", (c) => ["waiting", "running", "ready", "stale"].includes(phase(c))],
  over: ["Finished", (c) => ["over", "expired"].includes(phase(c))],
  mine: ["Mine", mine],
};
const EMPTY = {
  all: "No covers yet. Open the first one above",
  open: "Nothing is waiting for a backer right now",
  running: "No cover is running right now",
  over: "Nothing has finished yet",
  mine: "Covers you open or back show up here",
};

function renderCovers() {
  if (!state.config) return;
  $("tabs").replaceChildren(
    ...Object.entries(TABS).map(([key, [name]]) =>
      el("button", { type: "button", "aria-pressed": String(state.tab === key), onclick: () => ((state.tab = key), renderCovers()) }, name),
    ),
  );
  const openDetails = new Set([...document.querySelectorAll(".cover details[open]")].map((d) => d.dataset.id));
  const list = state.covers.filter(TABS[state.tab][1]);
  $("list").replaceChildren(...(list.length ? list.map((c) => card(c, openDetails.has(String(c.id)))) : [el("p", { class: "empty" }, EMPTY[state.tab])]));
}

function situation(c) {
  const p = phase(c);
  const when = (t) => `${dayName(t, c.tz)}, ${clock(t, c.tz)}`;
  if (c.status === "PaidHolder") return `${mm(c.rain)} mm fell. Rain, so the holder was paid`;
  if (c.status === "PaidBacker") return `${mm(c.rain)} mm fell. Not enough, so the backer was paid`;
  if (c.status === "Cancelled") return "Cancelled before anyone backed it";
  if (c.status === "Refunded") return "Nobody settled it, so both sides were refunded";
  if (p === "expired") return "Nobody backed it in time";
  if (p === "ready") return "The hours are over. Anyone can settle it now";
  if (p === "stale") return "No proof came in 14 days. Both sides can be refunded";
  if (p === "running") return `Can be settled from ${when(c.ready)}`;
  const outlook = c.outlook === undefined || c.outlook === null ? "" : `Forecast now: ${mm(c.outlook)} mm`;
  return outlook || (p === "open" ? "Waiting for a backer" : "Both sides are in");
}

function card(c, detailsOpen) {
  const p = phase(c);
  const isHolder = same(c.holder, state.account);
  const job = state.busy.get(c.id);
  const button = (label, kind, run) => el("button", { class: `btn small ${kind}`, type: "button", disabled: Boolean(job?.running), onclick: () => act(c, run) }, label);
  const actions = [];
  if (p === "open" && !isHolder) actions.push(button(`Back it with ${money(c.payout)} ${coin()}`, "dark", (say) => send("back", [c.id], c.payout, say)));
  if (c.status === "Open" && isHolder) actions.push(button("Cancel and take back", "plain", (say) => send("cancel", [c.id], null, say)));
  if (p === "ready") actions.push(button("Settle with a proof", "yellow", (say) => settle(c, say)));
  if (p === "stale") actions.push(button("Refund both", "plain", (say) => send("refund", [c.id], null, say)));
  const pot = money(c.premium + c.payout);
  const paid = { PaidHolder: 0, PaidBacker: 1 }[c.status];
  const side = (i) => (paid === undefined ? "" : paid === i ? "won" : "lost");
  const map = `https://www.openstreetmap.org/?mlat=${degrees(c.lat)}&mlon=${degrees(c.lon)}#map=11/${degrees(c.lat)}/${degrees(c.lon)}`;

  return el(
    "article",
    { class: `ticket cover ${p === "over" || p === "expired" ? "over" : ""}` },
    el(
      "div",
      { class: "main" },
      el("h3", {}, c.name),
      el("p", {}, `${dayName(c.start, c.tz)}, ${clock(c.start, c.tz)} to ${clock(c.end, c.tz)}`),
      el("p", { class: "meta" }, `Rain means ${mm(c.threshold)} mm or more, local time`),
      el("p", { class: "now" }, situation(c)),
      c.misplaced ? el("p", { class: "warn" }, "The name does not match the coordinates. Check the map first") : null,
      el("div", { class: "foot" }, ...actions, job ? el("span", { class: `status ${job.bad ? "bad" : ""}`, role: "status" }, ...[job.text].flat().filter(Boolean)) : null),
      el(
        "details",
        { "data-id": c.id, open: detailsOpen },
        el("summary", {}, `Cover ${c.id}${isHolder ? ", yours" : same(c.backer, state.account) ? ", you back it" : ""}`),
        el("p", {}, `Holder ${short(c.holder)} paid ${money(c.premium)}. `, c.status === "Open" || c.status === "Cancelled" ? `Backer puts in ${money(c.payout)}` : `Backer ${short(c.backer)} put in ${money(c.payout)}`),
        el("p", {}, el("a", { href: map, target: "_blank", rel: "noreferrer" }, `${degrees(c.lat)}, ${degrees(c.lon)} on the map`), " · ", el("a", { href: weatherUrl(c), target: "_blank", rel: "noreferrer" }, "weather data")),
      ),
    ),
    el(
      "div",
      { class: "stub" },
      el("div", { class: side(0) }, el("span", {}, "Rain"), el("b", {}, pot), el("small", {}, "to the holder")),
      el("div", { class: side(1) }, el("span", {}, "Dry"), el("b", {}, pot), el("small", {}, "to the backer")),
    ),
  );
}

async function act(c, run) {
  const say = (text, more = {}) => {
    state.busy.set(c.id, { text, running: true, ...more });
    renderCovers();
  };
  try {
    say("Starting…");
    const hash = await run(say);
    say(["Done. ", txLink(hash)], { running: false });
    await loadCovers();
    renderOwed();
  } catch (err) {
    console.error(err);
    say(explain(err), { running: false, bad: true });
  }
}

async function settle(c, say) {
  if (!state.account) await connect();
  say("Primus is proving the rain, about 10 seconds…");
  const mock = state.config.mockProofs && params.get("rain");
  const { attestation } = mock ? await api("/api/dev/mock-proof", { id: c.id, rain: mock.split(",") }) : await api("/api/proof", { id: c.id });
  return send("settle", [c.id, toAttestationStruct(attestation)], null, say);
}

// ------------------------------------------------------------------ start

async function start() {
  setUpBars();
  $("place").addEventListener("input", () => (clearTimeout(searchTimer), (searchTimer = setTimeout(searchPlaces, 220))));
  $("place").addEventListener("focus", () => $("place").select());
  $("place").addEventListener("blur", () => {
    clearTimeout(searchTimer);
    closePlaces();
    if (state.place) $("place").value = state.place.name;
  });
  $("place").addEventListener("keydown", (e) => {
    if ($("places").hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (found.length) markActive((active + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (found[active]) choosePlace(found[active]);
    } else if (e.key === "Escape") closePlaces();
  });
  $("day").addEventListener("change", loadDay);
  $("threshold").addEventListener("input", renderSum);
  for (const id of ["premium", "payout"]) $(id).addEventListener("input", renderStub);
  $("form").addEventListener("submit", openCover);
  $("wallet").addEventListener("click", () => (state.account ? useSigner(null) : connect().catch((err) => toast(explain(err)))));
  choosePlace(START_PLACE);
  renderStub();

  try {
    state.config = await api("/api/config");
  } catch (err) {
    $("list").replaceChildren(el("p", { class: "empty" }, "The server did not answer. Reload the page in a moment"));
    return;
  }
  const { chain, rainCheck, sourceUrl } = state.config;
  state.rpc = new JsonRpcProvider(chain.rpcUrl, chain.id, { staticNetwork: true });
  $("net").textContent = chain.name.replace("BNB Smart Chain", "BNB");
  document.querySelectorAll(".coin").forEach((n) => (n.textContent = coin()));
  $("links").replaceChildren(
    ...[
      chain.explorer && el("a", { href: `${chain.explorer}/address/${rainCheck}`, target: "_blank", rel: "noreferrer" }, "Contract"),
      chain.faucet && el("a", { href: chain.faucet, target: "_blank", rel: "noreferrer" }, `Free ${coin()}`),
      sourceUrl && el("a", { href: sourceUrl, target: "_blank", rel: "noreferrer" }, "Code"),
    ].filter(Boolean),
  );
  if (!rainCheck) return $("list").replaceChildren(el("p", { class: "empty" }, "The contract is not deployed on this network yet"));

  await loadCovers();
  setInterval(() => document.visibilityState === "visible" && ![...state.busy.values()].some((b) => b.running) && loadCovers(), 30_000);
  try {
    const test = testWallet();
    if (test) await useSigner(test);
    else if (window.ethereum && (await window.ethereum.request({ method: "eth_accounts" })).length) await useSigner(await new BrowserProvider(window.ethereum).getSigner());
  } catch {}
  window.ethereum?.on?.("accountsChanged", async (list) => useSigner(list.length ? await new BrowserProvider(window.ethereum).getSigner() : null).catch(() => {}));
}

start();
