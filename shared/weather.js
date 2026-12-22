// Pure helpers shared by the server, the web app and the tests.
import { computeAddress, getAddress, keccak256, SigningKey, solidityPacked, ZeroAddress } from "ethers";

export const HOUR = 3600;
export const STATUS = ["None", "Open", "Active", "PaidHolder", "PaidBacker", "Cancelled", "Refunded"];
export const SETTLE_WINDOW = 14 * 24 * HOUR;
export const RAIN_FIELD = { keyName: "rain", parsePath: "$.hourly.precipitation" };

const two = (n) => String(n).padStart(2, "0");
export const isoHour = (unix) => new Date(unix * 1000).toISOString().slice(0, 13) + ":00";

/// 60.391 -> 6039. The contract stores hundredths of a degree.
export const toCenti = (deg) => Math.round(Number(deg) * 100);
export function degrees(centi) {
  const u = Math.abs(centi);
  return `${centi < 0 ? "-" : ""}${Math.floor(u / 100)}.${two(u % 100)}`;
}

/// Same string as weatherUrl() in the contract. An hour is labelled by its end.
export function weatherUrl({ lat, lon, start, hours }) {
  return (
    `https://api.open-meteo.com/v1/forecast?latitude=${degrees(lat)}&longitude=${degrees(lon)}` +
    `&hourly=precipitation&timezone=GMT&start_hour=${isoHour(start + HOUR)}&end_hour=${isoHour(start + hours * HOUR)}`
  );
}

/// The label stored onchain is "Bergen, Norway|Europe/Oslo". The time zone is only used to show times.
export const packPlace = (name, tz) => `${name}|${tz}`;
export function unpackPlace(label) {
  const cut = String(label).lastIndexOf("|");
  const name = (cut < 0 ? String(label) : label.slice(0, cut)).trim();
  const tz = cut < 0 ? "" : label.slice(cut + 1);
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz || "UTC" });
    return { name, tz: tz || "UTC" };
  } catch {
    return { name, tz: "UTC" };
  }
}

const dayFormats = new Map();
export function localDay(unix, tz) {
  if (!dayFormats.has(tz)) {
    dayFormats.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }));
  }
  return dayFormats.get(tz).format(unix * 1000);
}

/// Every full UTC hour that starts on `day` ("2026-12-22") in the place's own time zone. In half hour
/// zones like India these start at half past.
export function hoursOfDay(day, tz) {
  const noon = Date.parse(`${day}T12:00:00Z`) / 1000;
  const list = [];
  for (let t = noon - 40 * HOUR; t <= noon + 40 * HOUR; t += HOUR) if (localDay(t, tz) === day) list.push(t);
  return list;
}

/// Hundredths of a millimetre, for exact sums.
export const mm100 = (v) => Math.floor(Number(v) * 100 + 1e-6);
export const mm = (v100) => (Number(v100) / 100).toFixed(2).replace(/0$/, "");

export const kmApart = (aLat, aLon, bLat, bLon) => {
  const r = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * r) / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLon - aLon) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

/// Only the fields the contract expects, in the shape ethers needs.
export const toAttestationStruct = (a) => ({
  recipient: a.recipient,
  request: { url: a.request.url, header: a.request.header, method: a.request.method, body: a.request.body },
  reponseResolve: a.reponseResolve.map((r) => ({ keyName: r.keyName, parseType: r.parseType, parsePath: r.parsePath })),
  data: a.data,
  attConditions: a.attConditions,
  timestamp: a.timestamp,
  additionParams: a.additionParams,
  attestors: a.attestors.map((x) => ({ attestorAddr: x.attestorAddr, url: x.url })),
  signatures: a.signatures,
});

/// Same hash as PrimusZKTLS.encodeAttestation().
export function encodeAttestation(a) {
  const request = keccak256(solidityPacked(["string", "string", "string", "string"], [a.request.url, a.request.header, a.request.method, a.request.body]));
  const parts = a.reponseResolve.flatMap((r) => [r.keyName, r.parseType, r.parsePath]);
  const response = keccak256(solidityPacked(parts.map(() => "string"), parts));
  return keccak256(
    solidityPacked(
      ["address", "bytes32", "bytes32", "string", "string", "uint64", "string"],
      [a.recipient, request, response, a.data, a.attConditions, a.timestamp, a.additionParams],
    ),
  );
}

/// Local chain only: shaped like a real rain proof, signed by a test attestor.
export function mockRainProof({ attestorKey, url, rain, timestampMs }) {
  const a = {
    recipient: ZeroAddress,
    request: { url, header: "", method: "GET", body: "" },
    reponseResolve: [{ ...RAIN_FIELD, parseType: "" }],
    data: JSON.stringify({ rain: `[${rain.map((x) => Number(x).toFixed(2)).join(",")}]` }),
    attConditions: JSON.stringify([{ op: "REVEAL_STRING", field: RAIN_FIELD.parsePath, reveal_id: RAIN_FIELD.keyName }]),
    timestamp: timestampMs,
    additionParams: JSON.stringify({ algorithmType: "proxytls" }),
    attestors: [{ attestorAddr: getAddress(computeAddress(attestorKey)), url: "https://primuslabs.xyz" }],
    signatures: [],
  };
  a.signatures = [new SigningKey(attestorKey).sign(encodeAttestation(a)).serialized];
  return a;
}
