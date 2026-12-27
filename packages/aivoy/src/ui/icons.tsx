/** Drawn icons. Characters such as ➤ and ✕ look different on every system, or turn into emoji. */
const PATHS = {
  chat: 'M4 5h16v11H11l-4 4v-4H4z',
  send: 'M12 19V5M6 11l6-6 6 6',
  close: 'M6 6l12 12M18 6L6 18',
  restart: 'M4 12a8 8 0 1 0 2.5-5.8M4 4v4.5h4.5',
  link: 'M8 16L17 7M9 7h8v8',
  help: 'M9 9a3 3 0 1 1 4.2 2.8c-.8.4-1.2 1-1.2 2.2M12 17.5v.01',
  alert: 'M12 5v8M12 17.5v.01',
} as const;

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | 'more' | 'stop'; size?: number }) {
  const filled = name === 'more' || name === 'stop';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {name === 'stop' ? (
        <rect x="6" y="6" width="12" height="12" rx="2" />
      ) : name === 'more' ? (
        [5, 12, 19].map((x) => <circle key={x} cx={x} cy="12" r="2" />)
      ) : (
        <path d={PATHS[name]} />
      )}
    </svg>
  );
}
