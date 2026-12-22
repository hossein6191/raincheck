// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPrimusZKTLS, Attestation} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title RainCheck
/// @notice Peer to peer rain cover. A holder puts in a premium for a place and a few hours, a backer puts in the
/// payout. After the window a Primus zkTLS proof of the Open-Meteo hourly rain decides who receives both.
/// The contract builds the only weather URL it accepts from the cover itself. It has no owner and takes no fee.
contract RainCheck {
    using Strings for uint256;

    enum Status {
        None,
        Open, // waiting for a backer
        Active, // both sides paid
        PaidHolder, // enough rain
        PaidBacker, // not enough rain
        Cancelled, // taken back before anyone backed it
        Refunded // nobody settled in time, both sides got their own money back

    }

    struct Cover {
        address holder;
        uint64 start; // unix seconds, on a full UTC hour
        uint8 hoursCount;
        Status status;
        address backer;
        int32 lat; // hundredths of a degree
        int32 lon; // hundredths of a degree
        uint32 threshold; // hundredths of a millimetre
        uint32 rain; // hundredths of a millimetre, set when settled
        uint128 premium;
        uint128 payout;
        string place; // a label for people, never used to settle
    }

    uint256 public constant MAX_HOURS = 24;
    uint256 public constant MAX_AHEAD = 90 days;
    uint256 public constant CLOCK_DRIFT = 5 minutes;
    /// @notice Time after the window's settle point in which a proof can still decide the cover.
    uint256 public constant SETTLE_WINDOW = 14 days;

    bytes32 private constant GET_HASH = keccak256("GET");
    bytes32 private constant KEY_HASH = keccak256("rain");
    bytes32 private constant PATH_HASH = keccak256("$.hourly.precipitation");
    bytes private constant DATA_PREFIX = '{"rain":"[';
    bytes private constant DATA_SUFFIX = ']"}';

    IPrimusZKTLS public immutable primus;
    /// @notice Seconds to wait after the window, so the weather data covers all of it.
    uint256 public immutable settleDelay;

    uint256 public coverCount;
    mapping(uint256 => Cover) private _covers;
    /// @notice Money that could not be delivered. Its owner takes it with withdraw().
    mapping(address => uint256) public owed;

    event Opened(uint256 indexed id, address indexed holder, uint256 premium, uint256 payout);
    event Backed(uint256 indexed id, address indexed backer);
    event Settled(uint256 indexed id, address indexed winner, uint256 rain, uint256 amount);
    event Cancelled(uint256 indexed id);
    event Refunded(uint256 indexed id);
    event Owed(address indexed to, uint256 amount);

    error BadPlace();
    error BadWindow();
    error BadThreshold();
    error BadAmount();
    error UnknownCover();
    error NotOpen();
    error NotActive();
    error NotHolder();
    error OwnCover();
    error WrongAmount();
    error AlreadyStarted();
    error TooEarly();
    error TooLate();
    error ProofTooEarly();
    error ProofFromFuture();
    error WrongDataSource();
    error WrongDataField();
    error BadRainData();
    error NothingOwed();
    error TransferFailed();

    constructor(IPrimusZKTLS primus_, uint256 settleDelay_) {
        primus = primus_;
        settleDelay = settleDelay_;
    }

    // ------------------------------------------------------------------ before the window

    /// @notice Ask for cover. The value sent is the premium.
    function open(
        int32 lat,
        int32 lon,
        uint64 start,
        uint8 hoursCount,
        uint32 threshold,
        uint128 payout,
        string calldata place
    ) external payable returns (uint256 id) {
        if (lat < -9000 || lat > 9000 || lon < -18000 || lon > 18000) revert BadPlace();
        if (bytes(place).length == 0 || bytes(place).length > 120) revert BadPlace();
        if (start % 1 hours != 0 || start <= block.timestamp || start > block.timestamp + MAX_AHEAD) revert BadWindow();
        if (hoursCount == 0 || hoursCount > MAX_HOURS) revert BadWindow();
        if (threshold == 0 || threshold > 50_000) revert BadThreshold();
        if (msg.value == 0 || msg.value > type(uint128).max || payout == 0) revert BadAmount();

        id = coverCount++;
        Cover storage c = _covers[id];
        c.holder = msg.sender;
        c.start = start;
        c.hoursCount = hoursCount;
        c.status = Status.Open;
        c.lat = lat;
        c.lon = lon;
        c.threshold = threshold;
        c.premium = uint128(msg.value);
        c.payout = payout;
        c.place = place;
        emit Opened(id, msg.sender, msg.value, payout);
    }

    /// @notice Take the other side by paying in the payout, before the window starts.
    function back(uint256 id) external payable {
        Cover storage c = _get(id);
        if (c.status != Status.Open) revert NotOpen();
        if (msg.sender == c.holder) revert OwnCover();
        if (block.timestamp >= c.start) revert AlreadyStarted();
        if (msg.value != c.payout) revert WrongAmount();
        c.status = Status.Active;
        c.backer = msg.sender;
        emit Backed(id, msg.sender);
    }

    /// @notice The holder takes the premium back while nobody has backed the cover.
    function cancel(uint256 id) external {
        Cover storage c = _get(id);
        if (msg.sender != c.holder) revert NotHolder();
        if (c.status != Status.Open) revert NotOpen();
        c.status = Status.Cancelled;
        emit Cancelled(id);
        _pay(c.holder, c.premium);
    }

    // ------------------------------------------------------------------ after the window

    /// @notice Anyone can settle with a proof. Who sends it makes no difference to who is paid.
    function settle(uint256 id, Attestation calldata a) external {
        Cover storage c = _get(id);
        if (c.status != Status.Active) revert NotActive();
        uint256 ready = settleTime(id);
        if (block.timestamp < ready) revert TooEarly();
        if (block.timestamp >= ready + SETTLE_WINDOW) revert TooLate();

        uint256 rain = _provenRain(c, a, ready);
        bool rained = rain >= c.threshold;
        address winner = rained ? c.holder : c.backer;
        uint256 amount = uint256(c.premium) + c.payout;
        c.rain = uint32(rain);
        c.status = rained ? Status.PaidHolder : Status.PaidBacker;
        emit Settled(id, winner, rain, amount);
        _pay(winner, amount);
    }

    /// @notice If no proof arrived in the settle window, both sides get their own money back.
    function refund(uint256 id) external {
        Cover storage c = _get(id);
        if (c.status != Status.Active) revert NotActive();
        if (block.timestamp < settleTime(id) + SETTLE_WINDOW) revert TooEarly();
        c.status = Status.Refunded;
        emit Refunded(id);
        _pay(c.holder, c.premium);
        _pay(c.backer, c.payout);
    }

    /// @notice Take money that could not be delivered.
    function withdraw(address payable to) external {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ------------------------------------------------------------------ views

    function getCover(uint256 id) external view returns (Cover memory) {
        return _get(id);
    }

    /// @notice Up to `limit` covers starting at `from`, oldest first.
    function getCovers(uint256 from, uint256 limit) external view returns (Cover[] memory list) {
        uint256 count = coverCount;
        if (from >= count) return list;
        uint256 n = count - from < limit ? count - from : limit;
        list = new Cover[](n);
        for (uint256 i; i < n; ++i) {
            list[i] = _covers[from + i];
        }
    }

    /// @notice First moment a cover can be settled.
    function settleTime(uint256 id) public view returns (uint256) {
        Cover storage c = _get(id);
        return uint256(c.start) + uint256(c.hoursCount) * 1 hours + settleDelay;
    }

    /// @notice The exact weather request a proof for this cover must come from.
    /// Open-Meteo labels an hour by its end: the value at 15:00 is the rain from 14:00 to 15:00.
    function weatherUrl(uint256 id) external view returns (string memory) {
        return _weatherUrl(_get(id));
    }

    // ------------------------------------------------------------------ internals

    function _get(uint256 id) private view returns (Cover storage c) {
        c = _covers[id];
        if (c.status == Status.None) revert UnknownCover();
    }

    function _provenRain(Cover storage c, Attestation calldata a, uint256 ready) private view returns (uint256) {
        primus.verifyAttestation(a);
        if (a.timestamp < ready * 1000) revert ProofTooEarly();
        if (a.timestamp > (block.timestamp + CLOCK_DRIFT) * 1000) revert ProofFromFuture();
        if (
            keccak256(bytes(a.request.url)) != keccak256(bytes(_weatherUrl(c)))
                || keccak256(bytes(a.request.method)) != GET_HASH || bytes(a.request.body).length != 0
        ) revert WrongDataSource();
        if (
            a.reponseResolve.length != 1 || keccak256(bytes(a.reponseResolve[0].keyName)) != KEY_HASH
                || keccak256(bytes(a.reponseResolve[0].parsePath)) != PATH_HASH
        ) revert WrongDataField();
        return _sumRain(bytes(a.data), c.hoursCount);
    }

    /// Adds up {"rain":"[0.10,2.00,...]"} in hundredths of a millimetre. The shape must match exactly, with one
    /// plain number for every hour. A missing hour (null) is refused, never read as dry.
    function _sumRain(bytes calldata d, uint256 count) private pure returns (uint256 total) {
        uint256 head = DATA_PREFIX.length;
        uint256 tail = DATA_SUFFIX.length;
        if (d.length <= head + tail) revert BadRainData();
        uint256 end = d.length - tail;
        if (keccak256(d[:head]) != keccak256(DATA_PREFIX) || keccak256(d[end:]) != keccak256(DATA_SUFFIX)) {
            revert BadRainData();
        }

        uint256 found;
        uint256 i = head;
        while (true) {
            uint256 value;
            uint256 digits;
            while (i < end && _isDigit(d[i])) {
                value = value * 10 + (uint8(d[i]) - 48);
                ++digits;
                ++i;
            }
            if (digits == 0 || digits > 4) revert BadRainData();
            value *= 100;
            if (i < end && d[i] == ".") {
                ++i;
                uint256 unit = 10;
                uint256 decimals;
                while (i < end && _isDigit(d[i])) {
                    value += (uint8(d[i]) - 48) * unit; // anything past hundredths is dropped
                    unit /= 10;
                    ++decimals;
                    ++i;
                }
                if (decimals == 0) revert BadRainData();
            }
            total += value;
            ++found;
            if (i == end) break;
            if (d[i] != ",") revert BadRainData();
            ++i;
        }
        if (found != count) revert BadRainData();
    }

    function _isDigit(bytes1 b) private pure returns (bool) {
        return b >= "0" && b <= "9";
    }

    function _weatherUrl(Cover storage c) private view returns (string memory) {
        uint256 first = uint256(c.start) + 1 hours;
        uint256 last = uint256(c.start) + uint256(c.hoursCount) * 1 hours;
        return string.concat(
            "https://api.open-meteo.com/v1/forecast?latitude=",
            _degrees(c.lat),
            "&longitude=",
            _degrees(c.lon),
            "&hourly=precipitation&timezone=GMT&start_hour=",
            _isoHour(first),
            "&end_hour=",
            _isoHour(last)
        );
    }

    /// -3387 becomes "-33.87", 5 becomes "0.05"
    function _degrees(int32 v) private pure returns (string memory) {
        uint256 u = uint256(int256(v < 0 ? -v : v));
        return string.concat(v < 0 ? "-" : "", (u / 100).toString(), ".", _two(u % 100));
    }

    /// Unix seconds to "2026-12-22T09:00" (UTC). Days to date: Howard Hinnant's civil_from_days.
    function _isoHour(uint256 t) private pure returns (string memory) {
        return string.concat(_isoDay(t / 1 days), "T", _two((t % 1 days) / 1 hours), ":00");
    }

    function _isoDay(uint256 z) private pure returns (string memory) {
        z += 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        uint256 day = doy - (153 * mp + 2) / 5 + 1;
        uint256 month = mp < 10 ? mp + 3 : mp - 9;
        uint256 year = yoe + era * 400 + (month <= 2 ? 1 : 0);
        return string.concat(year.toString(), "-", _two(month), "-", _two(day));
    }

    function _two(uint256 n) private pure returns (string memory) {
        return n < 10 ? string.concat("0", n.toString()) : n.toString();
    }

    /// Never reverts, so one side cannot block the other by refusing money.
    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount, gas: 100_000}("");
        if (!ok) {
            owed[to] += amount;
            emit Owed(to, amount);
        }
    }
}
