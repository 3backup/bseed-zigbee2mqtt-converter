'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zhc = require('zigbee-herdsman-converters');
const warnings = [];
zhc.setLogger({debug() {}, info() {}, warning: text => warnings.push(text), error: console.error});
const definition = require('./bseed_curtain_custom.js');
const prepared = zhc.prepareDefinition({...definition, externalConverterName: 'bseed_curtain_custom.js'});
class Device {
    constructor(ieeeAddr, manufacturerName = '_TZE204_ettzhnwk') {
        Object.assign(this, {ieeeAddr, manufacturerName, modelID: 'TS0601', type: 'Router', endpoints: [], applicationVersion: 74});
    }
}
class Endpoint {
    calls = [];
    ID = 1;
    deviceIeeeAddress = 'test';
    async command(...args) { this.calls.push(args); }
}
test('Only the exact manufacturer. Other Tuya devices keep their definitions', async () => {
    zhc.addExternalDefinition({...definition, externalConverterName: 'bseed_curtain_custom.js'});
    assert.equal((await zhc.findByDevice(new Device('one'))).model, 'TS0601_bseed_curtain');
    for (const other of ['_TZE200_2vfxweng','_TZE200_clm4gdw4','_TZE200_yenbr4om','_TEST_other']) {
        assert.notEqual((await zhc.findByDevice(new Device('two', other)))?.model, definition.model);
    }
});
test('UTC and local time, independent throttles, resume after 10s, no motor writes', t => {
    const now = Date.UTC(2025, 5, 1, 12, 0, 0);
    t.mock.timers.enable({apis: ['Date'], now});
    const endpoint = new Endpoint();
    const type = 'commandMcuSyncTime';
    const converter = prepared.fromZigbee.find(c => c.type.includes(type));
    function sync(addr) {
        const device = new Device(addr);
        return converter.convert(prepared, {device, type, endpoint, data:{payloadSize:92}}, () => {}, {}, {device});
    }
    for (let i=0; i<100; i++) sync('a');
    sync('b');
    assert.equal(endpoint.calls.length, 2);
    t.mock.timers.tick(10000);
    sync('a');
    assert.equal(endpoint.calls.length, 3);
    for(const [cluster,cmd,body] of endpoint.calls) {
        assert.equal(cluster, 'manuSpecificTuya');
        assert.equal(cmd, 'mcuSyncTime');
        assert.equal(body.payloadSize, 8);
        const b = Buffer.from(body.payload);
        assert.equal(b.length, 8);
        const utc = b.readUInt32BE();
        assert.equal(b.readUInt32BE(4), utc - new Date().getTimezoneOffset()*60);
    }
    assert.equal(Buffer.from(endpoint.calls[0][2].payload).readUInt32BE(), now/1000);
    assert.equal(Buffer.from(endpoint.calls[2][2].payload).readUInt32BE(), now/1000+10);
});
test('Only a persistent unicast time retry receives the missing ZCL acknowledgement', async t => {
    t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2025, 5, 1)});
    const endpoint = new Endpoint();
    const responses = [];
    endpoint.defaultResponse = async (...args) => { responses.push(args); };
    const device = new Device('retry');
    const type = 'commandMcuSyncTime';
    const converter = prepared.fromZigbee.find(c => c.type.includes(type));
    function send(tsn, disabled = false, groupID = 0, direction = 1) {
        const meta = {zclTransactionSequenceNumber: tsn, frameControl: {direction, disableDefaultResponse:disabled}};
        return converter.convert(prepared, {device, type, endpoint, data:{payloadSize:78}, groupID, meta}, () => {}, {}, {device});
    }
    for (let i=0; i<25; i++) { await send(69); t.mock.timers.tick(200); }
    assert.equal(responses.length, 0);
    await send(69);
    assert.deepEqual(responses, [[36,0,61184,69,{direction:0}]]);
    for (let i=0; i<50; i++) {
        t.mock.timers.tick(200);
        await send(69,true); await send(69,false,2); await send(69,false,0,0);
    }
    await send(69);
    assert.equal(responses.length, 1);
    for(let i=0; i<55; i++) { t.mock.timers.tick(200); await send(i%2); }
    assert.equal(responses.length, 1);
    assert.ok(endpoint.calls.every(c => c[1] === 'mcuSyncTime'));
});

