# RainCheck

Peer to peer rain cover on BNB Smart Chain Testnet, settled by a [Primus](https://primuslabs.xyz) zkTLS proof.

Someone with an outdoor plan picks a place, a few hours and a rain limit, and pays a small premium. Someone else puts in the payout. If enough rain falls in those hours the first person gets both amounts, otherwise the second one does. No oracle operator or website decides: the contract checks a Primus proof of the weather data and adds up the hours itself.

Live on testnet: [raincheck-kmvi.vercel.app](https://raincheck-kmvi.vercel.app/)

A small community experiment for testnet, not insurance and not an official Primus product.

## How it works

1. **Open.** `open()` stores the coordinates, a window of 1 to 24 full hours, the limit in hundredths of a millimetre and the payout asked for. The premium is locked
2. **Back.** Before the window starts, anyone can lock exactly the payout with `back()`. Until then the holder can cancel
3. **Settle.** One hour after the window, `POST /api/proof` makes a Primus proof with [`@primuslabs/zktls-core-sdk`](https://www.npmjs.com/package/@primuslabs/zktls-core-sdk). Anyone can send it to `settle()`, and the sender has no influence on who is paid
4. **Refund.** If no valid proof arrives within 14 days, both sides get their own money back

The data is public, so nobody needs a browser extension or a login. The proof runs on the server in about 10 seconds.

## What the contract checks

| Check | Stops |
| --- | --- |
| The Primus verifier accepts the attestor's signature | made-up or edited proofs |
| The proof was made at least one hour after the window | settling with a forecast |
| The request URL equals the one the contract builds from the cover | another place, other hours, another weather model |
| `GET`, empty body, one field: `$.hourly.precipitation` | proofs of other data |
| The list has one plain number for every hour | missing hours counted as dry |
| The status changes before any payment, and a refused payment is kept for `withdraw()` | double payouts, and one side blocking the other |

`weatherUrl(id)` returns the exact request. Open-Meteo labels an hour by its end (the value at 15:00 is the rain from 14:00 to 15:00), so a window from 12:00 to 15:00 asks for 13:00 to 15:00.

The server only proves covers that are ready to settle on this contract, so its Primus quota cannot be used for anything else.

## Testnet deployment

| | |
| --- | --- |
| RainCheck | [`0x3978FE857bB1121d65dD919394C4C859fA8D3310`](https://testnet.bscscan.com/address/0x3978FE857bB1121d65dD919394C4C859fA8D3310) |
| Primus verifier | [`0x980201a11a460bE5213d75b708200C9A79BEf35B`](https://testnet.bscscan.com/address/0x980201a11a460bE5213d75b708200C9A79BEf35B), a copy that trusts the attestor of the Primus SDKs |
| Deploy tx | [`0x5ac68637…8c5d6`](https://testnet.bscscan.com/tx/0x5ac68637ad30184f771fd0366e5bef6b3455516456a7eac205512a517258c5d6) |

### A settled cover

Bergen, 22 December 2026, 11:00 to 12:00 UTC, with a limit of 0.2 mm, a premium of 0.001 tBNB and a payout of 0.003 tBNB. The proof came from the live site and showed 0.6 mm, so the holder was paid 0.004 tBNB. Both sides were test accounts of the author.

[`0x1dbc3529…0a5811`](https://testnet.bscscan.com/tx/0x1dbc352908b913294eed0c78eaed935f8026dd98566814c482a68067af0a5811) open, [`0x87fff373…eb7477`](https://testnet.bscscan.com/tx/0x87fff373ca0ed55326f92c46ee9c5e8c69f1c66bf248ca29d05b652aa6eb7477) back, [`0x49c834fd…696bed`](https://testnet.bscscan.com/tx/0x49c834fdb8d6f1d12774d6d4b6a122bb84bf8c763315a2769f79de4f33696bed) settle

## Run it

You need Node 22.9+ and [Foundry](https://getfoundry.sh).

```bash
npm install --ignore-scripts
npm run dev
```

This starts a local chain, deploys the contracts and opens the app on http://localhost:5179. Add `?wallet=1` or `?wallet=2` to use a local test account, and `&rain=0.4,0,1.2` to settle with a test proof. `POST /api/dev/warp` with `{ "seconds": 86400 }` moves the local clock.

For real proofs copy `.env.example` to `.env`, add an app id and secret from the [Primus Developer Hub](https://dev.primuslabs.xyz) and set `CHAIN_ID=97`.

```bash
npm test
npm run test:e2e
```

- 32 contract tests against the real `PrimusZKTLS` verifier, including one that settles with a real Primus proof
- 7 unit tests: time zones, clock changes, coordinates, the weather URL
- 7 end to end checks on a local chain with the server code

## Deploy on Vercel

Import the repository and set `PRIMUS_APP_ID`, `PRIMUS_APP_SECRET` and `CHAIN_ID=97`. The rest is in `vercel.json`.

## Limits

- Open-Meteo gives model data for a small area, not a rain gauge, and recent hours can still be corrected. The first valid proof after the waiting hour counts
- Both sides trust Open-Meteo for the data and the Primus attestor for the proof
- Everyone sees the same forecast, so terms are only fair if both sides look at it. The app shows it next to each cover
- The place name is a label written by the holder. The app warns when it does not match the coordinates, and only the coordinates count
- Not audited, testnet only

Weather and place search by [Open-Meteo](https://open-meteo.com) (CC BY 4.0).
