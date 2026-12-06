// The agent loop runs in the side panel (a long-lived extension page), not here,
// because an MV3 service worker can be stopped while waiting minutes for a CPU-bound VLM.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error('sidePanel setup failed', err));
