// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PrimusZKTLS} from "@primuslabs/zktls-contracts/src/PrimusZKTLS.sol";
import {
    IPrimusZKTLS,
    Attestation,
    AttNetworkRequest,
    AttNetworkResponseResolve,
    Attestor
} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";
import {RainCheck} from "../src/RainCheck.sol";

/// Holds a cover, and refuses money or calls back in while being paid.
contract Awkward {
    RainCheck rc;
    uint256 id;
    bytes att;
    uint8 public mode; // 0 refuse, 1 re-enter, 2 accept
    bool public tried;
    bool public nestedWorked;

    constructor(RainCheck r) {
        rc = r;
    }

    function open(uint64 start) external payable {
        id = rc.open{value: msg.value}(6039, 532, start, 3, 100, 1 ether, "Bergen");
    }

    function set(uint8 m, Attestation calldata a) external {
        mode = m;
        att = abi.encode(a);
    }

    function cancel() external {
        rc.cancel(id);
    }

    function withdraw(address payable to) external {
        rc.withdraw(to);
    }

    receive() external payable {
        require(mode != 0, "no");
        if (mode == 1 && !tried) {
            tried = true;
            try rc.settle(id, abi.decode(att, (Attestation))) {
                nestedWorked = true;
            } catch {}
            try rc.cancel(id) {
                nestedWorked = true;
            } catch {}
        }
    }
}

