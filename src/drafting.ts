// الصياغة: مسودة جديدة، وصياغة من الصفر، والتعديل وفق الملاحظات (SPEC §7 و§10).

import { claudeErrorMessage, claudeJson, type ClaudeMessage } from './claude.ts';
import { PILLARS_MD, VOICE_MD } from './content.ts';
import { remaining, type Ctx } from './context.ts';
import {
  deleteState,
  getDraft,
  getJsonState,
  getIdea,
  insertDraft,
  recentPublished,
  replaceDraftContent,
  setIdeaStatus,
  setState,
  updateDraft,
  type Draft,
  type Idea,
} from './db.ts';
import { accountId, draftModel, PLATFORMS, styleReviewEnabled, type Env, type Platform } from './env.ts';
import { CB, isEditable, previewKeyboard, renderPreview, retryKeyboard } from './preview.ts';
import { DRAFT_MAX_TOKENS, DRAFT_SCHEMA, draftUser, fixViolationsTurn, regenerateUser, type IdeaInput, type RecentPost } from './prompts/draft.ts';
import {
  parseReview,
  REVIEW_MAX_TOKENS,
  REVIEW_SCHEMA,
  reviewFixTurn,
  reviewSystemPrompt,
  reviewUser,
  type StyleReview,
} from './prompts/review.ts';
import { REVISE_HISTORY_MAX, reviseUser } from './prompts/revise.ts';
import { linkedinMaxWords } from './prompts/fidelity.ts';
import { writerSystemPrompt } from './prompts/shared.ts';
import { clearKeyboard, editMessageText, sendMessage } from './telegram.ts';
import { checkStyle, requestedPhrases, similarity } from './style.ts';
import { checkDraftLimits, parseDraftContent, type DraftContent, type Violation } from './text.ts';

export const reviseNotesKey = (draftId: number) => `revise_notes:${draftId}`;
/** ملاحظات المالك السابقة على المسودة، ليعرف النموذج أنه طلب التعديل من قبل. */
export const reviseHistoryKey = (draftId: number) => `revise_history:${draftId}`;

/** تعديل يبقي النص بهذا التشابه أو أكثر يُعدّ إعادة للمسودة كما هي (src/style.ts similarity). */
export const UNCHANGED_SIMILARITY = 0.95;

/** المنصات المفعّلة افتراضياً: ما ضُبط له معرّف حساب، أو كلتاهما إن لم يُضبط شيء بعد. */
export function defaultPlatforms(env: Env): Platform[] {
  const configured = PLATFORMS.filter((p) => accountId(env, p) !== null);
  return configured.length ? configured : [...PLATFORMS];
}

function callWriter(ctx: Ctx, messages: ClaudeMessage[], label: string): Promise<DraftContent> {
  return claudeJson(ctx.env, {
    model: draftModel(ctx.env),
    system: writerSystemPrompt(VOICE_MD, PILLARS_MD),
    cacheSystem: true,
    messages,
    schema: DRAFT_SCHEMA,
    maxTokens: DRAFT_MAX_TOKENS,
    deadline: ctx.deadline,
    parse: parseDraftContent,
    label,
  });
}

interface CheckOptions {
  /** عبارات ممنوعة طلبها المالك بنصه في ملاحظاته، فلا يُعاد الطلب بسببها (تبقى تنبيهاً في المعاينة). */
  allowed?: readonly string[];
  /** مخالفات خاصة بالمهمة (مثل تعديل لم يغيّر شيئاً)، تُعامل كمخالفات الأسلوب. */
  extra?: (c: DraftContent) => Violation[];
  /** نص الفكرة: يحدد حد كلمات لينكدن (المحتوى شبه الجاهز أطول)، ويُعرض على المدقّق ليتحقق من تغطية نقاطها. */
  ideaText?: string | null;
}

/** مخالفات تستدعي إعادة الطلب: الطول المانع للنشر، والأسلوب، وما تضيفه المهمة. */
function retryViolations(c: DraftContent, opts: CheckOptions): Violation[] {
  return [...checkStyle(c, opts.allowed), ...(opts.extra?.(c) ?? [])];
}

/** الأولوية لمخالفات الطول المانعة للنشر، ثم لبقية المخالفات. الأقل أفضل. */
const score = (c: DraftContent, opts: CheckOptions) =>
  checkDraftLimits(c, linkedinMaxWords(opts.ideaText)).filter((v) => v.hard).length * 100 + retryViolations(c, opts).length;

