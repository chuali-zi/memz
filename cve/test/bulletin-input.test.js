'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {parseSoftwareInventory} = require('../software-inventory');
const {interpretBulletinInput} = require('../bulletin-input');

const inventory = parseSoftwareInventory({software:[
  {name:'Atlas',version:'1.24',vendor:'Sample'}, {name:'Atlas Lite',version:'2.0'},
  {name:'Widget',version:'2.1'}, {name:'Widget',version:'3.1'}
]});
const read = value => interpretBulletinInput(value, inventory);

test('inventory evidence keeps planned, file-format and installed versions distinct', () => {
  const item = read({登记项:{软件:'atlas', 当前:'1.24'}, 备注:'计划升级到 1.26', schemaVersion:'2'}).requests[0];
  assert.equal(item.component.input_pointer, '/software/0');
  assert.equal(item.version, '1.24');
  assert.equal(item.name_pointer, '/登记项/软件');
  assert.equal(item.version_pointer, '/登记项/当前');
  assert.equal(read({x:{column_b:'Atlas', ver:'1.24'}}).requests[0].kind, 'inventory');
  assert.equal(read({软件:'Atlas 1.24'}).requests[0].component.version, '1.24');
  assert.equal(read('Atlas 1.24').requests[0].kind, 'inventory');
});
test('request fields cannot invent assets, replace installed versions or cross component boundaries', () => {
  assert.equal(read('Atlas 1.24.0').requests[0].reason, 'inventory_version_disagrees');
  assert.equal(read('Widget').requests[0].reason, 'several_inventory_entries');
  assert.equal(read('Alien 1.2').requests[0].reason, 'component_not_registered');
  assert.equal(read('1.24.0').requests[0].reason, 'software_name_needed');
  assert.equal(read({name:'Atlas', current:1.24}).requests[0].reason, 'version_text_needed');
  assert.equal(read({name:'Atlas', current:'1.24', version:'2'}).requests[0].reason, 'conflicting_fields');
  assert.deepEqual(read([{name:'Atlas'}, {ver:'1.24'}]).requests.map(x=>x.kind), ['inventory','clarify']);
  assert.deepEqual(read('Atla').requests[0].suggestions, ['Atlas','Atlas Lite']);
});
test('partial JSON preserves complete fields, with source location and explicit incomplete status', () => {
  const partial = read('{"条目":{"软件":"Atlas","当前":"1.24"}, "备注":"没写完');
  assert.equal(partial.partial, true);
  assert.equal(partial.requests[0].name_pointer, '/条目/软件');
  assert.equal(read('"软件":"Atlas","当前":"1.24"').requests[0].version, '1.24');
  assert.equal(read('{"软件":"At').requests[0].reason, 'incomplete_fields');
});
test('public descriptions work in ordinary text or JSON, and request work is bounded', () => {
  const text = '插件把密码写进了日志';
  assert.equal(read(text).requests[0].text, text);
  assert.equal(read({工单:{问题:text}}).requests[0].pointer, '/工单/问题');
  assert.deepEqual(read({软件:'Unlisted', 问题:text}).requests.map(x=>x.kind), ['clarify','description']);
  assert.throws(()=>read(Array(9).fill(text)), /INVALID_QUERY/);
});
