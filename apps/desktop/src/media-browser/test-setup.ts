import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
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