contract RainCheckTest is Test {
    uint256 constant KEY = 0xA77E57;
    uint256 constant DELAY = 1 hours;
    uint64 constant NOW = 1797936600; // 2026-12-22 10:50 UTC
    uint64 constant START = 1797937200; // 2026-12-22 11:00 UTC
    string constant URL =
        "https://api.open-meteo.com/v1/forecast?latitude=60.39&longitude=5.32&hourly=precipitation&timezone=GMT&start_hour=2026-12-22T12:00&end_hour=2026-12-22T14:00";

    PrimusZKTLS verifier;
    RainCheck rc;
    address holder = makeAddr("holder");
    address backer = makeAddr("backer");
    address anyone = makeAddr("anyone");

    function setUp() public {
        vm.warp(NOW);
        verifier = PrimusZKTLS(
            address(new ERC1967Proxy(address(new PrimusZKTLS()), abi.encodeCall(PrimusZKTLS.initialize, (address(this)))))
        );
        verifier.setAttestor(Attestor({attestorAddr: vm.addr(KEY), url: "https://primuslabs.xyz"}));
        verifier.removeAttestor(address(this));
        rc = new RainCheck(IPrimusZKTLS(address(verifier)), DELAY);
        vm.deal(holder, 10 ether);
        vm.deal(backer, 10 ether);
    }

    // helpers

    function _open() internal returns (uint256) {
        vm.prank(holder);
        return rc.open{value: 0.2 ether}(6039, 532, START, 3, 100, 1 ether, "Bergen, Norway");
    }

    function _active() internal returns (uint256 id) {
        id = _open();
        vm.prank(backer);
        rc.back{value: 1 ether}(id);
    }

    function _ready(uint256 id) internal {
        vm.warp(rc.settleTime(id) + 1 minutes);
    }

    function _sign(Attestation memory a, uint256 key) internal view returns (Attestation memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, verifier.encodeAttestation(a));
        a.signatures = new bytes[](1);
        a.signatures[0] = abi.encodePacked(r, s, v);
        return a;
    }

    function _raw(string memory url, string memory data) internal view returns (Attestation memory a) {
        a.request = AttNetworkRequest(url, "", "GET", "");
        a.reponseResolve = new AttNetworkResponseResolve[](1);
        a.reponseResolve[0] = AttNetworkResponseResolve("rain", "", "$.hourly.precipitation");
        a.data = data;
        a.attConditions = '[{"op":"REVEAL_STRING","field":"$.hourly.precipitation","reveal_id":"rain"}]';
        a.timestamp = uint64(block.timestamp * 1000);
        a.additionParams = '{"algorithmType":"proxytls"}';
        a.attestors = new Attestor[](1);
        a.attestors[0] = Attestor(vm.addr(KEY), "https://primuslabs.xyz");
    }

    function _proof(string memory list) internal view returns (Attestation memory) {
        return _sign(_raw(URL, string.concat('{"rain":"', list, '"}')), KEY);
    }

    function _expectSettleRevert(uint256 id, Attestation memory a, bytes4 err) internal {
        vm.expectRevert(err);
        rc.settle(id, a);
    }

    // opening, backing, cancelling

    function test_openStoresTheCover() public {
        uint256 id = _open();
        RainCheck.Cover memory c = rc.getCover(id);
        assertEq(c.holder, holder);
        assertEq(c.premium, 0.2 ether);
        assertEq(c.payout, 1 ether);
        assertEq(uint8(c.status), uint8(RainCheck.Status.Open));
        assertEq(c.place, "Bergen, Norway");
        assertEq(address(rc).balance, 0.2 ether);
    }

    function test_openRejectsBadInput() public {
        vm.startPrank(holder);
        vm.expectRevert(RainCheck.BadPlace.selector);
        rc.open{value: 1}(9001, 0, START, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadPlace.selector);
        rc.open{value: 1}(0, -18001, START, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadPlace.selector);
        rc.open{value: 1}(0, 0, START, 3, 100, 1, "");
        vm.expectRevert(RainCheck.BadPlace.selector);
        rc.open{value: 1}(0, 0, START, 3, 100, 1, string(new bytes(121)));
        vm.expectRevert(RainCheck.BadWindow.selector);
        rc.open{value: 1}(0, 0, START + 60, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadWindow.selector);
        rc.open{value: 1}(0, 0, START - 1 hours, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadWindow.selector);
        rc.open{value: 1}(0, 0, START + 91 days, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadWindow.selector);
        rc.open{value: 1}(0, 0, START, 0, 100, 1, "x");
        vm.expectRevert(RainCheck.BadWindow.selector);
        rc.open{value: 1}(0, 0, START, 25, 100, 1, "x");
        vm.expectRevert(RainCheck.BadThreshold.selector);
        rc.open{value: 1}(0, 0, START, 3, 0, 1, "x");
        vm.expectRevert(RainCheck.BadThreshold.selector);
        rc.open{value: 1}(0, 0, START, 3, 50_001, 1, "x");
        vm.expectRevert(RainCheck.BadAmount.selector);
        rc.open(0, 0, START, 3, 100, 1, "x");
        vm.expectRevert(RainCheck.BadAmount.selector);
        rc.open{value: 1}(0, 0, START, 3, 100, 0, "x");
    }

    function test_backRules() public {
        uint256 id = _open();
        vm.expectRevert(RainCheck.OwnCover.selector);
        vm.prank(holder);
        rc.back{value: 1 ether}(id);
        vm.startPrank(backer);
        vm.expectRevert(RainCheck.WrongAmount.selector);
        rc.back{value: 1 ether - 1}(id);
        rc.back{value: 1 ether}(id);
        vm.expectRevert(RainCheck.NotOpen.selector);
        rc.back{value: 1 ether}(id);
        vm.expectRevert(RainCheck.UnknownCover.selector);
        rc.back{value: 1 ether}(99);
    }

    function test_cannotBackOnceStarted() public {
        uint256 id = _open();
        vm.warp(START);
        vm.expectRevert(RainCheck.AlreadyStarted.selector);
        vm.prank(backer);
        rc.back{value: 1 ether}(id);
    }

    function test_cancelOnlyByHolderWhileOpen() public {
        uint256 id = _open();
        vm.expectRevert(RainCheck.NotHolder.selector);
        vm.prank(anyone);
        rc.cancel(id);
        vm.prank(holder);
        rc.cancel(id);
        assertEq(holder.balance, 10 ether);
        vm.expectRevert(RainCheck.NotOpen.selector);
        vm.prank(holder);
        rc.cancel(id);
    }

    function test_unbackedCoverCanBeCancelledAfterTheWindow() public {
        uint256 id = _open();
        vm.warp(START + 30 days);
        vm.prank(holder);
        rc.cancel(id);
        assertEq(holder.balance, 10 ether);
    }

    function test_cannotCancelBacked() public {
        uint256 id = _active();
        vm.expectRevert(RainCheck.NotOpen.selector);
        vm.prank(holder);
        rc.cancel(id);
    }

    // the weather request

    function test_urlUsesTheEndOfEachHour() public {
        assertEq(rc.weatherUrl(_open()), URL);
    }

    function test_urlNegativeAndSmallCoordinates() public {
        vm.prank(holder);
        uint256 id = rc.open{value: 1}(-3387, -5, START, 1, 100, 1, "x");
        assertEq(
            rc.weatherUrl(id),
            "https://api.open-meteo.com/v1/forecast?latitude=-33.87&longitude=-0.05&hourly=precipitation&timezone=GMT&start_hour=2026-12-22T12:00&end_hour=2026-12-22T12:00"
        );
    }

    function test_urlAcrossNewYearAndLeapDay() public {
        vm.warp(1830250800); // 2027-12-31 11:00
        vm.prank(holder);
        uint256 a = rc.open{value: 1}(0, 0, 1830294000, 2, 100, 1, "x"); // 23:00
        assertEq(
            rc.weatherUrl(a),
            "https://api.open-meteo.com/v1/forecast?latitude=0.00&longitude=0.00&hourly=precipitation&timezone=GMT&start_hour=2028-01-01T00:00&end_hour=2028-01-01T01:00"
        );
        vm.prank(holder);
        uint256 b = rc.open{value: 1}(0, 0, 1835362800, 2, 100, 1, "x"); // 2028-02-28 15:00
        assertEq(
            rc.weatherUrl(b),
            "https://api.open-meteo.com/v1/forecast?latitude=0.00&longitude=0.00&hourly=precipitation&timezone=GMT&start_hour=2028-02-28T16:00&end_hour=2028-02-28T17:00"
        );
        vm.prank(holder);
        uint256 d = rc.open{value: 1}(0, 0, 1835362800 + 8 hours, 1, 100, 1, "x"); // ends 2028-02-29 00:00
        assertEq(
            rc.weatherUrl(d),
            "https://api.open-meteo.com/v1/forecast?latitude=0.00&longitude=0.00&hourly=precipitation&timezone=GMT&start_hour=2028-02-29T00:00&end_hour=2028-02-29T00:00"
        );
    }

    // settling

    function test_rainPaysTheHolder() public {
        uint256 id = _active();
        _ready(id);
        vm.prank(anyone);
        rc.settle(id, _proof("[0.00,0.40,0.70]"));
        assertEq(holder.balance, 11 ether);
        assertEq(backer.balance, 9 ether);
        assertEq(address(rc).balance, 0);
        assertEq(rc.getCover(id).rain, 110);
        assertEq(uint8(rc.getCover(id).status), uint8(RainCheck.Status.PaidHolder));
    }

    function test_exactThresholdPaysTheHolder() public {
        uint256 id = _active();
        _ready(id);
        rc.settle(id, _proof("[0.50,0.50,0.00]"));
        assertEq(holder.balance, 11 ether);
    }

    function test_justBelowPaysTheBacker() public {
        uint256 id = _active();
        _ready(id);
        rc.settle(id, _proof("[0.50,0.49,0.00]"));
        assertEq(backer.balance, 10.2 ether);
        assertEq(uint8(rc.getCover(id).status), uint8(RainCheck.Status.PaidBacker));
    }

    function test_cannotSettleTwice() public {
        uint256 id = _active();
        _ready(id);
        Attestation memory a = _proof("[2.00,0.00,0.00]");
        rc.settle(id, a);
        _expectSettleRevert(id, a, RainCheck.NotActive.selector);
    }

    function test_cannotSettleUnbacked() public {
        uint256 id = _open();
        _ready(id);
        _expectSettleRevert(id, _proof("[2.00,0.00,0.00]"), RainCheck.NotActive.selector);
    }

    function test_cannotSettleEarly() public {
        uint256 id = _active();
        vm.warp(rc.settleTime(id) - 1);
        _expectSettleRevert(id, _proof("[2.00,0.00,0.00]"), RainCheck.TooEarly.selector);
    }

    /// A proof made from the forecast, before the window was over, never counts.
    function test_forecastProofIsRefused() public {
        uint256 id = _active();
        vm.warp(rc.settleTime(id) - 1);
        Attestation memory a = _proof("[2.00,0.00,0.00]");
        _ready(id);
        _expectSettleRevert(id, a, RainCheck.ProofTooEarly.selector);
    }

    function test_futureProofIsRefused() public {
        uint256 id = _active();
        _ready(id);
        Attestation memory a = _raw(URL, '{"rain":"[2.00,0.00,0.00]"}');
        a.timestamp = uint64((block.timestamp + 6 minutes) * 1000);
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.ProofFromFuture.selector);
    }

    function test_unknownSignerIsRefused() public {
        uint256 id = _active();
        _ready(id);
        Attestation memory a = _sign(_raw(URL, '{"rain":"[2.00,0.00,0.00]"}'), 0xBAD);
        vm.expectRevert();
        rc.settle(id, a);
    }

    function test_editedProofIsRefused() public {
        uint256 id = _active();
        _ready(id);
        Attestation memory a = _proof("[0.00,0.00,0.00]");
        a.data = '{"rain":"[9.00,0.00,0.00]"}';
        vm.expectRevert();
        rc.settle(id, a);
    }

    function test_otherPlaceOrHoursAreRefused() public {
        uint256 id = _active();
        _ready(id);
        string memory d = '{"rain":"[2.00,0.00,0.00]"}';
        string[4] memory urls = [
            "https://api.open-meteo.com/v1/forecast?latitude=60.40&longitude=5.32&hourly=precipitation&timezone=GMT&start_hour=2026-12-22T12:00&end_hour=2026-12-22T14:00",
            "https://api.open-meteo.com/v1/forecast?latitude=60.39&longitude=5.32&hourly=precipitation&timezone=GMT&start_hour=2026-12-22T11:00&end_hour=2026-12-22T13:00",
            string.concat(URL, "&models=gfs_seamless"),
            "https://evil.example/v1/forecast"
        ];
        for (uint256 i; i < urls.length; ++i) {
            _expectSettleRevert(id, _sign(_raw(urls[i], d), KEY), RainCheck.WrongDataSource.selector);
        }
        Attestation memory a = _raw(URL, d);
        a.request.method = "POST";
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.WrongDataSource.selector);
        a = _raw(URL, d);
        a.request.body = "x";
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.WrongDataSource.selector);
    }

    function test_otherFieldIsRefused() public {
        uint256 id = _active();
        _ready(id);
        Attestation memory a = _raw(URL, '{"rain":"[2.00,0.00,0.00]"}');
        a.reponseResolve[0].parsePath = "$.hourly.temperature_2m";
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.WrongDataField.selector);
        a = _raw(URL, '{"rain":"[2.00,0.00,0.00]"}');
        a.reponseResolve[0].keyName = "other";
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.WrongDataField.selector);
        a = _raw(URL, '{"rain":"[2.00,0.00,0.00]"}');
        a.reponseResolve = new AttNetworkResponseResolve[](2);
        a.reponseResolve[0] = AttNetworkResponseResolve("rain", "", "$.hourly.precipitation");
        a.reponseResolve[1] = AttNetworkResponseResolve("rain", "", "$.elevation");
        _expectSettleRevert(id, _sign(a, KEY), RainCheck.WrongDataField.selector);
    }

    function test_badRainListsAreRefused() public {
        uint256 id = _active();
        _ready(id);
        string[12] memory lists = [
            "[]", "[1.00,1.00]", "[1.00,1.00,1.00,1.00]", "[null,1.00,1.00]", "[-1.00,1.00,1.00]", "[1e3,1.00,1.00]",
            "[1.00, 1.00,1.00]", "[1.,1.00,1.00]", "[.5,1.00,1.00]", "[1.00,1.00,]", "[12345,1.00,1.00]", "1.00,1.00,1.00"
        ];
        for (uint256 i; i < lists.length; ++i) {
            _expectSettleRevert(id, _proof(lists[i]), RainCheck.BadRainData.selector);
        }
        _expectSettleRevert(id, _sign(_raw(URL, ""), KEY), RainCheck.BadRainData.selector);
        _expectSettleRevert(
            id, _sign(_raw(URL, '{"rain":"[1.00,1.00,1.00]","x":"1"}'), KEY), RainCheck.BadRainData.selector
        );
    }

    function test_wholeNumbersAndExtraDecimals() public {
        uint256 id = _active();
        _ready(id);
        rc.settle(id, _proof("[1,0.129,10.5]"));
        assertEq(rc.getCover(id).rain, 100 + 12 + 1050);
    }

    function testFuzz_sumMatches(uint16 a, uint16 b, uint16 c) public {
        uint256 id = _active();
        _ready(id);
        rc.settle(id, _proof(string.concat("[", _mm(a), ",", _mm(b), ",", _mm(c), "]")));
        uint256 sum = uint256(a) + b + c;
        assertEq(rc.getCover(id).rain, sum);
        assertEq(holder.balance, sum >= 100 ? 11 ether : 9.8 ether);
        assertEq(address(rc).balance, 0);
    }

    function _mm(uint256 v) internal pure returns (string memory) {
        return string.concat(vm.toString(v / 100), ".", v % 100 < 10 ? "0" : "", vm.toString(v % 100));
    }

    function test_24HoursFitInABlock() public {
        vm.prank(holder);
        uint256 id = rc.open{value: 1}(6039, 532, START, 24, 100, 1, "x");
        vm.prank(backer);
        rc.back{value: 1}(id);
        _ready(id);
        string memory list = "[10.10";
        for (uint256 i = 1; i < 24; ++i) {
            list = string.concat(list, ",10.10");
        }
        Attestation memory a =
            _sign(_raw(rc.weatherUrl(id), string.concat('{"rain":"', list, ']"}')), KEY);
        uint256 g = gasleft();
        rc.settle(id, a);
        assertLt(g - gasleft(), 500_000);
        assertEq(rc.getCover(id).rain, 24240);
    }

    /// A real proof, made on 2026-12-22 by the Primus network for Bergen, 08:00 to 14:00 UTC the day before.
    function test_realPrimusProofSettles() public {
        address primusAttestor = 0x5Ed3176045F68617B0958a61ac1868875C98C14d;
        verifier.setAttestor(Attestor({attestorAddr: primusAttestor, url: "https://primuslabs.xyz"}));
        vm.warp(1797753600); // 2026-12-20 08:00 UTC
        vm.prank(holder);
        uint256 id = rc.open{value: 0.2 ether}(6039, 532, 1797753600 + 1 days, 6, 100, 1 ether, "Bergen, Norway");
        vm.prank(backer);
        rc.back{value: 1 ether}(id);

        Attestation memory a;
        a.request = AttNetworkRequest(
            "https://api.open-meteo.com/v1/forecast?latitude=60.39&longitude=5.32&hourly=precipitation&timezone=GMT&start_hour=2026-12-21T09:00&end_hour=2026-12-21T14:00",
            "",
            "GET",
            ""
        );
        a.reponseResolve = new AttNetworkResponseResolve[](1);
        a.reponseResolve[0] = AttNetworkResponseResolve("rain", "", "$.hourly.precipitation");
        a.data = '{"rain":"[0.00,0.00,0.00,0.00,0.00,0.00]"}';
        a.attConditions = '[{"op":"REVEAL_STRING","field":"$.hourly.precipitation","reveal_id":"rain"}]';
        a.timestamp = 1797936610272;
        a.additionParams = '{"algorithmType":"proxytls"}';
        a.attestors = new Attestor[](1);
        a.attestors[0] = Attestor(primusAttestor, "https://primuslabs.xyz");
        a.signatures = new bytes[](1);
        a.signatures[0] = hex"c9f9aa9ff5f5623b1051a8b970d2e2995e71b92096ffe6e4df22362c918a28c75ae1f2e567e14be0e1be9279c0b078a735d1e6b0e044bd46dc487dd7083a77121c";

        assertEq(rc.weatherUrl(id), a.request.url);
        vm.warp(a.timestamp / 1000 + 10);
        rc.settle(id, a);
        assertEq(rc.getCover(id).rain, 0);
        assertEq(backer.balance, 10.2 ether);
    }

    // refunds and awkward receivers

    function test_refundAfterTheSettleWindow() public {
        uint256 id = _active();
        uint256 last = rc.settleTime(id) + 14 days;
        vm.warp(last - 1);
        vm.expectRevert(RainCheck.TooEarly.selector);
        rc.refund(id);
        vm.warp(last);
        _expectSettleRevert(id, _proof("[2.00,0.00,0.00]"), RainCheck.TooLate.selector);
        rc.refund(id);
        assertEq(holder.balance, 10 ether);
        assertEq(backer.balance, 10 ether);
        vm.expectRevert(RainCheck.NotActive.selector);
        rc.refund(id);
    }

    function _awkward() internal returns (Awkward w, uint256 id) {
        w = new Awkward(rc);
        w.open{value: 0.2 ether}(START);
        id = rc.coverCount() - 1;
        vm.prank(backer);
        rc.back{value: 1 ether}(id);
    }

    function test_refusedMoneyIsKeptForItsOwner() public {
        (Awkward w, uint256 id) = _awkward();
        _ready(id);
        rc.settle(id, _proof("[2.00,0.00,0.00]"));
        assertEq(rc.owed(address(w)), 1.2 ether);
        vm.expectRevert(RainCheck.TransferFailed.selector);
        w.withdraw(payable(address(w)));
        w.withdraw(payable(anyone));
        assertEq(anyone.balance, 1.2 ether);
        vm.expectRevert(RainCheck.NothingOwed.selector);
        w.withdraw(payable(anyone));
    }

    function test_refusingHolderCannotBlockTheRefund() public {
        (Awkward w, uint256 id) = _awkward();
        vm.warp(rc.settleTime(id) + 14 days);
        rc.refund(id);
        assertEq(backer.balance, 10 ether);
        assertEq(rc.owed(address(w)), 0.2 ether);
    }

    function test_reentryGetsNothing() public {
        (Awkward w, uint256 id) = _awkward();
        _active(); // someone else's money is in the contract too
        _ready(id);
        Attestation memory a = _proof("[2.00,0.00,0.00]");
        w.set(1, a);
        rc.settle(id, a);
        assertTrue(w.tried());
        assertFalse(w.nestedWorked());
        assertEq(address(w).balance, 1.2 ether);
        assertEq(address(rc).balance, 1.2 ether);
    }

    function test_getCoversPages() public {
        _open();
        _open();
        _open();
        assertEq(rc.getCovers(0, 2).length, 2);
        assertEq(rc.getCovers(2, 5).length, 1);
        assertEq(rc.getCovers(3, 5).length, 0);
    }
}
