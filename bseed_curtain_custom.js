const exposes = require('zigbee-herdsman-converters/lib/exposes');
const tuya = require('zigbee-herdsman-converters/lib/tuya');
const {presets: e, access: ea} = exposes;
const {logger} = require('zigbee-herdsman-converters/lib/logger');

// Use the standard Tuya clock handler without adding configure or polling hooks.
const clock = tuya.modernExtend.tuyaBase({timeStart: '1970'}).fromZigbee
    .find(c => c.type.includes('commandMcuSyncTime'));
// zigbee-herdsman 11.2.0 drops duplicate default responses indefinitely (#1873).
// Let the stack handle new requests. A long-running repeat needs the original
// transaction number, not a second motor command or a new clock transaction.
const requests = new Map();
function acknowledgeRetry(msg, command, sequence) {
    const tsn = msg.meta?.zclTransactionSequenceNumber;
    const frame = msg.meta?.frameControl;
    if (frame?.direction !== 1 || frame.disableDefaultResponse !== false ||
        !Number.isInteger(tsn) || tsn < 0 || tsn > 255 || msg.groupID) return;
    const key = `${msg.device.ieeeAddr}/${msg.endpoint.ID}/${command}`;
    const now = Date.now();
    const prev = requests.get(key);
    if (!prev || prev.tsn !== tsn || prev.sequence !== sequence ||
        now < prev.at || now - prev.seen > 2000) {
        requests.set(key, {tsn, sequence, seen: now, at: now});
        return;
    }
    prev.seen = now;
    if (now - prev.at < 5000) return;
    prev.at = now;
    // 0 = success, 0xef00 = Tuya, direction client to server.
    return msg.endpoint.defaultResponse(command, 0, 0xef00, tsn, {direction: 0});
}

const lastSync = new Map();
const syncTime = {
    cluster: 'manuSpecificTuya',
    type: ['commandMcuSyncTime'],
    convert(model, msg, publish, options, meta) {
        const key = msg.device.ieeeAddr;
        const now = Date.now();
        const last = lastSync.get(key);
        const ack = acknowledgeRetry(msg, 0x24, msg.data.payloadSize);
        if (ack) {
            ack.catch(() => logger.warning('Failed to acknowledge a repeated BSEED clock request', 'zhc:bseed'));
            return;
        }
        // Limit retries even if the coordinator is busy. Never rate-limit movement.
        if (last !== undefined && now >= last && now - last < 10000) return;
        lastSync.set(key, now);
        return clock.convert(model, msg, publish, options, meta);
    },
};

const states = ['OPEN', 'STOP', 'CLOSE'];
const directions = ['forward', 'reverse'];
const pendingPosition = new Map();
const pendingDirection = new Map();
const reportedDirection = new Map();
const discoveryRefreshed = new Set();

function integer(value, key, max) {
    if (typeof value === 'string' && /^\d+(?:\.0+)?$/.test(value.trim())) value = Number(value);
    if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError(`Invalid ${key}`);
    return value;
}

function enumCode(options, value, key) {
    const index = options.indexOf(value);
    if (index < 0) throw new RangeError(`Invalid ${key}`);
    return index;
}

// The physical end corresponding to raw 100 differs between the two motor directions.
function oriented(value, max, direction) {
    if (!directions.includes(direction)) throw new Error('Refresh motor direction before moving');
    return direction === 'reverse' ? max - value : value;
}

function motionCode(code, direction) {
    return code === 1 ? 1 : oriented(code, 2, direction);
}

