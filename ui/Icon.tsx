import React from 'react';

const paths: Record<string, string> = {
  open: 'M3 7h6l2 2h10l-3 10H3z M3 9V5h7l2 2h7v2',
  model: 'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
  settings: 'M4 6h16M4 12h16M4 18h16 M8 3v6M16 9v6M10 15v6',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M9 9a3 3 0 0 1 6 0c0 2-3 2-3 5 M12 17h.01',
  video: 'M3 5h13v14H3z M16 10l5-4v12l-5-4',
  roi: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.2M3 12h.2M3 18h.2',
  play: 'M7 4l13 8-13 8z',
  pause: 'M7 4h3v16H7zM14 4h3v16h-3z',
  prev: 'M19 5L8 12l11 7zM5 5v14',
  next: 'M5 5l11 7-11 7zM19 5v14',
  back: 'M13 6l-7 6 7 6M20 6l-7 6 7 6',
  forward: 'M4 6l7 6-7 6M11 6l7 6-7 6',
  full: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
  time: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 6v6l4 2',
  layers: 'M2 8l10-5 10 5-10 5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  scan: 'M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5M2 12h20',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14',
  panel: 'M3 4h18v16H3zM14 4v16',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  file: 'M5 3h8l5 5v13H5zM13 3v6h5',
  save: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  stop: 'M5 5h14v14H5z',
  audio: 'M3 9h4l5-4v14l-5-4H3zM16 9l5 6M21 9l-5 6',
  speaker: 'M3 9h4l5-4v14l-5-4H3zM16 8q5 4 0 8',
  monitor: 'M2 4h20v13H2z M12 17v4 M7 21h10',
  shield: 'M12 2l8 3v6c0 5-4 8-8 11-4-3-8-6-8-11V5zM9 11l2 2 4-5',
  close: 'M5 5l14 14M19 5L5 19',
  folder: 'M3 6h7l2 2h9v11H3z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  globe:
    'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  cpu: 'M6 6h12v12H6zM9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3',
  keyboard: 'M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10',
  check: 'M20 6L9 17l-5-5',
  alert:
    'M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  refresh: 'M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6',
};

export function Icon({name, size = 17}: {name: string; size?: number}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={['play', 'pause', 'stop'].includes(name) ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.file} />
    </svg>
  );
}
