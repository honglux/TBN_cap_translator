// TBN+ page, ISOLATED world. Content scripts declared in the manifest cannot be ES modules, so this
// stub only loads the real orchestrator (content.js) as one. Everything else lives there.
(() => {
  import(chrome.runtime.getURL("src/content/content.js")).catch((error) => {
    console.error("[TBN-Sub] 字幕模块加载失败", error);
  });
})();
