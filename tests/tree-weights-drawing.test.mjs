import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTree, assertAppendOnly, publicTreeNodes } from '../app/server/tree.mjs';
import {
  suggestedTenthsFromNumber, factorToHundredths, computeNewTenths, validateManualTenths,
} from '../app/server/weights.mjs';
import { availabilityFor, isEligible, chooseWeighted } from '../app/server/drawing.mjs';
import { daysBetweenKeys, addDaysKey, isLastDayOfMonth, isBeijingPeak, previousMonthKey, daysOfMonth } from '../app/server/util.mjs';
import { buildZip, readZip, crc32 } from '../app/server/archive.mjs';

test('tree parses canonical markdown and reports line numbers', () => {
  const tree = parseTree('- 高等数学\n  - 微分学\n    - 导数\n- 线性代数\n  - 矩阵\n');
  assert.equal(tree.nodes.length, 5);
  assert.deepEqual(tree.nodes[2].path, ['高等数学', '微分学', '导数']);
  assert.equal(tree.markdown, '- 高等数学\n  - 微分学\n    - 导数\n- 线性代数\n  - 矩阵\n');
  assert.equal(publicTreeNodes(tree).length, 5);

  assert.throws(() => parseTree('- 高等数学\n    - 跳级'), (e) => e.code === 'TREE_INDENT_JUMP' && e.details.line === 2);
  assert.throws(() => parseTree('- 高等数学\n  - 重复\n  - 重复'), (e) => e.code === 'TREE_DUPLICATE' && e.details.line === 3);
  assert.throws(() => parseTree('- 高等数学\n  - '), (e) => e.code === 'TREE_EMPTY_NODE' && e.details.line === 2);
  assert.throws(() => parseTree('not a tree'), (e) => e.code === 'TREE_SYNTAX');
  assert.throws(() => parseTree('   '), (e) => e.code === 'TREE_EMPTY');
});

test('tree append validation rejects removal, rename, move and reorder but allows insertion', () => {
  const oldTree = parseTree('- 高数\n  - 极限\n    - 重要极限\n  - 微分\n- 线代');
  const appended = parseTree('- 高数\n  - 极限\n    - 重要极限\n    - 新节点\n  - 微分\n- 线代\n- 新科目');
  assert.doesNotThrow(() => assertAppendOnly(oldTree, appended));
  const reordered = parseTree('- 高数\n  - 微分\n  - 极限\n    - 重要极限\n- 线代');
  assert.throws(() => assertAppendOnly(oldTree, reordered), (e) => e.code === 'TREE_APPEND_ONLY');
  const moved = parseTree('- 高数\n  - 极限\n  - 微分\n    - 重要极限\n- 线代');
  assert.throws(() => assertAppendOnly(oldTree, moved), (e) => e.code === 'TREE_APPEND_ONLY');
  assert.throws(() => assertAppendOnly(oldTree, parseTree('- 高数\n  - 极限\n    - 重要极限\n- 线代')), (e) => e.code === 'TREE_APPEND_ONLY');
});

test('weight rounding is half-up to 0.1 and respects multiplier table', () => {
  // 5.0 × 0.85 = 4.25 -> 4.3 (not floating-point 4.2)
  assert.equal(computeNewTenths(50, 'easy', 100), 43);
  // 5.0 × 0.95 = 4.75 -> 4.8
  assert.equal(computeNewTenths(50, 'ok', 100), 48);
  assert.equal(computeNewTenths(50, 'hint', 100), 55);
  // 5.0 × 1.25 = 6.25 -> 6.3
  assert.equal(computeNewTenths(50, 'lost', 100), 63);
  assert.equal(computeNewTenths(100, 'lost', 100), 100, 'clamped to 10.0');
  assert.equal(computeNewTenths(5, 'easy', 100), 5, 'clamped to 0.5');
  assert.equal(computeNewTenths(63, 'easy', 95), 51, '63 × 0.85 × 0.95 = 50.87 -> 51 tenths (5.1)');
  assert.equal(factorToHundredths(0.95), 95);
  assert.equal(factorToHundredths(1.05), 105);
  assert.equal(factorToHundredths(1.06), null);
  assert.equal(factorToHundredths(0.94), null);
  assert.equal(factorToHundredths('1.03'), 103);
  assert.equal(suggestedTenthsFromNumber(6.34), 63);
  assert.equal(suggestedTenthsFromNumber(20), 100);
  assert.equal(suggestedTenthsFromNumber(0.1), 5);
  assert.equal(suggestedTenthsFromNumber('abc'), null);
  assert.throws(() => validateManualTenths(101), (e) => e.code === 'WEIGHT_INVALID');
  assert.equal(validateManualTenths(63), 63);
});

