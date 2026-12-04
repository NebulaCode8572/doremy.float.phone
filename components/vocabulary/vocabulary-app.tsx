"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, BookOpen, ChevronRight, Headphones, Plus, RotateCcw, Settings2, Upload } from "lucide-react";
import {
  getVocabularyProgress,
  getVocabularyDailyProgress,
  loadVocabularySettings,
  loadVocabularyWords,
  saveVocabularySettings,
  saveVocabularyWords,
  rateVocabularyWord,
  type VocabularyWord,
} from "@/lib/vocabulary-storage";
import { VOCABULARY_STARTER_WORDS } from "@/lib/vocabulary-seed";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { createOrGetSession, loadChatSessions, pushChatMessage, CHAT_REQUEST_REPLY_EVENT } from "@/lib/chat-storage";
import { CHAT_OPEN_SESSION_EVENT } from "@/lib/chat-notification-events";
import { loadTimedWakeSchedules, makeTimedWakeId, removeTimedWakeSchedule, saveTimedWakeSchedule } from "@/lib/timed-wake-storage";
import { nextDailyAlarmAt } from "@/lib/daily-alarm-storage";

type Props = { onClose: () => void; onNotice?: (message: string) => void };

type Screen = "home" | "study" | "answer";

export function VocabularyApp({ onClose, onNotice }: Props) {
  const [words, setWords] = useState<VocabularyWord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [settings, setSettings] = useState(loadVocabularySettings);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [reminderSyncKey, setReminderSyncKey] = useState("");
  const [screen, setScreen] = useState<Screen>("home");
  const [queue, setQueue] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [importText, setImportText] = useState("");
  const [showImport, setShowImport] = useState(false);

  useEffect(() => { setCharacters(loadCharacters()); }, []);

  useEffect(() => {
    let cancelled = false;
    const hydrate = async () => {
      const stored = loadVocabularyWords();
      if (stored.filter(word => word.source === "builtin" && word.id.startsWith("cet6-")).length >= 5000) {
        if (!cancelled) { setWords(stored); setIsLoading(false); }
        return;
      }
      try {
        const response = await fetch("/vocabulary/cet6.json", { cache: "force-cache" });
        if (!response.ok) throw new Error("CET-6 vocabulary unavailable");
        const dataset = await response.json() as VocabularyWord[];
        const progressById = new Map(stored.map(word => [word.id, word]));
        const datasetIds = new Set(dataset.map(word => word.id));
        const merged = dataset.map(word => ({ ...word, ...(progressById.get(word.id) || {}) }));
        const legacyBuiltin = stored.filter(word => word.source === "builtin" && !datasetIds.has(word.id));
        const imported = stored.filter(word => word.source === "import");
        const next = [...merged, ...legacyBuiltin, ...imported];
        saveVocabularyWords(next);
        if (!cancelled) setWords(next);
      } catch {
        const fallback = stored.length ? stored : VOCABULARY_STARTER_WORDS;
        if (!stored.length) saveVocabularyWords(fallback);
        if (!cancelled) setWords(fallback);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    void hydrate();
    return () => { cancelled = true; };
  }, []);
  const progress = useMemo(() => getVocabularyProgress(words), [words]);
  const dailyProgress = useMemo(() => getVocabularyDailyProgress(words, settings), [words, settings]);
  const current = words.find(word => word.id === queue[index]) ?? null;

  useEffect(() => {
    if (characters.length && !characters.some(character => character.id === settings.supervisorCharacterId)) {
      const next = { ...settings, supervisorCharacterId: characters[0].id };
      setSettings(next);
      saveVocabularySettings(next);
    }
  }, [characters, settings]);

  useEffect(() => {
    if (!characters.length) return;
    const characterId = settings.supervisorCharacterId || characters[0].id;
    const signature = `${settings.dailyReminderEnabled ? "on" : "off"}|${settings.dailyReminderTime || "20:00"}|${characterId}`;
    if (signature === reminderSyncKey) return;
    setReminderSyncKey(signature);
    const existingVocabularySchedules = loadTimedWakeSchedules().filter(item => item.purpose === "vocabulary_daily");
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
    const current = existingVocabularySchedules.find(item => item.characterId === characterId
      && item.localTime === (settings.dailyReminderTime || "20:00")
      && item.timeZone === timeZone);
    existingVocabularySchedules.filter(item => item.id !== current?.id).forEach(item => removeTimedWakeSchedule(item.id));
    if (!settings.dailyReminderEnabled || current) return;
    const session = loadChatSessions().find(item => !item.isGroup && item.contactId === characterId)
      || createOrGetSession(characterId);
    const localTime = settings.dailyReminderTime || "20:00";
    const next = nextDailyAlarmAt(Date.now(), localTime, timeZone);
    saveTimedWakeSchedule({
      id: makeTimedWakeId(session.id),
      sessionId: session.id,
      characterId,
      fireAt: next.fireAt,
      createdAt: Date.now(),
      delayMinutes: Math.max(1, Math.round((next.fireAt - Date.now()) / 60_000)),
      intent: "这是用户专门设置的每日背单词监督。请主动查看今天的学习情况，按照你自己的性格自然地提醒用户开始或继续背单词；不要机械念进度，也不要羞辱或施压。如果今天目标已经完成，就肯定用户并轻松收尾。",
      source: "user",
      purpose: "vocabulary_daily",
      localTime,
      timeZone,
    });
  }, [characters, settings.dailyReminderEnabled, settings.dailyReminderTime, settings.supervisorCharacterId, reminderSyncKey]);

  function askCharacterToCheckProgress() {
    const characterId = settings.supervisorCharacterId;
    if (!characterId || !characters.some(character => character.id === characterId)) {
      onNotice?.("先在监督设置里选择一位 Char");
      return;
    }
    const existing = loadChatSessions().find(session => !session.isGroup && session.contactId === characterId);
    const session = existing || createOrGetSession(characterId);
    pushChatMessage({
      sessionId: session.id,
      role: "user",
      content: "来检查一下我今天的背单词进度吧。请根据你的性格监督我，告诉我还差多少，并给我一个容易开始的小目标。",
    });
    window.dispatchEvent(new CustomEvent(CHAT_OPEN_SESSION_EVENT, { detail: { sessionId: session.id } }));
    window.setTimeout(() => window.dispatchEvent(new CustomEvent(CHAT_REQUEST_REPLY_EVENT, { detail: { sessionId: session.id } })), 350);
  }

  function persist(next: VocabularyWord[]) {
    setWords(next);
    saveVocabularyWords(next);
    // Refresh the server-side reminder snapshot whenever learning progress changes.
    const reminder = loadTimedWakeSchedules().find(item => item.purpose === "vocabulary_daily");
    if (reminder) saveTimedWakeSchedule({ ...reminder });
  }

  function begin(mode: "daily" | "review") {
    if (isLoading) return;
    const due = words.filter(word => Boolean(word.firstSeenAt) && word.nextReviewAt <= Date.now()).slice(0, settings.dailyReviewCount);
    const fresh = words.filter(word => !word.firstSeenAt).slice(0, settings.dailyNewCount);
    const selected = mode === "review" ? due : [...due, ...fresh];
    if (!selected.length) {
      onNotice?.(mode === "review" ? "目前没有待复习的单词" : "词库里暂时没有未学习的新单词");
      return;
    }
    setQueue(selected.map(word => word.id));
    setIndex(0);
    setScreen("study");
  }

  function reveal() {
    if (!current) return;
    if (!current.firstSeenAt) {
      const next = words.map(word => word.id === current.id ? { ...word, firstSeenAt: Date.now(), nextReviewAt: Date.now() + 24 * 60 * 60 * 1000 } : word);
      persist(next);
    }
    setScreen("answer");
  }

  function rate(level: "again" | "hard" | "known") {
    if (!current) return;
    persist(rateVocabularyWord(words, current.id, level));
    if (index + 1 < queue.length) {
      setIndex(value => value + 1);
      setScreen("study");
    } else {
      setScreen("home");
      setQueue([]);
      onNotice?.("本轮学习完成，进度已保存");
    }
  }

  function importWords() {
    let parsed: VocabularyWord[] = [];
    try {
      const raw = JSON.parse(importText) as Array<Record<string, unknown>>;
      if (Array.isArray(raw)) {
        parsed = raw.map((item, index) => {
          const word = String(item.word ?? item.英文 ?? "").trim();
          const meaning = String(item.meaning ?? item.translation ?? item.中文 ?? "").trim();
          return word && meaning ? {
            id: String(item.id ?? `import-${word.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${index}`),
            word,
            phonetic: String(item.phonetic ?? item.uk ?? item.us ?? ""),
            partOfSpeech: String(item.partOfSpeech ?? item.type ?? ""),
            meaning,
            example: String(item.example ?? item.sentence ?? ""),
            source: "import" as const,
            nextReviewAt: 0,
            intervalDays: 1,
            ease: 2.3,
          } : null;
        }).filter((item): item is VocabularyWord => Boolean(item));
      }
    } catch { /* plain text / CSV */ }
    if (!parsed.length) parsed = importText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line, index) => {
      const parts = line.split(/[,，\t]/).map(value => value.trim());
      if (index === 0 && /^(word|英文|单词)$/i.test(parts[0])) return null;
      const word = parts[0] || "";
      const meaning = parts[1] || "";
      if (!word || !meaning) return null;
      return { id: `import-${word.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, word, phonetic: parts[2] || "", partOfSpeech: parts[3] || "", meaning, example: parts[4] || "", source: "import" as const, nextReviewAt: 0, intervalDays: 1, ease: 2.3 };
    }).filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (!parsed.length) {
      onNotice?.("没有识别到有效单词。每行格式：英文,中文释义,音标,词性,例句");
      return;
    }
    const merged = [...words];
    const ids = new Set(merged.map(word => word.id));
    let added = 0;
    parsed.forEach(word => {
      const normalizedId = word.id || `import-${word.word.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      if (ids.has(normalizedId)) return;
      ids.add(normalizedId);
      merged.push({ ...word, id: normalizedId });
      added += 1;
    });
    persist(merged);
    setImportText("");
    setShowImport(false);
    onNotice?.(added ? `已导入 ${added} 个新单词` : "这些单词已经在词库里了，没有重复添加");
  }

  if (screen === "study" && current) {
    return (
      <main className="vocab-app">
        <header className="vocab-header">
          <button className="vocab-icon-button" onClick={() => setScreen("home")} aria-label="返回"><ArrowLeft size={20} /></button>
          <span>单词学习</span>
          <span className="vocab-counter">{index + 1} / {queue.length}</span>
        </header>
        <div className="vocab-progress"><span style={{ width: `${((index + 1) / queue.length) * 100}%` }} /></div>
        <section className="vocab-study-stage">
          <article className="vocab-flashcard">
            <button className="vocab-audio" onClick={() => { if ("speechSynthesis" in window) { const utterance = new SpeechSynthesisUtterance(current.word); utterance.lang = "en-US"; window.speechSynthesis.speak(utterance); } }} aria-label="播放发音"><Headphones size={18} /></button>
            <div className="vocab-word-label">ENGLISH VOCABULARY</div>
            <div className="vocab-word">{current.word}</div>
            {current.phonetic && <div className="vocab-phonetic">{current.phonetic}</div>}
            <button className="vocab-primary-button" onClick={reveal}>翻开答案 <ChevronRight size={16} /></button>
          </article>
        </section>
      </main>
    );
  }

  if (screen === "answer" && current) {
    return (
      <main className="vocab-app">
        <header className="vocab-header">
          <button className="vocab-icon-button" onClick={() => setScreen("study")} aria-label="返回"><ArrowLeft size={20} /></button>
          <span>单词释义</span>
          <span className="vocab-counter">{index + 1} / {queue.length}</span>
        </header>
        <section className="vocab-study-stage">
          <article className="vocab-flashcard vocab-answer-card">
            <div className="vocab-word vocab-answer-word">{current.word}</div>
            {current.phonetic && <div className="vocab-phonetic">{current.phonetic}</div>}
            <div className="vocab-meaning">{current.partOfSpeech && <b>{current.partOfSpeech}</b>} {current.meaning}</div>
            {current.example && <div className="vocab-example">{current.example}</div>}
            <div className="vocab-rating-label">这次记住了吗？</div>
            <div className="vocab-rating-row">
              <button className="vocab-rating vocab-again" onClick={() => rate("again")}>没记住</button>
              <button className="vocab-rating vocab-hard" onClick={() => rate("hard")}>有印象</button>
              <button className="vocab-rating vocab-known" onClick={() => rate("known")}>记住了</button>
            </div>
          </article>
        </section>
      </main>
    );
  }

  return (
    <main className="vocab-app">
      <header className="vocab-header">
        <button className="vocab-icon-button" onClick={onClose} aria-label="关闭"><ArrowLeft size={20} /></button>
        <span>背单词</span>
        <button className="vocab-icon-button" onClick={() => setShowSettings(value => !value)} aria-label="学习设置"><Settings2 size={19} /></button>
      </header>
      <section className="vocab-home-content">
        <div className="vocab-eyebrow">DAILY VOCABULARY</div>
        <h1>今天也积累一点点</h1>
        <p className="vocab-subtitle">慢慢来，记住的每一个词都算数。</p>
        <div className="vocab-daily-card">
          <div className="vocab-count-grid">
            <div><strong>{settings.dailyNewCount}</strong><span>今日新词</span></div>
            <div><strong>{settings.dailyReviewCount}</strong><span>今日复习</span></div>
          </div>
          <div className="vocab-progress-caption"><span>今日新词 {dailyProgress.newToday}/{dailyProgress.newGoal} · 复习 {dailyProgress.reviewedToday}/{dailyProgress.reviewGoal}</span><span>{progress.percent}%</span></div>
          <div className="vocab-progress vocab-home-progress"><span style={{ width: `${progress.percent}%` }} /></div>
          <button className="vocab-primary-button vocab-start-button" onClick={() => begin("daily")} disabled={isLoading}><BookOpen size={17} /> {isLoading ? "正在准备六级词库…" : "开始背单词"}</button>
          <button className="vocab-secondary-button" onClick={() => begin("review")} disabled={isLoading}><RotateCcw size={15} /> 开始复习 · {progress.due} 个待复习</button>
          <button className="vocab-secondary-button vocab-supervisor-button" onClick={askCharacterToCheckProgress} disabled={!characters.length}><span>✦</span> 让 Char 检查今日进度</button>
        </div>
        {showSettings && (
          <section className="vocab-settings-card">
            <h2>每日学习目标</h2>
            <label>每天新单词<input type="number" min="1" max="100" value={settings.dailyNewCount} onChange={event => { const next = { ...settings, dailyNewCount: Math.max(1, Math.min(100, Number(event.target.value) || 1)) }; setSettings(next); saveVocabularySettings(next); }} /></label>
            <label>每天复习单词<input type="number" min="0" max="200" value={settings.dailyReviewCount} onChange={event => { const next = { ...settings, dailyReviewCount: Math.max(0, Math.min(200, Number(event.target.value) || 0)) }; setSettings(next); saveVocabularySettings(next); }} /></label>
            <label>单词监督官
              <select value={settings.supervisorCharacterId || ""} onChange={event => { const next = { ...settings, supervisorCharacterId: event.target.value }; setSettings(next); saveVocabularySettings(next); }}>
                {characters.length ? characters.map(character => <option key={character.id} value={character.id}>{character.name}</option>) : <option value="">暂无可选 Char</option>}
              </select>
            </label>
            <label className="vocab-reminder-toggle"><input type="checkbox" checked={settings.dailyReminderEnabled === true} onChange={event => { const next = { ...settings, dailyReminderEnabled: event.target.checked }; setSettings(next); saveVocabularySettings(next); }} /> 每天让 Char 主动提醒我</label>
            {settings.dailyReminderEnabled && <label>每日提醒时间<input type="time" value={settings.dailyReminderTime || "20:00"} onChange={event => { const next = { ...settings, dailyReminderTime: event.target.value }; setSettings(next); saveVocabularySettings(next); }} /></label>}
            <p className="vocab-settings-hint">Char 会按自己的性格查看真实学习进度；如果当天已完成目标，就不会继续催促。离线提醒需要账号推送可用，否则需保持 Float 在后台运行。</p>
          </section>
        )}
        <div className="vocab-library-row">
          <div><strong>我的词库</strong><span>{words.length} 个单词 · 已掌握 {progress.mastered}</span></div>
          <button className="vocab-icon-button" onClick={() => setShowImport(value => !value)} aria-label="导入单词"><Plus size={20} /></button>
        </div>
        {showImport && <section className="vocab-import-card"><p>每行一个单词，格式：英文,中文释义,音标,词性,例句；也可粘贴 CSV/TXT 内容。</p><input className="vocab-file-input" type="file" accept=".txt,.csv,.tsv,.json,text/plain,text/csv,application/json" onChange={async event => { const file = event.currentTarget.files?.[0]; if (!file) return; try { setImportText(await file.text()); } catch { onNotice?.("读取文件失败，请换一个 TXT、CSV 或 JSON 文件"); } }} /><textarea value={importText} onChange={event => setImportText(event.target.value)} placeholder={"abandon,放弃,əˈbændən,v.,He abandoned the plan."} /><button className="vocab-primary-button" onClick={importWords}><Upload size={16} /> 导入单词</button></section>}
      </section>
    </main>
  );
}
