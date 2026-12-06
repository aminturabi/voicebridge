// Opens the full translator app in a new tab (popups close and would kill the mic stream).
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("translator.html") });
});
