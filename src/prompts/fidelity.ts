// الأمانة لنص الفكرة: كم يكتب البوت من عنده بحسب ما كتبه المالك.
// - رؤوس أقلام (outline): نقاط مقتضبة أو فكرة قصيرة، فيفصّل البوت كل نقطة.
// - محتوى شبه جاهز (full): نص طويل أو نقاط كثيرة مفصّلة، فيرتّب البوت ويصوغ ويقسّم ويتحقق، ولا يحذف نقطة.
// - بينهما (normal): يبني على نقاط المالك كلها ويكمّل ما ينقص.
// التقدير آلي وثابت حتى يُختبر؛ عتباته هنا.

import { countWords, LINKEDIN_MAX_WORDS } from '../text.ts';

export type IdeaDensity = 'outline' | 'normal' | 'full';

/** فكرة بهذا العدد من الكلمات أو أقل تُعدّ رؤوس أقلام مهما كان شكلها. */
export const OUTLINE_MAX_WORDS = 30;
/** فكرة بهذا العدد من الكلمات أو أكثر تُعدّ محتوى شبه جاهز، ولو كانت نقاطاً. */
export const FULL_MIN_WORDS = 150;
/** سطر بهذا العدد من الكلمات أو أقل يُعدّ رأس قلم. */
const SHORT_LINE_WORDS = 10;

/** لينكدن يتسع للمحتوى شبه الجاهز أكثر من 300 كلمة، في حدود 3000 حرف. */
export const LINKEDIN_MAX_WORDS_FULL = 450;

const BULLET_RE = /^\s*(?:[-*•▪◦·]|\d+[.)\-]|[٠-٩]+[.)\-])\s+/u;

function contentLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/** عدد النقاط المستقلة التي كتبها المالك (سطر أو بند)، لتذكير الكاتب بأن يغطيها كلها. */
export function ideaPoints(text: string): number {
  return contentLines(text).length;
}

export function ideaDensity(text: string): IdeaDensity {
  const words = countWords(text);
  if (words >= FULL_MIN_WORDS) return 'full';
  if (words <= OUTLINE_MAX_WORDS) return 'outline';
  const lines = contentLines(text);
  if (lines.length >= 3) {
    const short = lines.filter((l) => BULLET_RE.test(l) || countWords(l) <= SHORT_LINE_WORDS).length;
    const avg = words / lines.length;
    if (short / lines.length >= 0.6 && avg <= SHORT_LINE_WORDS + 2) return 'outline';
  }
  return 'normal';
}

/** حد كلمات لينكدن بحسب نص الفكرة. */
export function linkedinMaxWords(ideaText: string | null | undefined): number {
  return ideaText && ideaDensity(ideaText) === 'full' ? LINKEDIN_MAX_WORDS_FULL : LINKEDIN_MAX_WORDS;
}

