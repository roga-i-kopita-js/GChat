/* The same media bridge as the production PWA, without a shell cache. */
importScripts('/pwa/media.js');
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  if (event.data === 'GCHAT_ACTIVATE_TEST_WORKER') {
    event.waitUntil(self.skipWaiting());
  }
});
self.addEventListener('fetch', (event) => {
  serveAttachmentMedia(event);
});
