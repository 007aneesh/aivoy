/** Line icons for the console menu, on a 24 by 24 grid. */
const PATHS = {
  overview: 'M4 5h7v8H4zM13 5h7v4h-7zM13 11h7v8h-7zM4 15h7v4H4z',
  playground: 'M4 5h16v11H11l-4 4v-4H4zM8 9h8M8 12h5',
  assistant: 'M12 3v3M6 6h12v11H6zM3 10v3M21 10v3M9.5 10.5v2M14.5 10.5v2M9 21h6',
  knowledge: 'M5 4h6a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H5zM19 4h-4a2 2 0 0 0-2 2v14a2 2 0 0 1 2-2h4z',
  tools: 'M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3',
  models: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  releases: 'M12 3v12M7 8l5-5 5 5M4 15v5h16v-5',
  keys: 'M8 11a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM11 12l8-8M16 7l3 3',
  limits: 'M4 17a8 8 0 1 1 16 0M12 17l4-6',
  members: 'M9 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM3 20a6 6 0 0 1 12 0M16 5.5a3.5 3.5 0 0 1 0 6.5M18 14.5a6 6 0 0 1 3 5.5',
  usage: 'M4 20h16M7 20v-7M12 20V5M17 20v-11',
  audit: 'M6 3h12v18H6zM9 8h6M9 12h6M9 16h3',
} as const;

export type NavIconName = keyof typeof PATHS;

export function NavIcon({ name }: { name: NavIconName }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}
