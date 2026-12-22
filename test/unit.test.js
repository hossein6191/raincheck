import test from "node:test";
import assert from "node:assert/strict";
import { degrees, hoursOfDay, isoHour, kmApart, mm, mm100, packPlace, toCenti, unpackPlace, weatherUrl } from "../shared/weather.js";

test("coordinates become hundredths and back", () => {
  assert.equal(degrees(toCenti(60.391)), "60.39");
  assert.equal(degrees(toCenti(-33.868)), "-33.87");
  assert.equal(degrees(-5), "-0.05");
  assert.equal(degrees(0), "0.00");
});

test("the weather URL is the one the contract tests expect", () => {
  assert.equal(
    weatherUrl({ lat: 6039, lon: 532, start: 1797937200, hours: 3 }),
    "https://api.open-meteo.com/v1/forecast?latitude=60.39&longitude=5.32&hourly=precipitation&timezone=GMT&start_hour=2026-12-22T12:00&end_hour=2026-12-22T14:00",
  );
});

test("place labels keep the time zone, bad zones fall back to UTC", () => {
  assert.deepEqual(unpackPlace(packPlace("Bergen, Norway", "Europe/Oslo")), { name: "Bergen, Norway", tz: "Europe/Oslo" });
  assert.deepEqual(unpackPlace("Somewhere"), { name: "Somewhere", tz: "UTC" });
  assert.deepEqual(unpackPlace("X|Not/AZone"), { name: "X", tz: "UTC" });
});

test("a day has 24 hours, 23 or 25 when clocks change", () => {
  assert.equal(hoursOfDay("2026-12-22", "UTC").length, 24);
  assert.equal(isoHour(hoursOfDay("2026-12-22", "Europe/Oslo")[0]), "2026-12-21T23:00");
  assert.equal(hoursOfDay("2027-03-28", "Europe/Oslo").length, 23);
  assert.equal(hoursOfDay("2027-10-31", "Europe/Oslo").length, 25);
});

test("half hour zones and the edges of the map still give 24 full UTC hours", () => {
  for (const tz of ["Australia/Adelaide", "Asia/Kolkata", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const list = hoursOfDay("2026-12-22", tz);
    assert.equal(list.length, 24, tz);
    assert.ok(list.every((t) => t % 3600 === 0));
  }
});

test("rain amounts", () => {
  assert.equal(mm100(0.29), 29);
  assert.equal(mm100("1.1"), 110);
  assert.equal(mm(110), "1.1");
  assert.equal(mm(29), "0.29");
  assert.equal(mm(0), "0.0");
});

test("distance between two points", () => {
  assert.ok(Math.abs(kmApart(60.39, 5.32, 59.91, 10.75) - 305) < 8);
});
