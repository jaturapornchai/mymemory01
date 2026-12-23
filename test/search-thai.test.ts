import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferredProject, isRuleQuery } from '../src/search.ts';
import { queryTerms } from '../src/thai.ts';

test('time questions require a province cue before adding loei', () => {
  const hasLoei = (q: string) => queryTerms(q).some(t => t.key === 'loei');
  for (const q of ['เมื่อไหร่', 'กี่ครั้ง', 'เคยไปตอนไหน']) assert.equal(hasLoei(q), false, q);
  for (const q of ['ไปเลยเมื่อไหร่', 'จังหวัดเลย', 'จ.เลย']) assert.equal(hasLoei(q), true, q);
});

test('budget cue must not span two Thai words', () => {
  for (const q of ['ส่งบิล', 'ลงบัญชี', 'วางบิล', 'ส่งบัญชี']) assert.equal(isRuleQuery(q), false, q);
  for (const q of ['ตั้งงบ', 'งบฯ', 'งบโฆษณา', 'งบประมาณ', 'ห้ามส่งบิล', 'budget']) assert.equal(isRuleQuery(q), true, q);
});

test('infer only a single unambiguous project, allowing hyphens and spaces', () => {
  const catalogue = ['memoryhub', 'project-champ', 'api'].map(name => ({ name, raw: ['d:/' + name] }));
  assert.equal(inferredProject('ค้นหา Memory Hub', catalogue), 'memoryhub');
  assert.equal(inferredProject('ตรวจ project-champ', catalogue), 'project-champ');
  assert.equal(inferredProject('memoryhub และ project-champ', catalogue), undefined);
  assert.equal(inferredProject('API', catalogue), undefined);
  assert.equal(inferredProject('memoryhub2', catalogue), undefined);
  catalogue[0].raw.push('c:/memoryhub');
  assert.equal(inferredProject('memoryhub', catalogue), undefined);
});
