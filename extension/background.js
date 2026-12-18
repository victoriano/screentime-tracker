// Reports the active tab of the focused Chrome window to the local stt-agent.
const ENDPOINT = "http://127.0.0.1:47621/event";
let profile = null;

async function getProfile() {
  if (profile) return profile;
  const st = await chrome.storage.local.get("profileId");
  let id = st.profileId;
  if (!id) {
    id = crypto.randomUUID().slice(0, 8);
    await chrome.storage.local.set({ profileId: id });
  }
  let email = "";
  try {
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
    email = info.email || "";
  } catch (e) {}
  profile = { id: email || id, email };
  return profile;
}

async function send(event, tab, focused = true) {
  const p = await getProfile();
  const body = {
    event, ts: Date.now(), browser: "chrome", profile: p.id, email: p.email, focused,
    windowId: tab?.windowId, tabId: tab?.id, url: tab?.url, title: tab?.title, audible: !!tab?.audible,
  };
  try {
    await fetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) { /* agent not running: ignore */ }
}

async function reportActive(event) {
  const win = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
  if (!win || !win.focused) return send(event, null, false);
  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  if (tab && !tab.incognito) send(event, tab, true);
}

chrome.tabs.onActivated.addListener(() => reportActive("tab_activated"));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!tab.active) return;
  if (change.url || change.title || change.audible !== undefined || change.status === "complete") reportActive("tab_updated");
});
chrome.windows.onFocusChanged.addListener((winId) => {
  if (winId === chrome.windows.WINDOW_ID_NONE) send("window_blur", null, false);
  else reportActive("window_focus");
});
chrome.alarms.create("heartbeat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "heartbeat") reportActive("heartbeat"); });
chrome.runtime.onStartup.addListener(() => reportActive("startup"));
chrome.runtime.onInstalled.addListener(() => reportActive("installed"));