/**
 * توليد ثم تحقق برمجي (SPEC §10): الأطوال، والعبارات الممنوعة في دليل الأسلوب، وما تضيفه المهمة.
 * عند مخالفة تمنع النشر (تغريدة أطول من حد X مثلاً) أو عبارة ممنوعة أو تعديل لم يغيّر النص،
 * يُعاد الطلب مرة واحدة مع ذكر الخطأ — إن كان الوقت المتبقي يكفي، وإلا تُعرض المسودة مع التنبيه.
 */
async function generateChecked(ctx: Ctx, messages: ClaudeMessage[], label: string, opts: CheckOptions = {}): Promise<DraftContent> {
  const started = Date.now();
  const first = await callWriter(ctx, messages, label);
  const violations = checkDraftLimits(first, linkedinMaxWords(opts.ideaText));
  const styleViolations = retryViolations(first, opts);
  if (!violations.some((v) => v.hard) && styleViolations.length === 0) return first;

  const firstDuration = Date.now() - started;
  if (remaining(ctx) < firstDuration * 1.2 + 4_000) {
    console.warn(JSON.stringify({ evt: 'fix_skipped_no_time', label, left: remaining(ctx) }));
    return first;
  }
  try {
    const turn = fixViolationsTurn(first, [...violations, ...styleViolations]);
    const second = await callWriter(ctx, [...messages, ...turn], `${label}_fix`);
    return score(second, opts) <= score(first, opts) ? second : first;
  } catch (err) {
    console.warn(JSON.stringify({ evt: 'fix_failed', label, err: err instanceof Error ? err.message : 'unknown' }));
    return first;
  }
}

// ---------- مدقّق الأسلوب (src/prompts/review.ts) ----------

/** أقل وقت متبقٍّ نبدأ معه مراجعة؛ دونه تُعرض المسودة بلا مراجعة (كما في مسار waitUntil القصير). */
const MIN_REVIEW_MS = 20_000;

/** مراجعة واحدة؛ لا ترمي: الفشل أو ضيق الوقت يعني «بلا مراجعة» ولا يمنع عرض المسودة. */
async function reviewStyle(ctx: Ctx, content: DraftContent, label: string, ideaText?: string | null): Promise<StyleReview | null> {
  if (!styleReviewEnabled(ctx.env) || remaining(ctx) < MIN_REVIEW_MS) return null;
  try {
    const review = await claudeJson(ctx.env, {
      model: draftModel(ctx.env),
      system: reviewSystemPrompt(VOICE_MD),
      cacheSystem: true,
      messages: [{ role: 'user', content: reviewUser(content, ideaText) }],
      schema: REVIEW_SCHEMA,
      maxTokens: REVIEW_MAX_TOKENS,
      deadline: ctx.deadline,
      parse: parseReview,
      label,
    });
    console.log(JSON.stringify({ evt: 'style_review', label, passed: review.passed, total: review.total, failed: review.failed.map((f) => f.id) }));
    return review;
  } catch (err) {
    console.warn(JSON.stringify({ evt: 'style_review_failed', label, err: err instanceof Error ? err.message.slice(0, 160) : 'unknown' }));
    return null;
  }
}

/** ترتيب نسختين بعد المراجعة: المخالفات المانعة، ثم الآلية (الأسلوب والتعديل الذي لم يغيّر شيئاً)، ثم بنود المدقّق. */
const reviewedScore = (c: DraftContent, r: StyleReview, opts: CheckOptions) => score(c, opts) * 10 + r.failed.length;

/**
 * توليد وتحقق آلي (generateChecked)، ثم مراجعة الأسلوب. إن سقطت بنود، تُعاد الكتابة مرة واحدة بالبنود الساقطة
 * وأدلتها، وتُراجع النسخة الجديدة، وتُختار الأفضل. لا يُبدأ ما لا يكفيه الوقت.
 */
