import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import QuizExportModal from "../analytics/QuizExportModal.jsx";
import { useLocation, useParams } from "react-router-dom";
import { Download, Maximize, Minimize, Check, Trophy, Crown, Search, X, ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { readViewer } from "../../services/api.service.js";
import { APP_CONFIG } from "../../config/app.config.js";
import { followViewer } from "./followViewer.js";
import { nextSlide, nextTick, isFinalSlide, canExportStandings, screenMode, rankMovement } from "./viewerTiming.js";
import { LobbyPlayers, PlayerAvatar } from "./ViewerPlayers.jsx";
import coinIcon from "../../config/assets/bi-coin.webp";
import "./Viewer.css";

export default function ViewerPage({ shared = false }) {
  const { id } = useParams();
  const { hash } = useLocation();
  const token = shared ? hash.slice(1) : null;
  return <Screen key={id + hash} id={id} token={token} />;
}

function Screen({ id, token }) {
  const [slide, setSlide] = useState(null);
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(Date.now);
  const [exportOpen, setExportOpen] = useState(false);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const changed = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);

  const deadline = slide?.deadline;
  useEffect(() => {
    if (!deadline) return;
    let timer;
    function tick() {
      const time = Date.now();
      setNow(time);
      const delay = nextTick(deadline - time);
      if (delay > 0) timer = setTimeout(tick, delay);
    }
    tick();
    return () => clearTimeout(timer);
  }, [deadline]);

  useEffect(() => followViewer({
    read: signal => readViewer(id, token, signal),
    onUpdate(data, received) {
      setNow(received);
      setSlide(previous => nextSlide(previous, data, received));
      setNotice("");
    },
    onError(denied) {
      if (denied) setSlide(null);
      setNotice(denied
        ? "This link is unavailable or you don’t have access."
        : "Connection interrupted. Reconnecting…");
    },
  }), [id, token]);

  // Keep the ceremony and scroll position stable when results are archived.
  const final = isFinalSlide(slide);
  const scene = final ? "final" : `${slide?.phase}-${slide?.number}`;
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [scene]);

  if (!slide) return <main className="quiz-screen"><h1>{notice || "Connecting to the quiz…"}</h1></main>;
  const { phase, title, question, leaderboard, endsAt } = slide;
  const mode = screenMode(slide);
  const ranked = mode === "standings";
  const exportReady = ranked && canExportStandings(slide);
  const remaining = Math.max(0, slide.deadline - now);
  const seconds = Math.ceil(remaining / 1000);
  const countdown = seconds >= 3600 ? new Date(endsAt).toLocaleString()
    : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const label = mode === "scoring" ? "Voting closed" : final ? "Final results"
    : ranked ? (endsAt ? "Next question" : "Voting closed")
    : phase === "QUESTION" ? "Time left" : "Starting in";
  const timed = mode !== "scoring" && !final && endsAt;

  const brand = (
    <div className="viewer-brand">
      <img src={APP_CONFIG.logo} alt="" />
      {APP_CONFIG.name}
    </div>
  );
  const fullscreenButton = document.fullscreenEnabled && (
    <button aria-label="Toggle fullscreen" onClick={() => full
      ? document.exitFullscreen() : document.documentElement.requestFullscreen()}>
      {full ? <Minimize /> : <Maximize />}
    </button>
  );

  if (phase === "LOBBY") {
    return (
      <main className="quiz-screen lobby-room">
        {brand}
        {fullscreenButton}
        <div className="lobby-heading">
          <h1>{title}</h1>
        </div>
        <section className="lobby-stage" aria-label="Quiz lobby">
          <div className="lobby-clock">
            <div className={seconds <= 5 ? "lobby-dial closing" : "lobby-dial"}>
              {slide.durationMs > 0 && (
                <svg viewBox="0 0 100 100" className="lobby-ring" aria-hidden="true">
                  <circle cx="50" cy="50" r="49" pathLength="1" strokeDasharray="1 1"
                    strokeDashoffset={1 - Math.min(1, remaining / slide.durationMs)} />
                </svg>
              )}
              <div role="timer" aria-label="Time until the quiz starts"
                className={seconds <= 5 ? "lobby-time closing" : "lobby-time"}>
                {timed ? countdown : "0:00"}
              </div>
              <div className="lobby-count" aria-live="polite">
                {slide.connected} {slide.connected === 1 ? "player" : "players"}
              </div>
            </div>
            <p className="lobby-hint">ANSWER FASTER TO SCORE MORE POINTS</p>
          </div>
          <LobbyPlayers players={slide.players} connected={slide.connected} />
        </section>
        {notice && <p role="status">{notice}</p>}
      </main>
    );
  }

  return (
    <main className={final ? "quiz-screen ceremony" : "quiz-screen"}>
      {final && ranked && leaderboard.length > 0 && <Confetti />}
      <header>
        {brand}
        <strong>{title}</strong>
        {final && ranked ? (
          <div className="result-toolbar">
            <div className="result-label"><Trophy size="1.15em" aria-hidden="true" />{label}</div>
            <button
              className="final-export"
              disabled={!exportReady}
              onClick={() => setExportOpen(true)}
            >
              <Download size="1.15em" aria-hidden="true" /> Export
            </button>
            {fullscreenButton}
          </div>
        ) : (
          <>
            <span className={mode === "question" ? "screen-clock" : ""}>
              {label} {timed && <b className={seconds <= 5 ? "closing" : ""}>{countdown}</b>}
            </span>
            {fullscreenButton}
          </>
        )}
      </header>
      {notice && <p role="status">{notice}</p>}
      {mode === "question" && slide.durationMs > 0 && (
        <div className="screen-progress">
          <div style={{ transform: `scaleX(${Math.min(1, remaining / slide.durationMs)})` }} />
        </div>
      )}
      {mode === "lobby" && (
        <div className="screen-lobby">
          <small>LIVE QUIZ</small>
          <h1>{title}</h1>
          <p>Waiting for the lobby to open</p>
        </div>
      )}
      {mode === "question" && question && (
        <div key={`${phase}-${slide.number}`} className="screen-columns playing">
          <section className="screen-question">
            <small>QUESTION {slide.number} / {slide.totalQuestions}</small>
            <h1>{question.text}</h1>
            {question.image && <img src={question.image} alt="Question illustration" referrerPolicy="no-referrer" />}
            <Options options={question.options} />
          </section>
        </div>
      )}
      {mode === "scoring" && (
        <p role="status" className="screen-lobby">Calculating results…</p>
      )}
      {ranked && (
        <div key={scene} className={final ? "screen-columns final-board" : "screen-columns ranked"}>
          {final && <Podium rows={leaderboard} />}
          <Standings
            rows={leaderboard}
            final={final}
            showCoins={final && slide.coinRewardsEnabled}
          />
          {exportReady && exportOpen && createPortal(
            <QuizExportModal
              quiz={{ title }}
              participants={leaderboard}
              leaderboardColumns={[
                ["Rank", "rank"],
                ["Name", "fullName"],
                ["Points", "totalScore"],
                ...(slide.coinRewardsEnabled ? [["Coins earned", "coinsEarned"]] : []),
              ]}
              onClose={() => setExportOpen(false)}
            />,
            document.body
          )}
          {!final && question && (
            <section className="screen-breakdown">
              <div className="screen-meta">
                <h2>Option counts</h2>
                <small>Q{slide.number}</small>
              </div>
              <p>{slide.responses} submitted</p>
              <Options options={question.options} responses={slide.responses} stats />
            </section>
          )}
        </div>
      )}
    </main>
  );
}