const reports = {
    cluster: 'manuSpecificTuya',
    type: ['commandDataReport', 'commandDataResponse', 'commandActiveStatusReport', 'commandActiveStatusReportAlt'],
    convert(model, msg, publish, options, meta) {
        const points = msg.data?.dpValues;
        if (!Array.isArray(points)) return;
        const key = msg.device.ieeeAddr;
        const result = {};
        let rawPosition, rawState;
        for (const point of points) {
            if (!point || !Buffer.isBuffer(point.data)) continue;
            const {dp, datatype, data} = point;
            if (datatype === tuya.dataTypes.enum && data.length === 1) {
                const code = data[0];
                if (dp === 1 && states[code]) rawState = code;
                if (dp === 5 && directions[code]) result.motor_direction = directions[code];
                if (dp === 20 && code <= 2) result.led_mode = code;
                if (dp === 101 && code <= 2) result.backlight = code;
            } else if (datatype === tuya.dataTypes.bool && data.length === 1 && data[0] <= 1) {
                // Keep the legacy field names for these two raw indicators.
                if (dp === 102) result.on_color = data[0];
                if (dp === 103) result.off_color = data[0];
            } else if (datatype === tuya.dataTypes.number && data.length === 4) {
                const value = data.readUInt32BE();
                // DP2 is the requested target. Only DP3 reports the controller's position.
                if (dp === 3 && value <= 100) rawPosition = value;
                // DP10 encodes milliseconds. DP107 can provide a fallback in seconds.
                if (dp === 10 && value > 0 && value <= 3600000) result.calibration_time = value / 1000;
                if (dp === 107 && value > 0 && value <= 3600) result.calibration_time ??= value;
            }
        }
        // Only pair a waiting position with the next direction from this query.
        // Never reinterpret a previously published position on a direction change.
        const direction = result.motor_direction ?? reportedDirection.get(key) ?? meta.state?.motor_direction;
        if (result.motor_direction !== undefined) {
            reportedDirection.set(key, direction);
            const pending = pendingDirection.get(key);
            // Reconcile an uncertain write only with a real report after an explicit refresh.
            const age = Date.now() - pending?.refreshAt;
            if (pending?.expected === direction || (age >= 0 && age < 10000)) pendingDirection.delete(key);
            const saved = pendingPosition.get(key);
            pendingPosition.delete(key);
            if (saved && Date.now() >= saved.at && Date.now() - saved.at < 5000) rawPosition ??= saved.value;
        }
        if (rawState === 1 || (rawState !== undefined && directions.includes(direction) && !pendingDirection.has(key))) {
            result.state = states[motionCode(rawState, direction)];
        }
        if (rawPosition !== undefined) {
            if (directions.includes(direction) && !pendingDirection.has(key)) {
                pendingPosition.delete(key);
                result.position = oriented(rawPosition, 100, direction);
            } else {
                pendingPosition.set(key, {value: rawPosition, at: Date.now()});
            }
        }
        if (msg.type === 'commandDataReport' && Number.isInteger(msg.data.seq)) {
            // Do not wait on radio delivery before publishing a fresh position.
            const ack = acknowledgeRetry(msg, 0x02, msg.data.seq);
            ack?.catch(() => logger.warning('Failed to acknowledge a repeated BSEED report', 'zhc:bseed'));
        }
        if (Object.keys(result).length) return result;
    },
};