async function writeReviewed(
  ctx: Ctx,
  messages: ClaudeMessage[],
  label: string,
  opts: CheckOptions = {},
): Promise<{ content: DraftContent; review: StyleReview | null }> {
  const started = Date.now();
  const first = await generateChecked(ctx, messages, label, opts);
  const writeMs = Date.now() - started;
  const reviewStarted = Date.now();
  const review = await reviewStyle(ctx, first, `${label}_review`, opts.ideaText);
  if (!review || review.failed.length === 0) return { content: first, review };

  const reviewMs = Date.now() - reviewStarted;
  // نسخة واحدة ومراجعتها؛ زمن الكتابة الأولى قد يشمل محاولة تصحيح، فهو تقدير متحفظ
  if (remaining(ctx) < (writeMs + reviewMs) * 1.2 + 4_000) {
    console.warn(JSON.stringify({ evt: 'review_fix_skipped_no_time', label, left: remaining(ctx) }));
    return { content: first, review };
  }
  try {
    const second = await callWriter(ctx, [...messages, ...reviewFixTurn(first, review)], `${label}_review_fix`);
    const secondReview = await reviewStyle(ctx, second, `${label}_review2`, opts.ideaText);
    if (!secondReview) return { content: first, review };
    return reviewedScore(second, secondReview, opts) <= reviewedScore(first, review, opts)
      ? { content: second, review: secondReview }
      : { content: first, review };
  } catch (err) {
    console.warn(JSON.stringify({ evt: 'review_fix_failed', label, err: err instanceof Error ? err.message : 'unknown' }));
    return { content: first, review };
  }
}

async function recentForPrompt(env: Env): Promise<RecentPost[]> {
  const drafts = await recentPublished(env.DB, 5);
  return drafts.map((d) => ({ first_tweet: d.x_segments[0] ?? d.linkedin_text }));
}

function ideaInput(idea: Idea | null, draft?: Draft): IdeaInput {
  if (idea) return { id: idea.id, text: idea.text, pillar: idea.pillar };
  // احتياط لمسودة بلا فكرة: نصها يمثّل الفكرة
  return { id: 0, text: draft ? `${draft.x_segments.join('\n')}\n\n${draft.linkedin_text}` : '', pillar: null };
}

/**
 * يعرض المعاينة: يعدّل رسالة «جاري الصياغة…» بالنتيجة، ويقسّمها عند تجاوز حد تيليجرام
 * مع إبقاء الأزرار في الرسالة الأخيرة، ثم يزيل أزرار المعاينة السابقة.
 */
export async function showPreview(ctx: Ctx, draft: Draft, idea: Idea | null, placeholderId?: number): Promise<void> {
  const chunks = renderPreview(draft, idea);
  const kb = previewKeyboard(draft);
  const keyboard = kb.inline_keyboard.length ? kb : undefined;
  let lastId = placeholderId ?? 0;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const text = chunks[i] ?? '';
    if (i === 0 && placeholderId) {
      await editMessageText(ctx.env, ctx.chatId, placeholderId, text, isLast ? keyboard : undefined);
    } else {
      const msg = await sendMessage(ctx.env, ctx.chatId, text, isLast ? keyboard : undefined);
      lastId = msg.message_id;
    }
  }
  if (draft.telegram_message_id && draft.telegram_message_id !== lastId) {
    await clearKeyboard(ctx.env, ctx.chatId, draft.telegram_message_id);
  }
  await updateDraft(ctx.env.DB, draft.id, { telegram_message_id: lastId });
}

