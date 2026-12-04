"use client";

import { kvGet, kvSet } from "@/lib/kv-db";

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

export type VocabularySettings = { dailyNewCount: number; dailyReviewCount: number };

const WORDS_KEY = "vocabulary:words:v1";
const SETTINGS_KEY = "vocabulary:settings:v1";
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
  const learned = words.filter(word => Boolean(word.firstSeenAt));
  if (!learned.length) return null;
  const now = Date.now();
  const due = learned.filter(word => word.nextReviewAt <= now);
  const candidates = due.length ? due : learned;
  return candidates[Math.floor(Math.random() * candidates.length)] ?? null;
}