const reportConverter = prepared.fromZigbee.find(c => c.type.includes('commandDataReport'));
const movement = prepared.toZigbee.find(c => c.key.includes('position'));
const number = (dp, value) => ({dp, datatype: 2, data: bytes(value)});
function bytes(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
const code = (dp, value) => ({dp, datatype: 4, data: Buffer.from([value])});
const report = (addr, points, state = {}) => reportConverter.convert(prepared, {
    device: new Device(addr), endpoint: new Endpoint(), type: 'commandDataReport', data: {dpValues: points},
}, () => {}, {}, {state});
const send = (ep, key, value, dir, message = {[key]: value}) =>
    movement.convertSet(ep, key, value, {state: {motor_direction: dir, position: 100}, message});

test('Simulated partial movement and return', async () => {
    const state = {motor_direction: 'reverse'};
    const timeline = [[3,100], [7,1], [1,2], [3,75], [1,1], [7,0], [1,0], [3,100], [1,1]];
    const actual = [];
    for (const [dp,v] of timeline) {
        const update = await report('reverse', [dp===3 ? number(dp,v) : code(dp,v)], state);
        if (update) actual.push(update);
    }
    assert.deepEqual(actual, [{position:0},{state:'OPEN'},{position:25},{state:'STOP'},
        {state:'CLOSE'},{position:0},{state:'STOP'}]);
});
test('DP3 is actual, DP2 and DP21 cannot forge arrival. Handle both frame orders', async () => {
    assert.equal(await report('new', [number(3, 10)]), undefined);
    assert.deepEqual(await report('new', [code(5, 1)]), {motor_direction:'reverse',position:90});
    assert.deepEqual(await report('other', [number(2, 100),number(3, 64),code(1,0),code(5,0),number(21,0)]),
        {position:64, state:'OPEN', motor_direction:'forward'});
    assert.deepEqual(await report('other', [code(5,0),number(3,0),number(2, 100)]), {motor_direction:'forward',position:0});
    assert.equal(await report('other', [number(2,0),number(21,80)], {motor_direction:'forward'}),undefined);
    assert.deepEqual(await report('other', [code(5,1)]),{motor_direction:'reverse'});
});
test('All 101 targets, both orientations. Exact endpoints always send one direction command, including repeat', async () => {
    for (const dir of ['forward','reverse']) {
        for (let pct=0; pct<=100; pct++) {
            const ep = new Endpoint();
            const raw = dir === 'reverse' ? 100-pct : pct;
            assert.equal(await send(ep,'position',pct,dir),undefined);
            assert.equal(ep.calls.length,1);
            const [cluster,cmd,body,options] = ep.calls[0];
            assert.equal(cluster,'manuSpecificTuya');
            assert.equal(cmd,'dataRequest');
            assert.equal(options.disableDefaultResponse,true);
            assert.deepEqual(body.dpValues, [raw===0 ? code(1,2) : raw===100 ? code(1,0) : number(2,raw)]);
            assert.deepEqual(await report(dir,[number(3,raw)],{motor_direction:dir}),{position:pct});
        }
    }
});
test('OPEN from halfway, STOP, OPEN again keeps both requests. No delayed action', async () => {
    for (const dir of ['forward','reverse']) {
        const ep = new Endpoint();
        for (const action of ['open','STOP','OPEN','CLOSE']) {
            await movement.convertSet(ep,'state',action,{state:{motor_direction:dir,position:50},message:{state:action}});
        }
        assert.deepEqual(ep.calls.map(call=>call[2].dpValues[0]),(dir === 'reverse' ? [2,1,2,0] : [0,1,0,2]).map(v=>code(1,v)));
        assert.equal(new Set(ep.calls.map(call=>call[2].seq)).size,4);
    }
});
test('STOP works with missing orientation and has priority over simultaneous target', async () => {
    const ep = new Endpoint();
    await send(ep,'state','STOP',undefined);
    await send(ep,'position',30,undefined,{position:30,state:'STOP'});
    assert.deepEqual(ep.calls.map(call=>call[2].dpValues[0]),[code(1,1),code(1,1)]);
});
test('Malformed and conflicting commands never initiate motion', async () => {
    const ep = new Endpoint();
    for(const v of [null,undefined,true,false,NaN,Infinity,-1,101,12.5,'',' ','0x01','20%',[]]) {
        await assert.rejects(send(ep,'position',v,'forward'));
    }
    await assert.rejects(send(ep,'state','UNKNOWN','forward'));
    await assert.rejects(send(ep,'state','OPEN',undefined));
    await assert.rejects(send(ep,'position',25,'reverse',{state:'OPEN',position:25}));
    await assert.rejects(send(ep,'state','OPEN','reverse',{state:'OPEN',motor_direction:'forward'}));
    assert.equal(ep.calls.length,0);
    await send(ep,'position','61.0','forward');
    assert.deepEqual(ep.calls[0][2].dpValues,[number(2,61)]);
});
test('Bad reports cannot set a position or stop. No DP6, DP102/103 or DP104 guesses', async () => {
    assert.equal(await report('invalid',undefined),undefined);
    assert.equal(await report('invalid',[null,code(1,3),code(3,0),number(3,101),number(3,0xffffffff),
        {dp:3,datatype:2,data:Buffer.of(0)},code(6,1),number(104,1),code(102,1),code(103,1)],{motor_direction:'reverse'}), undefined);
    assert.ok(!prepared.toZigbee.some(c=>c.key?.includes('calibration_time')));
    for (const ms of [15000,30000,45000,90000]) {
        assert.deepEqual(await report('test',[number(107,ms/1000),number(10,ms)]),{calibration_time:ms/1000});
    }
});
test('Read-only refresh uses dataQuery and transport errors propagate without retry', async () => {
    const ep = new Endpoint();
    await movement.convertGet(ep);
    assert.deepEqual(ep.calls,[['manuSpecificTuya','dataQuery',{},{disableDefaultResponse:true}]]);
    let calls=0;
    ep.command = async () => {calls++; throw Error('busy');};
    await assert.rejects(send(ep,'position',37,'reverse'), /busy/);
    assert.equal(calls,1);
});

test('Pending direction blocks movement except STOP. Group commands cannot assume an orientation', async () => {
    const ep = new Endpoint();
    ep.deviceIeeeAddress='change';
    const direction = prepared.toZigbee.find(c=>c.key.includes('motor_direction'));
    await direction.convertSet(ep,'motor_direction','reverse',{message:{motor_direction:'reverse'}});
    await assert.rejects(send(ep,'state','OPEN','forward'));
    await send(ep,'state','STOP','forward');
    assert.equal(await report('change',[number(3,60)],{motor_direction:'forward'}),undefined);
    assert.deepEqual(await report('change',[code(5,1)]),{motor_direction:'reverse',position:40});
    await send(ep,'state','OPEN','reverse');
    assert.deepEqual(ep.calls.map(call=>call[2].dpValues[0]),[code(5,1),code(1,1),code(1,2)]);
    ep.groupID = 10;
    await assert.rejects(send(ep,'state','OPEN','reverse'));
    await assert.rejects(send(ep,'position',60,'forward'));
    await assert.rejects(direction.convertSet(ep,'motor_direction','forward',{message:{}}));
    await send(ep,'state','STOP','forward');
    assert.equal(ep.calls.length,4);
});
test('A later direction report never reuses a stale position', async t => {
    t.mock.timers.enable({apis:['Date'],now:1000});
    assert.equal(await report('delayed',[number(3,30)]),undefined);
    t.mock.timers.tick(10000);
    assert.deepEqual(await report('delayed',[code(5,1)]), {motor_direction:'reverse'});
    assert.deepEqual(await report('delayed',[code(5,0)]), {motor_direction:'forward'});
});
test('Repeated report ACK, slow or rejected, cannot hold or replace a new position', async t => {
    t.mock.timers.enable({apis:['Date'],now:10000});
    const endpoint = new Endpoint();
    const responses = [];
    let release;
    endpoint.defaultResponse = (...args) => {
        responses.push(args);
        return responses.length===1 ? new Promise(resolve=>{release=resolve;}) : Promise.reject(Error('busy'));
    };
    const convert = (type='commandDataReport')=>reportConverter.convert(prepared,{
        device: new Device('report'), endpoint, type, data: {seq:230,dpValues:[number(3,65)]},
        meta:{zclTransactionSequenceNumber:0,frameControl:{direction:1,disableDefaultResponse:false}},
    },()=>{},{},{state:{motor_direction:'forward'}});
    for(let i=0; i<=50; i++){
        assert.deepEqual(convert(),{position:65});
        t.mock.timers.tick(200);
    }
    assert.deepEqual(responses,[[2,0,61184,0,{direction:0}],[2,0,61184,0,{direction:0}]]);
    for (const type of ['commandDataResponse','commandActiveStatusReport','commandActiveStatusReportAlt']) {
        assert.ok(reportConverter.type.includes(type));
        assert.deepEqual(convert(type),{position:65});
    }
    release();
    await Promise.resolve();
    assert.match(warnings.at(-1), /acknowledge a repeated BSEED/);
    assert.equal(endpoint.calls.length,0);
});
test('Unverified writes never send a calibration, lock, or color command', async () => {
    const ep = new Endpoint();
    for(const key of ['calibration_time','child_lock','on_color','off_color']) {
        const c = prepared.toZigbee.find(c=>c.key.includes(key));
        if (c) await assert.rejects(c.convertSet(ep,key,1,{message:{[key]:1}}));
    }
    assert.equal(ep.calls.length,0);
});

test('A failed direction write can be reconciled with an explicit read, never a timer alone', async t => {
    t.mock.timers.enable({apis:['Date'],now:5000});
    const ep = new Endpoint();
    ep.deviceIeeeAddress='recovery';
    const direction = prepared.toZigbee.find(c=>c.key.includes('motor_direction'));
    ep.command = async () => {throw Error('timeout');};
    await assert.rejects(direction.convertSet(ep,'motor_direction','reverse',{message:{motor_direction:'reverse'}}));
    ep.command = async () => {
        await report('recovery',[code(5,0)]);
        throw Error('get failed');
    };
    await assert.rejects(movement.convertGet(ep));
    delete ep.command;
    t.mock.timers.tick(15000);
    await report('recovery',[code(5,0)]);
    await assert.rejects(send(ep,'state','OPEN','forward'));
    await send(ep,'state','STOP','forward');
    await movement.convertGet(ep);
    await assert.rejects(send(ep,'state','OPEN','forward'));
    assert.equal(await report('recovery',[number(3,60)],{motor_direction:'forward'}),undefined);
    assert.deepEqual(await report('recovery',[code(5,0)]),{motor_direction:'forward',position:60});
    await send(ep,'state','OPEN','forward');
    assert.deepEqual(ep.calls.map(call=>call[1]),['dataRequest','dataQuery','dataRequest']);
    assert.deepEqual(ep.calls.at(-1)[2].dpValues,[code(1,0)]);
});
test('Retain two legacy numeric indicators', async () => {
    const flag = (dp,v) => ({dp,datatype:1,data:Buffer.of(v)});
    assert.deepEqual(await report('legacy',[flag(102,1),flag(103,0),number(104,3)]),{on_color:1,off_color:0});
    assert.equal(await report('legacy',[flag(103,2)]),undefined);
});

test('The independent seconds report covers a missing DP10 and HA discovery refresh is scoped', async () => {
    assert.deepEqual(await report('example',[number(107,90)]),{calibration_time:90});
    assert.deepEqual(await report('example',[number(10,40000),number(107,30)]),{calibration_time:40});
    const ep = new Endpoint();
    let changes=0;
    const meta={deviceExposesChanged:()=>{changes++;}};
    await movement.convertGet(ep,'position',meta);
    await movement.convertGet(ep,'state',meta);
    assert.equal(changes,1);
    ep.deviceIeeeAddress='another';
    await movement.convertGet(ep,'position',meta);
    assert.equal(changes,2);
    assert.ok(ep.calls.every(c=>c[1]==='dataQuery'));
    assert.equal(prepared.exposes.find(e=>e.name==='calibration_time').access,1);
});
test('A lost clock ACK neither rejects the converter nor starts motion', async t => {
    t.mock.timers.enable({apis:['Date'],now:5000});
    const endpoint = new Endpoint();
    endpoint.defaultResponse = async () => { throw Error('radio busy'); };
    const device = new Device('clock-ack');
    const type = 'commandMcuSyncTime';
    const converter = prepared.fromZigbee.find(c => c.type.includes(type));
    const meta = {zclTransactionSequenceNumber:1, frameControl:{direction:1,disableDefaultResponse:false}};
    for(let i=0;i<27;i++) {
        assert.equal(converter.convert(prepared,{device,type,endpoint,data:{payloadSize:69},meta},()=>{},{},{device}),undefined);
        t.mock.timers.tick(200);
    }
    await Promise.resolve();
    assert.match(warnings.at(-1),/clock request/);
    assert.deepEqual(endpoint.calls.map(x=>x[1]),['mcuSyncTime']);
});

test('A stale cache cannot reverse motion after a direction report', async () => {
    const ep = new Endpoint();
    ep.deviceIeeeAddress = 'cache-lag';
    await report('cache-lag', [code(5,1)]);
    await assert.rejects(send(ep,'state','OPEN','forward'), /Direction changed/);
    await assert.rejects(send(ep,'position',20,'forward'), /Direction changed/);
    assert.deepEqual(await report('cache-lag',[number(3,25)],{motor_direction:'forward'}),{position:75});
    assert.equal(ep.calls.length,0);
    await send(ep,'state','STOP','forward');
    await send(ep,'state','OPEN','reverse');
    assert.deepEqual(ep.calls.map(call=>call[2].dpValues[0]),[code(1,1),code(1,2)]);
});

test('Two direction changes cannot overlap, and other devices are independent', async () => {
    const ep = new Endpoint();
    ep.deviceIeeeAddress = 'pending-write';
    const direction = prepared.toZigbee.find(c=>c.key.includes('motor_direction'));
    await direction.convertSet(ep,'motor_direction','reverse',{message:{}});
    await assert.rejects(direction.convertSet(ep,'motor_direction','forward',{message:{}}),/Wait for/);
    await report('unrelated',[code(5,0)]);
    await assert.rejects(send(ep,'state','CLOSE','forward'));
    assert.equal(ep.calls.length,1);
    await report('pending-write',[code(5,1)]);
    await send(ep,'position',20,'reverse');
    assert.deepEqual(ep.calls.at(-1)[2].dpValues,[number(2,80)]);
});

test('Both legacy indicator properties are read-only', () => {
    for (const key of ['on_color','off_color']) {
        assert.equal(prepared.exposes.find(e=>e.name===key).access,1);
    }
});
