"use client";

export type VocabularyWord = {
  id: string;
  word: string;
  phonetic: string;
  partOfSpeech: string;
  meaning: string;
  example: string;
  source: "builtin" | "import";
  firstSeenAt?: number;
  lastReviewedAt?: number;
  nextReviewAt: number;
  intervalDays: number;
  ease: number;
  reviewCount?: number;
  masteredAt?: number;
};

export type VocabularySettings = { dailyNewCount: number; dailyReviewCount: number; supervisorCharacterId?: string; dailyReminderEnabled?: boolean; dailyReminderTime?: string };

const WORDS_KEY = "vocabulary:words:v1";
const SETTINGS_KEY = "vocabulary:settings:v1";
const PENDING_CHALLENGE_KEY = "vocabulary:pending-challenge:v1";
const DEFAULT_SETTINGS: VocabularySettings = { dailyNewCount: 20, dailyReviewCount: 20 };

export function loadVocabularyWords(): VocabularyWord[] {
  try {
    const raw = localStorage.getItem(WORDS_KEY);
    return raw ? JSON.parse(raw) as VocabularyWord[] : [];
  } catch { return []; }
}

export function saveVocabularyWords(words: VocabularyWord[]): void {
  try { localStorage.setItem(WORDS_KEY, JSON.stringify(words)); } catch { /* storage quota */ }
}

export function loadVocabularySettings(): VocabularySettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch { return DEFAULT_SETTINGS; }
}

export function saveVocabularySettings(settings: VocabularySettings): void {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* storage quota */ }
}

export function getVocabularyProgress(words: VocabularyWord[]) {
  const learned = words.filter(word => Boolean(word.firstSeenAt)).length;
  const mastered = words.filter(word => Boolean(word.masteredAt)).length;
  const due = words.filter(word => Boolean(word.firstSeenAt) && word.nextReviewAt <= Date.now()).length;
  return { learned, mastered, due, percent: words.length ? Math.round(learned / words.length * 100) : 0 };
}

export function rateVocabularyWord(words: VocabularyWord[], id: string, rating: "again" | "hard" | "known"): VocabularyWord[] {
  const now = Date.now();
  return words.map(word => {
    if (word.id !== id) return word;
    const reviews = (word.reviewCount ?? 0) + 1;
    const interval = rating === "again" ? 1 : rating === "hard" ? Math.max(1, Math.round(word.intervalDays * 1.3)) : Math.max(2, Math.round(word.intervalDays * word.ease));
    const ease = rating === "again" ? Math.max(1.3, word.ease - 0.2) : rating === "hard" ? Math.max(1.3, word.ease - 0.05) : Math.min(3.2, word.ease + 0.05);
    return {
      ...word,
      firstSeenAt: word.firstSeenAt || now,
      lastReviewedAt: now,
      nextReviewAt: now + interval * 24 * 60 * 60 * 1000,
      intervalDays: interval,
      ease,
      reviewCount: reviews,
      masteredAt: rating === "known" && reviews >= 2 ? now : rating === "again" ? undefined : word.masteredAt,
    };
  });
}

export function getRandomDueVocabularyWord(): VocabularyWord | null {
  if (typeof localStorage === "undefined") return null;
  const words = loadVocabularyWords();
  const pendingId = localStorage.getItem(PENDING_CHALLENGE_KEY);
  if (pendingId) {
    const pendingWord = words.find(word => word.id === pendingId);
    if (pendingWord) return pendingWord;
  }
  const learned = words.filter(word => Boolean(word.firstSeenAt));
  if (!learned.length) return null;
  const now = Date.now();
  const due = learned.filter(word => word.nextReviewAt <= now);
  const candidates = due.length ? due : learned;
  const selected = candidates[Math.floor(Math.random() * candidates.length)] ?? null;
  if (selected) { try { localStorage.setItem(PENDING_CHALLENGE_KEY, selected.id); } catch { /* storage unavailable */ } }
  return selected;
}

export function getVocabularyDailyProgress(words: VocabularyWord[], settings = loadVocabularySettings()) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const startAt = start.getTime();
  const newToday = words.filter(word => word.firstSeenAt && word.firstSeenAt >= startAt).length;
  const reviewedToday = words.filter(word => word.firstSeenAt && word.firstSeenAt < startAt && word.lastReviewedAt && word.lastReviewedAt >= startAt).length;
  return {
    newToday,
    reviewedToday,
    newGoal: settings.dailyNewCount,
    reviewGoal: settings.dailyReviewCount,
    newComplete: newToday >= settings.dailyNewCount,
    reviewComplete: reviewedToday >= settings.dailyReviewCount,
  };
}

export function buildVocabularyStatusForPrompt(): string {
  const words = loadVocabularyWords();
  if (!words.length) return "";
  const settings = loadVocabularySettings();
  const progress = getVocabularyDailyProgress(words, settings);
  const pending = getPendingVocabularyChallenge();
  const due = words.filter(word => word.firstSeenAt && word.nextReviewAt <= Date.now()).length;
  return [
    "【背单词学习状态（来自 Float 单词 App 的本地记录）】",
    `今日新词：${progress.newToday}/${progress.newGoal}；今日复习：${progress.reviewedToday}/${progress.reviewGoal}；待复习库存：${due}。`,
    `今日任务：新词${progress.newComplete ? "已完成" : "未完成"}，复习${progress.reviewComplete ? "已完成" : "未完成"}。`,
    ...(pending ? [`当前单词挑战等待回答：${pending.word}。用户回答后请判断是否正确，并在回复末尾输出 [单词卡评价:known]（正确）、[单词卡评价:hard]（接近但不完整）或 [单词卡评价:again]（错误/不知道），不要向用户解释这些标记。`] : []),
    "请根据这些真实进度自然地关心和监督用户，不要虚构学习记录；不要把未完成说成失败，鼓励用户从小目标开始。",
  ].join("\n");
}

export function getPendingVocabularyChallenge(): VocabularyWord | null {
  try {
    const id = localStorage.getItem(PENDING_CHALLENGE_KEY);
    return id ? loadVocabularyWords().find(word => word.id === id) ?? null : null;
  } catch { return null; }
}

export function recordPendingVocabularyChallenge(rating: "again" | "hard" | "known"): void {
  try {
    const id = localStorage.getItem(PENDING_CHALLENGE_KEY);
    if (!id) return;
    const words = loadVocabularyWords();
    saveVocabularyWords(rateVocabularyWord(words, id, rating));
    localStorage.removeItem(PENDING_CHALLENGE_KEY);
  } catch { /* storage unavailable */ }
}
