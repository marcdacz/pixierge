import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// Node 26 defines a disabled `localStorage` global (no --localstorage-file),
// and vitest's jsdom environment leaves the public window property undefined
// on its own property, so tests would see `undefined`. The jsdom window still
// holds its Storage instance; point the globals at it so the renderer's
// preference code is exercised with the same API the packaged app exposes.
const jsdomWindow = document.defaultView as
  | (Window & { _localStorage?: Storage; Storage?: typeof Storage })
  | null;
const jsdomStorage = jsdomWindow?.localStorage ?? jsdomWindow?._localStorage;
const globalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
)?.value as Storage | undefined;
if (jsdomStorage && !globalStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: jsdomStorage,
  });
}
if (jsdomWindow?.Storage && !globalThis.Storage) {
  Object.defineProperty(globalThis, "Storage", {
    configurable: true,
    value: jsdomWindow.Storage,
  });
}

afterEach(cleanup);
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close = function () {
  this.removeAttribute("open");
};
Object.defineProperty(HTMLElement.prototype, "clientWidth", {
  get() {
    return 1000;
  },
});
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  get() {
    return 700;
  },
});
