"use client";

import type { MusicTrack } from "@/lib/music-storage";
import styles from "./music-together-home.module.css";

type Props = {
    currentTrack: MusicTrack | null;
    onOpenPlayer: () => void;
    onExplore: () => void;
};

export default function MusicTogetherHome({
    currentTrack,
    onOpenPlayer,
    onExplore,
}: Props) {
    return (
        <main className={styles.page}>
            <div className={styles.wordmark} aria-label="The sound of our time">
                <span className={styles.eyebrow}>✦ &nbsp; MUSIC IS BETTER TOGETHER &nbsp; ✦</span>
                <strong>THE SOUND</strong>
                <em>of our time</em>
            </div>

            <section className={styles.hero} aria-label="一起听">
                <button
                    className={styles.artwork}
                    onClick={currentTrack ? onOpenPlayer : onExplore}
                    aria-label={currentTrack ? "打开当前歌曲" : "去发现音乐"}
                >
                    {currentTrack?.coverUrl ? (
                        <img src={currentTrack.coverUrl} alt="" />
                    ) : (
                        <span className={styles.record}>
                            <span className={styles.recordInner}>
                                <span className={styles.recordCenter}>♫</span>
                            </span>
                        </span>
                    )}
                </button>
                <div className={styles.trackInfo}>
                    <strong>{currentTrack?.title || "把喜欢的歌分享给此刻"}</strong>
                    <span>{currentTrack?.artist || "A little music, a little company."}</span>
                </div>
                <button className={styles.invite} onClick={onExplore}>
                    {currentTrack ? "继续听歌" : "去发现音乐"}
                    <span aria-hidden="true">↗</span>
                </button>
            </section>

            <section className={styles.companion}>
                <div className={styles.sectionHeading}>
                    <h2>陪伴时光</h2>
                    <span>OUR MOMENTS</span>
                </div>
                <div className={styles.empty}>
                    <span className={styles.emptyIcon}>♪</span>
                    <p>每一段共同听过的旋律，都会成为值得收藏的时光。</p>
                    <small>播放音乐，开启你们的第一个音乐时刻</small>
                </div>
            </section>

}
        </main>
    );
}
