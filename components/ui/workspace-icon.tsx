const paths = {
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  wave: "M3 12h3l2-6 4 12 4-12 2 6h3",
  phone: "M7 3H4a1 1 0 0 0-1 1c0 9 8 17 17 17a1 1 0 0 0 1-1v-3l-5-2-2 2a15 15 0 0 1-7-7l2-2z",
  video: "M3 6h12v12H3z M15 10l6-4v12l-6-4",
  hash: "M10 3 6 21M18 3l-4 18M4 9h17M3 15h17",
  tool: "M14 7l3 3 4-4c1 5-3 8-7 7l-7 7a2 2 0 0 1-3-3l7-7c-1-4 2-8 7-7z",
  chart: "M3 3v18h18M7 16l4-5 4 2 6-7",
  key: "M14 14a5 5 0 1 0-4-4l-7 7v4h4v-3h3v-3z",
  pulse: "M3 12h4l3-7 4 14 3-7h4",
  settings: "M4 7h16M4 12h16M4 17h16M8 5v4m8 1v4m-6 1v4",
  sidebar: "M3 4h18v16H3z M9 4v16",
  search: "M21 21l-5-5m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0z",
  bell: "M18 8a6 6 0 0 0-12 0c0 6-3 7-3 9h18c0-2-3-3-3-9m-8 12a2 2 0 0 0 4 0",
};

export function WorkspaceIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
