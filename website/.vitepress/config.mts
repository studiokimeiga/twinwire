import { defineConfig } from 'vitepress';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

// The explainers run the library itself: the built files in ../dist (the same ones npm ships), through the package's
// own entry points. Build it first: `npm run build` at the repository root.
const dist = (p: string) => fileURLToPath(new URL(`../../dist/${p}`, import.meta.url));
const shim = (p: string) => fileURLToPath(new URL(`./shims/${p}`, import.meta.url));
const base = '/twinwire/';

export default defineConfig({
  base,
  lang: 'en',
  title: 'Twinwire',
  description: 'Multiplayer networking for browser games: resumable sessions, WebSocket, WebRTC and optional WebTransport, with a lobby and netcode helpers.',
  cleanUrls: true,
  appearance: true,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    ['link', { rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Mono:wght@400;600&family=Atkinson+Hyperlegible+Next:ital,wght@0,400;0,600;0,700;1,400&family=Big+Shoulders+Display:wght@600;700;800&display=swap' }],
    ['meta', { name: 'theme-color', content: '#17192e' }],
    ['meta', { property: 'og:title', content: 'Twinwire: multiplayer networking for browser games' }],
    ['meta', { property: 'og:description', content: 'One session. Two delivery modes. Reliable events and replaceable state over WebSocket, WebRTC and optional HTTP/3 WebTransport. With reconnects, lobbies and snapshot recovery.' }],
  ],
  themeConfig: {
    logo: { src: '/logo.svg', alt: '' },
    siteTitle: 'Twinwire',
    nav: [
      { text: 'Guide', link: '/guide/getting-started', activeMatch: '/guide/' },
      { text: 'Demos', link: '/demos', activeMatch: '/(demos|how)/' },
      { text: 'Reference', link: '/reference/api/', activeMatch: '/reference/' },
      { text: version, items: [
        { text: 'Changelog', link: '/reference/changelog' },
        { text: 'npm', link: 'https://www.npmjs.com/package/twinwire' },
      ] },
    ],
    sidebar: {
      '/guide/': sidebar(),
      '/demos': sidebar(),
      '/how/': sidebar(),
      '/reference/': sidebar(),
    },
    socialLinks: [{ icon: 'github', link: 'https://github.com/studiokimeiga/twinwire' }],
    search: { provider: 'local' },
    outline: { level: [2, 3], label: 'On this page' },
    editLink: { pattern: 'https://github.com/studiokimeiga/twinwire/edit/main/website/:path', text: 'Edit this page on GitHub' },
    docFooter: { prev: 'Previous', next: 'Next' },
    footer: {
      message: 'MIT licensed. Source on <a href="https://github.com/studiokimeiga/twinwire">GitHub</a>, package on <a href="https://www.npmjs.com/package/twinwire">npm</a>.',
      copyright: 'Made by Studio Kimeiga.',
    },
  },
  markdown: {
    theme: { light: 'min-light', dark: 'tokyo-night' },
    // %TWINWIRE_VERSION% in a page is the version it was built from, code blocks included
    config: md => { md.core.ruler.before('normalize', 'version', state => { state.src = state.src.replaceAll('%TWINWIRE_VERSION%', version); }); },
  },
  vite: {
    // The one Node global in the server code the demos run in the page.
    define: { 'process.nextTick': 'queueMicrotask' },
    resolve: {
      alias: [
        { find: /^twinwire\/browser$/, replacement: dist('browser/twinwire.mjs') },
        { find: /^twinwire\/server$/, replacement: shim('teaching-server.ts') },
        { find: /^twinwire\/(client|netcode)$/, replacement: dist('$1/index.js') },
        { find: /^twinwire$/, replacement: dist('index.js') },
        { find: /^node:crypto$/, replacement: shim('node-crypto.ts') },
        { find: /^node:http$/, replacement: shim('node-http.ts') },
      ],
    },
    server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
    build: { chunkSizeWarningLimit: 900 },
  },
});

function sidebar() {
  return [
    { text: 'Guide', items: [
      { text: 'Getting started', link: '/guide/getting-started' },
      { text: 'Interactive demos', link: '/demos' },
      { text: 'Snapshot recovery', link: '/guide/recovery' },
      { text: 'The party example', link: '/guide/party' },
    ] },
    { text: 'How it works', items: [
      { text: 'Sessions that survive', link: '/how/sessions' },
      { text: 'Two delivery modes', link: '/how/two-wires' },
      { text: 'Snapshot interpolation', link: '/how/interpolation' },
      { text: 'Prediction and reconciliation', link: '/how/prediction' },
      { text: 'Delta snapshots', link: '/how/deltas' },
      { text: 'Interest management', link: '/how/interest' },
      { text: 'The lobby', link: '/how/lobby' },
    ] },
    { text: 'Reference', items: [
      { text: 'Entry points', link: '/reference/api/' },
      { text: 'twinwire/client', link: '/reference/api/client' },
      { text: 'twinwire/server', link: '/reference/api/server' },
      { text: 'Transport, tracing & resources', link: '/reference/api/transports' },
      { text: 'Named channels', link: '/reference/api/channels' },
      { text: 'Worker / Durable Object', link: '/reference/api/worker' },
      { text: 'twinwire/netcode', link: '/reference/api/netcode' },
      { text: 'twinwire/browser', link: '/reference/api/browser' },
      { text: 'Operations', link: '/reference/operations' },
      { text: 'Compatibility & verification', link: '/reference/verification' },
      { text: 'Adopting it', link: '/reference/adopting' },
      { text: 'Changelog', link: '/reference/changelog' },
    ] },
  ];
}
