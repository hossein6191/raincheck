// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PrimusZKTLS} from "@primuslabs/zktls-contracts/src/PrimusZKTLS.sol";
import {IPrimusZKTLS, Attestor} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";
import {RainCheck} from "../src/RainCheck.sol";

/// @notice Deploys RainCheck and writes deployments/<chainId>.json for the web app.
///
/// Env:
///   DEPLOYER_PRIVATE_KEY  key that pays for the deployment
///   PRIMUS_VERIFIER       Primus verifier to use. Empty: deploy a copy that trusts ATTESTOR.
///   ATTESTOR              attestor trusted by a new verifier copy (default: the SDK 0.3.15 attestor)
///   SETTLE_DELAY          seconds to wait after a window (default 3600)
///   MOCK_PROOFS           "1" on the local chain: the server may sign test proofs
contract Deploy is Script {
    address constant SDK_ATTESTOR = 0x5Ed3176045F68617B0958a61ac1868875C98C14d;

    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);
        address verifier = vm.envOr("PRIMUS_VERIFIER", address(0));
        address attestorAddr = vm.envOr("ATTESTOR", SDK_ATTESTOR);
        uint256 settleDelay = vm.envOr("SETTLE_DELAY", uint256(1 hours));
        bool mockProofs = vm.envOr("MOCK_PROOFS", false);

        vm.startBroadcast(deployerKey);

        if (verifier == address(0)) {
            // Deploy and initialize in one transaction so nobody can initialize it first.
            PrimusZKTLS implementation = new PrimusZKTLS();
            PrimusZKTLS proxy = PrimusZKTLS(
                address(new ERC1967Proxy(address(implementation), abi.encodeCall(PrimusZKTLS.initialize, (deployer))))
            );
            proxy.setAttestor(Attestor({attestorAddr: attestorAddr, url: "https://primuslabs.xyz/"}));
            proxy.removeAttestor(deployer);
            verifier = address(proxy);
        }

        RainCheck cover = new RainCheck(IPrimusZKTLS(verifier), settleDelay);

        vm.stopBroadcast();

        string memory obj = "deployment";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "verifier", verifier);
        vm.serializeUint(obj, "settleDelay", settleDelay);
        vm.serializeBool(obj, "mockProofs", mockProofs);
        vm.serializeUint(obj, "deployBlock", block.number);
        string memory json = vm.serializeAddress(obj, "rainCheck", address(cover));
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);

        console.log("RainCheck:", address(cover));
        console.log("Primus verifier:", verifier);
        console.log("Saved to", path);
    }
}