function Options({ options, responses, stats = false }) {
  const total = Math.max(1, responses || 0);
  return (
      <div className="screen-options">
        {options.map(({ text, correct, votes }, i) => (
          <div key={i} style={{ "--delay": `${70 + i * 45}ms` }} className={stats && correct ? "correct" : ""}>
            <b>{String.fromCharCode(65 + i)}</b>
            <span>{text}</span>
            {stats && correct && <Check aria-label="Correct answer" />}
            {stats && votes != null && (
              <>
                <strong>{votes} {votes === 1 ? "vote" : "votes"}</strong>
                <i style={{ width: `${100 * votes / total}%` }} />
              </>
            )}
          </div>
        ))}
      </div>
  );
}

// Stable trajectories keep the animation running across viewer polls.
const Confetti = memo(function Confetti() {
  const colors = ["#ffda72", "#b5e82c", "#82dcff", "#ff8db7", "#bc9aff"];
  return (
    <div className="ceremony-confetti" aria-hidden="true">
      {Array.from({ length: 64 }, (_, i) => (
        <i key={i} style={{
          left: `${(i * 37) % 101}%`,
          backgroundColor: colors[i % colors.length],
          "--drift": `${(i * 53) % 181 - 90}px`,
          animationDelay: `${(i * 97) % 4600}ms`,
          animationDuration: `${4800 + (i * 379) % 3300}ms`,
        }} />
      ))}
    </div>
  );
});

const REVEAL_INTERVAL = 1050;

function Podium({ rows }) {
  if (!rows.length) return null;
  return (
    <ol className="podium" aria-label="Top finishers">
      {rows.slice(0, 3).map(({ rank, avatar, fullName, totalScore }) => (
        <li key={avatar ?? rank} data-place={rank}
          style={{ "--delay": `${(Math.min(rows.length, 3) - rank) * REVEAL_INTERVAL}ms` }}>
          <div className="podium-portrait">
            {rank === 1 && <Crown className="podium-crown" aria-hidden="true" />}
            <PlayerAvatar fullName={fullName} />
          </div>
          <strong title={fullName}>{fullName || "Player"}</strong>
          <span>{totalScore.toLocaleString()} pts</span>
          <div className="podium-step" aria-hidden="true"><b>{rank}</b></div>
        </li>
      ))}
    </ol>
  );
}

