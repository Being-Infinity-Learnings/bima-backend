import { memo, useLayoutEffect, useRef } from "react";

const letters = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

export const PlayerAvatar = memo(function PlayerAvatar({ fullName }) {
  const name = fullName?.trim() || "Player";
  const initial = letters ? letters.segment(name).containing(0).segment : Array.from(name)[0];
  return (
    <svg viewBox="0 0 80 80" className="player-avatar" aria-hidden="true">
      <text x="40" y="41" textAnchor="middle" dominantBaseline="central"
        fontSize="40" fontWeight="700" fill="currentColor">
        {initial.toUpperCase()}
      </text>
    </svg>
  );
});

export function LobbyPlayers({ players = [], connected = 0 }) {
  const grid = useRef(null);
  const positions = useRef(new Map());
  const order = players.map(p => p.avatar).join(",");
  // Move existing bubbles into their new slots without replaying their
  // entrance when a new arrival goes to the front of the list.
  useLayoutEffect(() => {
    const next = new Map();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const item of grid.current.children) {
      const before = positions.current.get(item.dataset.avatar);
      const x = item.offsetLeft;
      const y = item.offsetTop;
      if (before && !reduced && item.animate && (before.x !== x || before.y !== y)) {
        item.animate([
          { transform: `translate(${before.x - x}px,${before.y - y}px)` },
          { transform: "translate(0,0)" },
        ], { duration: 440, easing: "cubic-bezier(.22,.78,.22,1)" });
      }
      next.set(item.dataset.avatar, { x, y });
    }
    positions.current = next;
  }, [order]);

  return (
    <div className="lobby-players">
      <ol ref={grid} aria-label="Players in the lobby">
        {players.map(({ avatar, fullName }, index) => (
          <li key={avatar} data-avatar={avatar} style={{ "--delay": `${index * 42}ms`, "--drift": `-${index * .73}s` }}>
            <figure>
              <PlayerAvatar fullName={fullName} />
              <figcaption title={fullName}>{fullName || "Player"}</figcaption>
            </figure>
          </li>
        ))}
      </ol>
      {connected > players.length && players.length > 0 && <p>+{connected - players.length} more in the lobby</p>}
    </div>
  );
}