test('isolation, upload date and A-Res selection', () => {
  const today = '2027-01-01';
  assert.equal(isEligible({ upload_date: today }, null, today), false, 'new upload cannot be drawn today');
  assert.equal(isEligible({ upload_date: '2026-12-31' }, null, today), true);
  assert.equal(isEligible({ upload_date: '2026-12-31' }, '2026-12-28', today), true, 'diff 4 -> eligible');
  assert.equal(isEligible({ upload_date: '2026-12-31' }, '2026-12-29', today), false, 'diff 3 -> still isolated');
  assert.equal(availabilityFor({ upload_date: '2026-12-31' }, null, today).label, '可抽');
  assert.equal(availabilityFor({ upload_date: today }, null, today).label, '明天才可抽');
  const iso = availabilityFor({ upload_date: '2026-12-31' }, '2026-12-30', today);
  assert.equal(iso.label, '隔离中');
  assert.equal(iso.availableDate, '2027-01-03');
  assert.equal(daysBetweenKeys('2026-12-28', '2027-01-01'), 4, 'Monday -> Friday');
  assert.equal(addDaysKey('2026-12-31', 1), '2027-01-01');

  // Same u for both: higher weight has higher u^(1/w), so it must win.
  const heavy = { id: 'heavy', weight_tenths: 100 };
  const light = { id: 'light', weight_tenths: 20 };
  const chosen = chooseWeighted([light, heavy], () => 0.5);
  assert.equal(chosen.question.id, 'heavy');
  assert.equal(chosen.eligibleCount, 2);
  assert.equal(chosen.eligibleWeightSumTenths, 120);
  assert.equal(chosen.probability, 100 / 120);
  assert.equal(chosen.algorithm, 'A-Res');
  // Low u for the light item can still upset the heavier item, as weighted random allows.
  const seq = [0.01, 0.99];
  const r = chooseWeighted([heavy, light], () => seq.shift());
  assert.equal(r.question.id, 'light');
});

test('materialized date helpers', () => {
  assert.equal(isLastDayOfMonth('2026-12-31'), true);
  assert.equal(isLastDayOfMonth('2026-12-30'), false);
  assert.equal(previousMonthKey('2027-01'), '2026-12');
  assert.equal(daysOfMonth('2026-12').length, 31);
  assert.equal(daysOfMonth('2028-02').length, 29);
  assert.equal(isBeijingPeak(new Date('2027-01-04T01:00:00Z')), true, 'Monday 09:00 Beijing');
  assert.equal(isBeijingPeak(new Date('2027-01-04T03:59:00Z')), true, '11:59');
  assert.equal(isBeijingPeak(new Date('2027-01-04T04:00:00Z')), false, '12:00 off peak');
  assert.equal(isBeijingPeak(new Date('2027-01-04T06:00:00Z')), true, '14:00 peak');
  assert.equal(isBeijingPeak(new Date('2027-01-03T02:00:00Z')), false, 'Sunday off peak');
});

test('ZIP round trip, UTF-8 names, CRC and unsafe paths', () => {
  const entries = [
    { name: 'manifest.json', data: '{"ok":true}\n' },
    { name: 'data/测试.txt', data: '你好，错题' },
    { name: 'data/small.bin', data: Buffer.from([1, 2, 3, 4, 5]) },
    { name: 'data/empty.txt', data: '' },
  ];
  const zip = buildZip(entries);
  assert.equal(zip.subarray(0, 2).toString('ascii'), 'PK');
  const read = readZip(zip);
  assert.equal(read.length, 4);
  assert.equal(read.find((e) => e.name === 'data/测试.txt').data.toString('utf8'), '你好，错题');
  assert.equal(read.find((e) => e.name === 'data/small.bin').data.length, 5);
  assert.equal(read.find((e) => e.name === 'data/empty.txt').data.length, 0);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.throws(() => buildZip([{ name: '../evil.txt', data: 'x' }]), (e) => e.code === 'ARCHIVE_PATH_INVALID');
  assert.throws(() => readZip(Buffer.from('not a zip')), (e) => e.code === 'ARCHIVE_INVALID');
  // Corrupt a byte inside the first entry's compressed payload -> CRC/inflate failure.
  const bad = Buffer.from(zip);
  const nameLen = bad.readUInt16LE(26);
  const compSize = bad.readUInt32LE(18);
  const dataStart = 30 + nameLen;
  assert.ok(compSize > 0);
  bad[dataStart + Math.floor(compSize / 2)] ^= 0xff;
  assert.throws(() => readZip(bad), (e) => e.code === 'ARCHIVE_INVALID');
});
