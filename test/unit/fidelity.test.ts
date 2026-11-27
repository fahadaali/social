import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftUser, regenerateUser } from '../../src/prompts/draft.ts';
import {
  fidelitySection,
  hasReferences,
  ideaDensity,
  LINKEDIN_MAX_WORDS_FULL,
  linkedinMaxWords,
} from '../../src/prompts/fidelity.ts';
import { reviseUser } from '../../src/prompts/revise.ts';
import { REVIEW_CRITERIA, reviewUser } from '../../src/prompts/review.ts';
import { checkDraftLimits, LINKEDIN_MAX_WORDS, type DraftContent } from '../../src/text.ts';

const words = (n: number) => Array.from({ length: n }, (_, i) => `كلمة${i}`).join(' ');

const outline = `- اللجان بلا صلاحيات مكتوبة
- المجلس يراجع التقارير ولا يقرأها
- الحل: ميثاق لكل لجنة
- مثال: لجنة المراجعة`;

const full = `${words(60)}.\n\n${words(50)}.\n\n${words(50)}.`;

test('ideaDensity: a short idea is an outline', () => {
  assert.equal(ideaDensity('مجالس الإدارة تخلط بين الرقابة والإدارة التنفيذية'), 'outline');
});

test('ideaDensity: short bullet heads are an outline even past the short threshold', () => {
  const long = `${outline}\n- ${words(6)}\n- ${words(7)}\n- ${words(8)}`;
  assert.equal(ideaDensity(long), 'outline');
});

test('ideaDensity: long text is full content, even as many bullets', () => {
  assert.equal(ideaDensity(full), 'full');
  const bullets = Array.from({ length: 20 }, (_, i) => `- ${words(8)} ${i}`).join('\n');
  assert.equal(ideaDensity(bullets), 'full');
});

test('ideaDensity: a paragraph with some detail sits in between', () => {
  assert.equal(ideaDensity(`${words(45)}.\n${words(30)}.`), 'normal');
});

test('hasReferences: links, articles and numbers', () => {
  assert.ok(hasReferences('انظر https://example.com'));
  assert.ok(hasReferences('المادة الخامسة من نظام الشركات'));
  assert.ok(hasReferences('ارتفعت النسبة إلى 40%'));
  assert.ok(!hasReferences('فكرة عامة عن الثقة في المجلس'));
});

test('fidelitySection: each density gets its own instructions, and all forbid dropping points', () => {
  assert.match(fidelitySection(outline), /فصّل كل رأس قلم/);
  assert.match(fidelitySection(full), /التحرير لا الكتابة من جديد/);
  for (const t of [outline, full, `${words(45)}.`]) assert.match(fidelitySection(t), /لا تختزل الفكرة في نقطة واحدة/);
  assert.match(fidelitySection('المادة 12 من نظام الشركات'), /انقلها بلفظها/);
  assert.doesNotMatch(fidelitySection('فكرة عامة'), /انقلها بلفظها/);
});

test('draft, regenerate and revise prompts carry the fidelity rules', () => {
  const idea = { id: 3, text: full, pillar: 'الحوكمة' };
  const draft: DraftContent = { x_segments: ['أ'], linkedin_text: 'ب', snap_script: ['ج'], needs_visual: false, visual_brief: null, notes: null };
  assert.match(draftUser(idea, []), /الأمانة لنص الفكرة/);
  assert.match(regenerateUser(idea, draft, []), /الأمانة لنص الفكرة/);
  assert.match(reviseUser(idea, draft, 'اختصر'), /لا تحذف من المسودة نقطة/);
});

test('LinkedIn word cap widens only for full content', () => {
  assert.equal(linkedinMaxWords(full), LINKEDIN_MAX_WORDS_FULL);
  assert.equal(linkedinMaxWords(outline), LINKEDIN_MAX_WORDS);
  assert.equal(linkedinMaxWords(null), LINKEDIN_MAX_WORDS);
  const c: DraftContent = {
    x_segments: ['أ'],
    linkedin_text: Array.from({ length: 400 }, () => 'قرار').join(' '),
    snap_script: ['1', '2', '3'],
    needs_visual: false,
    visual_brief: null,
    notes: null,
  };
  assert.equal(checkDraftLimits(c).length, 1);
  assert.deepEqual(checkDraftLimits(c, LINKEDIN_MAX_WORDS_FULL), []);
});

test('reviewer checks coverage against the idea when it is given', () => {
  assert.ok(REVIEW_CRITERIA.some((c) => c.id === 'coverage'));
  const c: DraftContent = { x_segments: ['أ'], linkedin_text: 'ب', snap_script: ['ج'], needs_visual: false, visual_brief: null, notes: null };
  assert.match(reviewUser(c, outline), /<idea>[\s\S]*اللجان بلا صلاحيات[\s\S]*<\/idea>/);
  assert.match(reviewUser(c), /لم تُرفق فكرة المالك/);
});