const movement = {
    key: ['state', 'position'],
    async convertSet(entity, key, value, meta) {
        const direction = meta.state?.motor_direction;
        const message = meta.message ?? {};
        const requested = message.state ?? (key === 'state' ? value : undefined);
        if (typeof requested === 'string' && requested.trim().toUpperCase() === 'STOP') {
            await tuya.sendDataPointEnum(entity, 1, 1);
            return;
        }
        if (entity.groupID !== undefined || pendingDirection.has(entity.deviceIeeeAddress)) {
            throw new Error('Movement requires one device with a confirmed direction');
        }
        // A report may arrive before the integration updates its state cache.
        const confirmed = reportedDirection.get(entity.deviceIeeeAddress);
        if (confirmed !== undefined && confirmed !== direction) {
            throw new Error('Direction changed. Refresh the device before moving');
        }
        if (message.motor_direction !== undefined || (message.state !== undefined && message.position !== undefined)) {
            throw new Error('Use one movement command at a time, separate from motor settings');
        }
        if (key === 'state') {
            const state = typeof value === 'string' ? value.trim().toUpperCase() : value;
            await tuya.sendDataPointEnum(entity, 1, motionCode(enumCode(states, state, key), direction));
        } else if (key === 'position') {
            const target = integer(value, key, 100);
            if (target === 0 || target === 100) {
                // Send an explicit endpoint command even when the last estimate equals the target.
                await tuya.sendDataPointEnum(entity, 1, motionCode(target === 100 ? 0 : 2, direction));
            } else {
                await tuya.sendDataPointValue(entity, 2, oriented(target, 100, direction));
            }
        } else {
            throw new Error('Unsupported motor command');
        }
        // Do not publish a target as a real position or schedule a delayed retry.
    },
    async convertGet(entity, key, meta) {
        if (entity.groupID !== undefined) throw new Error('Refresh one device at a time');
        // On first manual /get after a hot reload, migrate discovery from the old
        // 0..100 number to the read-only duration sensor for just this device.
        if (meta?.deviceExposesChanged && !discoveryRefreshed.has(entity.deviceIeeeAddress)) {
            discoveryRefreshed.add(entity.deviceIeeeAddress);
            meta.deviceExposesChanged();
        }
        const pending = pendingDirection.get(entity.deviceIeeeAddress);
        if (pending) {
            pendingPosition.delete(entity.deviceIeeeAddress);
            delete pending.refreshAt;
        }
        await entity.command('manuSpecificTuya', 'dataQuery', {}, {disableDefaultResponse: true});
        // Only accept reconciliation after a successful send. Reports use their own sequence.
        if (pending) pending.refreshAt = Date.now();
    },
};

const settings = {
    async convertSet(entity, key, value, meta) {
        if (key === 'motor_direction') {
            if (entity.groupID !== undefined || meta.message?.state !== undefined || meta.message?.position !== undefined) {
                throw new Error('Change motor direction separately');
            }
            if (pendingDirection.has(entity.deviceIeeeAddress)) {
                throw new Error('Wait for a direction report or refresh the device');
            }
            const code = enumCode(directions, value, key);
            pendingPosition.delete(entity.deviceIeeeAddress);
            pendingDirection.set(entity.deviceIeeeAddress, {expected: value});
            await tuya.sendDataPointEnum(entity, 5, code);
        } else if (key === 'on_color' || key === 'off_color') {
            throw new Error('Unverified color setting: this unit reports a boolean, not a color code');
        } else if (key === 'led_mode' || key === 'backlight') {
            await tuya.sendDataPointEnum(entity, key === 'backlight' ? 101 : 20, integer(value, key, 2));
        } else {
            throw new Error('Unsupported setting');
        }
    },
};

// Do not write DP6 as "seconds". DP102/103 are booleans and DP104 is a number,
// not the color and child-lock enums used by the former definition.
module.exports = {
    fingerprint: [{modelID: 'TS0601', manufacturerName: '_TZE204_ettzhnwk'}],
    model: 'TS0601_bseed_curtain',
    vendor: 'BSEED',
    description: 'BSEED Zigbee curtain switch',
    fromZigbee: [syncTime, reports],
    toZigbee: [movement, ...['motor_direction', 'led_mode', 'backlight', 'on_color', 'off_color'].map(key => ({...settings, key: [key]}))],
    exposes: [
        e.enum('state', ea.ALL, ['OPEN', 'CLOSE', 'STOP']),
        e.numeric('position', ea.ALL).withUnit('%').withValueMin(0).withValueMax(100).withValueStep(1),
        e.enum('motor_direction', ea.STATE_SET, directions),
        e.numeric('calibration_time', ea.STATE).withUnit('s').withDescription('Stored travel duration, not measured travel'),
        e.enum('led_mode', ea.STATE_SET, [0, 1, 2]).withDescription('LED mode: 0=off, 1=on, 2=status'),
        // Retain the original numeric entities. Block unsupported writes.
        e.numeric('on_color', ea.STATE).withValueMin(0).withValueMax(1).withDescription('Legacy DP102. Color writes unavailable'),
        e.numeric('off_color', ea.STATE).withValueMin(0).withValueMax(1).withDescription('Legacy DP103. Color writes unavailable'),
        e.numeric('backlight', ea.STATE_SET).withValueMin(0).withValueMax(2).withDescription('Backlight brightness'),
    ],
};