/** هل في الفكرة مراجع (روابط، أو مواد وأنظمة، أو أرقام ونسب) يجب أن تبقى بلفظها؟ */
export function hasReferences(text: string): boolean {
  return /https?:\/\/|www\.|المادة|مادة\s*\(?\d|نظام\s|اللائحة|لائحة\s|قرار\s|تعميم|\d+\s*[%٪]|[٠-٩\d]{2,}/u.test(text);
}

export const DENSITY_LABEL: Record<IdeaDensity, string> = {
  outline: 'رؤوس أقلام ← تفصيل',
  normal: 'فكرة مع تفاصيل ← بناء عليها',
  full: 'محتوى شبه جاهز ← ترتيب وصياغة',
};

const COMMON = `- كل نقطة أو تفصيلة أو مثال أو مرجع كتبه المالك جزء من المنشور. لا تختزل الفكرة في نقطة واحدة منها، ولا تحذف نقطة لأنها تبدو ثانوية.
- «الموقف الواحد» و«الفكرة الواحدة» في دليل الأسلوب تعني خيطاً واحداً يجمع نقاط المالك، لا حذف ما عداه. إن تعددت النقاط فاجعلها تخدم موقفاً جامعاً.
- لينكدن هو المكان الذي يتسع للنقاط كلها. ثريد X يحمل النقاط كلها أيضاً إن اتسع لها، وإلا فأهمها مع الإبقاء على ترتيب المالك. سناب يحمل الأهم.
- إن اضطرتك حدود الطول إلى دمج نقطتين أو اختصار تفصيلة، فاذكر ذلك في notes باختصار.`;

const BY_DENSITY: Record<IdeaDensity, string> = {
  outline: `ما كتبه المالك رؤوس أقلام، فمهمتك التفصيل:
- فصّل كل رأس قلم: اشرحه، وعلّله، واربطه بتفصيلة عامة من الممارسة. لا تتجاوز رأساً منها.
- احفظ ترتيب الرؤوس إلا أن يقتضي البناء غيره.
- التفصيل شرح وتعليل، لا معلومات جديدة: لا تضف رقماً أو نظاماً أو مادة أو واقعة غير موجودة في الفكرة (القواعد الثابتة).`,
  normal: `كتب المالك الفكرة مع بعض تفاصيلها، فابنِ عليها:
- انطلق من نقاطه وأمثلته وعباراته المميزة، وكمّل ما ينقص من شرح أو ربط بينها.
- لا تستبدل بأمثلته أمثلة من عندك، ولا تغيّر موقفه.`,
  full: `ما كتبه المالك محتوى شبه جاهز، فمهمتك التحرير لا الكتابة من جديد:
- أبقِ نقاطه كلها وأمثلته وحججه وترتيبه العام، وأبقِ عباراته حيث تصلح. لا تضف أفكاراً جديدة ولا تغيّر موقفه.
- عملك: تصحيح اللغة، وإحكام الصياغة، وإزالة ما يخالف دليل الأسلوب، وترتيب ما اضطرب، ثم التقسيم على المنصات: الثريد على تغريدات، ولينكدن على فقرات قصيرة، وسناب على إطارات.
- لينكدن هنا يصل إلى ${LINKEDIN_MAX_WORDS_FULL} كلمة في حدود 3000 حرف إن احتاج المحتوى ذلك. والثريد يصل إلى 6 تغريدات: إن لم تتسع للمحتوى فاختصر العبارة لا النقاط.
- تحقق من الاتساق: أرقام ومراجع متطابقة بين المنصات، ولا تناقض بين نقطة وأخرى. إن رأيت في نص المالك خطأً أو معلومة تحتاج تحققاً فلا تصحّحها من عندك، بل أبقها كما هي ونبّه عليها في notes.`,
};

const REFERENCES = `- في الفكرة مراجع (روابط أو مواد أو أنظمة أو أرقام): انقلها بلفظها دون تغيير، ولا تحذف منها شيئاً. ما لم تتأكد من دقته ينبَّه عليه في notes.`;

/** تعليمات الأمانة لنص الفكرة، تُضاف لمهام الصياغة (draft و regenerate). */
export function fidelitySection(ideaText: string): string {
  const density = ideaDensity(ideaText);
  const points = ideaPoints(ideaText);
  return [
    `الأمانة لنص الفكرة (التقدير الآلي: ${DENSITY_LABEL[density]}${points > 1 ? `، ${points} أسطر أو نقاط` : ''}):`,
    BY_DENSITY[density],
    COMMON,
    hasReferences(ideaText) ? REFERENCES : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** تذكير مختصر لمهمة التعديل: الملاحظات لا تُسقط نقاط الفكرة الأصلية. */
export const REVISE_FIDELITY = `- لا تحذف من المسودة نقطة أو تفصيلة جاءت من الفكرة الأصلية إلا إن طلب المالك ذلك. وإن كانت المسودة الحالية أغفلت نقاطاً من الفكرة فأعدها، ما لم تخالف الملاحظات.`;