async function failPlaceholder(ctx: Ctx, placeholderId: number, err: unknown, retryData: string): Promise<void> {
  console.error(JSON.stringify({ evt: 'drafting_failed', err: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown' }));
  await editMessageText(
    ctx.env,
    ctx.chatId,
    placeholderId,
    `❌ تعذّرت الصياغة: ${claudeErrorMessage(err)}`,
    retryKeyboard(retryData),
  );
}

/** «عرض» من /queue أو التذكير: يعيد إرسال معاينة المسودة بأزرار حالتها الحالية. */
export async function resendPreview(ctx: Ctx, draftId: number): Promise<void> {
  const draft = await getDraft(ctx.env.DB, draftId);
  if (!draft) {
    await sendMessage(ctx.env, ctx.chatId, `لم أجد المسودة #${draftId}.`);
    return;
  }
  const idea = draft.idea_id ? await getIdea(ctx.env.DB, draft.idea_id) : null;
  await showPreview(ctx, draft, idea);
}

// ---------- عمل الصياغة: يبدأ في الـ webhook وينتهي في الطابور (NOTES.md القسم 3) ----------

/**
 * ما يلزم لإكمال الصياغة بعد إرسال رسالة «جاري الصياغة…». يُرسل إلى الطابور، فتُصاغ المسودة بمهلة
 * دقائق بدل 30 ثانية في waitUntil. وتبقى بقية التفاعلات في waitUntil، فلا تنتظر خلف صياغة طويلة.
 */
export type DraftJob = { chatId: number; placeholderId: number } & (
  | { kind: 'formulate'; ideaId: number; angle?: string }
  | { kind: 'regenerate'; draftId: number }
  | { kind: 'revise'; draftId: number; notes: string }
);

/** زر «أعد المحاولة» لعمل صياغة. */
export function draftJobRetry(job: DraftJob): string {
  if (job.kind === 'formulate') return CB.retry('f', job.ideaId);
  return CB.retry(job.kind === 'regenerate' ? 'g' : 'e', job.draftId);
}

/** يرسل العمل إلى الطابور، أو ينفّذه هنا إن لم يُربط الطابور (معاينات الفروع) أو رُفض الإرسال. */
async function dispatch(ctx: Ctx, job: DraftJob): Promise<void> {
  if (ctx.env.JOBS) {
    try {
      await ctx.env.JOBS.send(job);
      return;
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'enqueue_failed', kind: job.kind, err: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  await runDraftJob(ctx, job);
}

/** يكمل الصياغة ويعرض المعاينة مكان رسالة «جاري الصياغة…». لا يرمي: الفشل يظهر فيها مع زر إعادة المحاولة. */
export async function runDraftJob(ctx: Ctx, job: DraftJob): Promise<void> {
  try {
    if (job.kind === 'formulate') await finishFormulate(ctx, job);
    else await finishRewrite(ctx, job);
  } catch (err) {
    await failPlaceholder(ctx, job.placeholderId, err, draftJobRetry(job));
  }
}

async function finishFormulate(ctx: Ctx, job: Extract<DraftJob, { kind: 'formulate' }>): Promise<void> {
  const idea = await getIdea(ctx.env.DB, job.ideaId);
  if (!idea) {
    await editMessageText(ctx.env, ctx.chatId, job.placeholderId, `لم أجد الفكرة #${job.ideaId}.`);
    return;
  }
  const recent = await recentForPrompt(ctx.env);
  const { content, review } = await writeReviewed(ctx, [{ role: 'user', content: draftUser(ideaInput(idea), recent, job.angle) }], 'draft', {
    ideaText: idea.text,
  });
  const draft = await insertDraft(ctx.env.DB, idea.id, content, defaultPlatforms(ctx.env), review);
  if (idea.status === 'new') await setIdeaStatus(ctx.env.DB, idea.id, 'drafted');
  await showPreview(ctx, draft, { ...idea, status: idea.status === 'new' ? 'drafted' : idea.status }, job.placeholderId);
}

/** تعديل أعاد المسودة كما هي تقريباً: ملاحظات المالك لم تُنفَّذ. */
function unchangedViolation(before: DraftContent, after: DraftContent): Violation[] {
  const sim = similarity(before, after);
  if (sim < UNCHANGED_SIMILARITY) return [];
  return [
    {
      hard: false,
      message: `المسودة المعادة تطابق المسودة الحالية بنسبة ${Math.round(sim * 100)}%، فالأرجح أن ملاحظات المالك لم تُنفَّذ. نفّذها الآن تنفيذاً يظهر في النص، وإن كانت عن الصياغة أو الأسلوب فأعد كتابة الجمل نفسها بعبارات وبناء جديدين. أما إن كانت تطلب تغييراً صغيراً محدداً ونفّذته، فأبقِ المسودة كما هي.`,
    },
  ];
}

/** إن بقي النص كما هو بعد إعادة المحاولة، يُنبَّه المالك في المعاينة بدل أن يظن أن التعديل تم. */
function markUnchanged(before: DraftContent, after: DraftContent): DraftContent {
  const sim = similarity(before, after);
  if (sim < UNCHANGED_SIMILARITY) return after;
  const warn = `تغيّر النص قليلاً جداً عن النسخة السابقة (تطابق ${Math.round(sim * 100)}%). إن لم يكن هذا ما طلبته، فجرّب «🔁 صياغة جديدة» أو اذكر الموضع المطلوب تغييره.`;
  return { ...after, notes: after.notes ? `${warn}\n${after.notes}` : warn };
}

/** صياغة جديدة أو تعديل وفق الملاحظات. المسودة تُقرأ من جديد لأنها قد تتغيّر وهي في الطابور. */
async function finishRewrite(ctx: Ctx, job: Extract<DraftJob, { kind: 'regenerate' | 'revise' }>): Promise<void> {
  const revise = job.kind === 'revise';
  const unchanged = `تغيّرت حالة المسودة #${job.draftId} فلم ${revise ? 'تُعدَّل' : 'تُحدَّث'}.`;
  const draft = await getDraft(ctx.env.DB, job.draftId);
  if (!draft || !isEditable(draft)) {
    await editMessageText(ctx.env, ctx.chatId, job.placeholderId, unchanged);
    return;
  }
  const idea = draft.idea_id ? await getIdea(ctx.env.DB, draft.idea_id) : null;
  const history = revise ? ((await getJsonState<string[]>(ctx.env.DB, reviseHistoryKey(draft.id))) ?? []) : [];
  const written = revise
    ? await writeReviewed(ctx, [{ role: 'user', content: reviseUser(idea, draft, job.notes, history) }], 'revise', {
        allowed: requestedPhrases(job.notes),
        extra: (c) => unchangedViolation(draft, c),
        ideaText: idea?.text ?? null,
      })
    : await writeReviewed(
        ctx,
        [{ role: 'user', content: regenerateUser(ideaInput(idea, draft), draft, await recentForPrompt(ctx.env)) }],
        'regenerate',
        { ideaText: idea?.text ?? null },
      );
  const content = revise ? markUnchanged(draft, written.content) : written.content;
  const updated = await replaceDraftContent(ctx.env.DB, draft.id, content, written.review);
  if (!updated) {
    await editMessageText(ctx.env, ctx.chatId, job.placeholderId, unchanged);
    return;
  }
  if (revise) {
    await deleteState(ctx.env.DB, reviseNotesKey(draft.id));
    const next = [...history, job.notes].slice(-REVISE_HISTORY_MAX);
    await setState(ctx.env.DB, reviseHistoryKey(draft.id), JSON.stringify(next));
  }
  await showPreview(ctx, updated, idea, job.placeholderId);
}

/** «صُغها الآن» / «صُغها»: مسودة جديدة من فكرة، مع زاوية اختيارية من الخطة. */
export async function formulateIdea(ctx: Ctx, ideaId: number, angle?: string): Promise<void> {
  const idea = await getIdea(ctx.env.DB, ideaId);
  if (!idea) {
    await sendMessage(ctx.env, ctx.chatId, `لم أجد الفكرة #${ideaId}.`);
    return;
  }
  const placeholder = await sendMessage(ctx.env, ctx.chatId, `⏳ جاري الصياغة… (الفكرة #${idea.id})`);
  await dispatch(ctx, { kind: 'formulate', chatId: ctx.chatId, placeholderId: placeholder.message_id, ideaId: idea.id, ...(angle ? { angle } : {}) });
}

async function loadEditable(ctx: Ctx, draftId: number): Promise<Draft | null> {
  const draft = await getDraft(ctx.env.DB, draftId);
  if (!draft) {
    await sendMessage(ctx.env, ctx.chatId, `لم أجد المسودة #${draftId}.`);
    return null;
  }
  if (!isEditable(draft)) {
    await sendMessage(ctx.env, ctx.chatId, `لا يمكن تعديل المسودة #${draftId} في حالتها الحالية.`);
    return null;
  }
  return draft;
}

/** 🔁 صياغة جديدة من الصفر بزاوية مختلفة. ترفع رقم النسخة. */
export async function regenerateDraft(ctx: Ctx, draftId: number): Promise<void> {
  const draft = await loadEditable(ctx, draftId);
  if (!draft) return;
  const placeholder = await sendMessage(ctx.env, ctx.chatId, `⏳ جاري صياغة جديدة للمسودة #${draft.id}…`);
  await dispatch(ctx, { kind: 'regenerate', chatId: ctx.chatId, placeholderId: placeholder.message_id, draftId: draft.id });
}

/** ✏️ عدّل: إعادة الصياغة وفق ملاحظات المالك بنصها. ترفع رقم النسخة (معيار القبول 5). */
export async function reviseDraft(ctx: Ctx, draftId: number, notes: string): Promise<void> {
  const draft = await loadEditable(ctx, draftId);
  if (!draft) return;
  // نحفظ الملاحظات ليعمل زر «أعد المحاولة» دون إعادة كتابتها
  await setState(ctx.env.DB, reviseNotesKey(draft.id), notes);
  const placeholder = await sendMessage(ctx.env, ctx.chatId, `⏳ جاري تعديل المسودة #${draft.id} وفق ملاحظاتك…`);
  await dispatch(ctx, { kind: 'revise', chatId: ctx.chatId, placeholderId: placeholder.message_id, draftId: draft.id, notes });
}