const PAGE_SIZE = 10;

function Standings({ rows, final, showCoins }) {
  const [page, setPage] = useState(0);
  const [paused, setPaused] = useState(false);
  const pages = final ? 1 : Math.ceil(rows.length / PAGE_SIZE);
  const [query, setQuery] = useState("");
  const search = useRef(null);
  const term = query.trim().toLowerCase();
  // If the search bar is pinned, bring the first match back into view.
  useLayoutEffect(() => {
    const board = search.current?.closest("aside");
    if (board && board.getBoundingClientRect().top < 0) board.scrollIntoView();
  }, [query]);
  const visibleRows = final
    ? term ? rows.filter(row => (row.fullName || "Player").toLowerCase().includes(term)) : rows
    : rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  // Animate each page only on its first appearance in this round.
  const [seen, setSeen] = useState(() => new Set());
  const animate = !final && !seen.has(page);

  useEffect(() => {
    if (!animate) return;
    const timer = setTimeout(() => setSeen(previous => new Set(previous).add(page)), 1750);
    return () => clearTimeout(timer);
  }, [page, animate]);

  useEffect(() => {
    if (paused || pages < 2) return;
    const timer = setInterval(() => setPage(p => (p + 1) % pages), 5000);
    return () => clearInterval(timer);
  }, [paused, pages]);

  function move(delta) {
    setPaused(true);
    setPage(p => (p + delta + pages) % pages);
  }

  return (
    <aside className={showCoins ? "with-coins" : undefined} style={final ? { animationDelay: `${Math.min(rows.length, 3) * REVEAL_INTERVAL}ms` } : undefined}>
      {final ? (
        <div className="final-tools">
          <div className="final-heading">
            <h2><Trophy aria-hidden="true" /> Full leaderboard</h2>
            <p aria-live="polite">
              {term && `${visibleRows.length.toLocaleString()} of `}
              {rows.length.toLocaleString()} {rows.length === 1 ? "participant" : "participants"}
            </p>
          </div>
          <div className="final-search">
            <Search size={18} aria-hidden="true" />
            <input type="search" ref={search} aria-label="Search leaderboard by name"
              placeholder="Search by name" value={query} onChange={e => setQuery(e.target.value)} />
            {query && (
              <button aria-label="Clear search" onClick={() => {
                setQuery("");
                search.current.focus();
              }}><X size={17} /></button>
            )}
          </div>
        </div>
      ) : (
        <>
          <h2><Trophy /> Leaderboard</h2>
          <p>{rows.length} {rows.length === 1 ? "participant" : "participants"}</p>
        </>
      )}
      {final && (visibleRows.length ? (
        <div className="final-labels" aria-hidden="true">
          <span>Rank</span><span>Player</span><span>Points</span>
          {showCoins && <span><small>Coins earned</small></span>}
        </div>
      ) : (
        <p className="final-empty">{rows.length ? "No matching players. Try a different name." : "No participants."}</p>
      ))}
      <ol key={page} className="screen-ranks">
        {visibleRows.map(row => {
          const { change, offset } = rankMovement(row, page, PAGE_SIZE);
          const direction = change > 0 ? "up" : change < 0 ? "down" : "";
          return (
            <li key={row.avatar ?? row.rank} className={direction} data-rank={row.rank}>
              <b>{row.rank}</b>
              <div className={animate && change ? "rank-moving" : ""}
                style={animate && change ? { "--start": `${offset * 100}%` } : undefined}>
                <PlayerAvatar fullName={row.fullName} />
                <span title={row.fullName}>{row.fullName || "Player"}</span>
                {change !== 0 && (
                  <em aria-label={`Moved from rank ${row.previousRank} to ${row.rank}`}>
                    {change > 0 ? "▲" : "▼"} {Math.abs(change)}
                  </em>
                )}
                <strong>{final ? row.totalScore.toLocaleString() : row.totalScore}</strong>
                {showCoins && (
                  <span className="final-coins" aria-label={row.coinsEarned == null
                    ? "Coins pending" : `${row.coinsEarned} coins earned`}>
                    <img src={coinIcon} alt="" />
                    {row.coinsEarned?.toLocaleString() ?? "—"}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {pages > 1 && (
        <nav aria-label="Leaderboard pages">
          <button aria-label="Previous page" onClick={() => move(-1)}><ChevronLeft /></button>
          {page + 1} / {pages}
          <button aria-label="Next page" onClick={() => move(1)}><ChevronRight /></button>
          <button aria-label={paused ? "Resume" : "Pause"} onClick={() => setPaused(!paused)}>
            {paused ? <Play /> : <Pause />}
          </button>
        </nav>
      )}
    </aside>
  );
}
