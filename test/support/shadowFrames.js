/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * jsdom loads a frame when it is connected, but passes over the ones in a shadow tree: their contentDocument
 * stays null. Browsers load both. This loads such a frame when a test or the code under test first asks for it.
 */
export function loadFramesInShadowTrees(w) {
  const proto = w.HTMLIFrameElement.prototype;
  const own = Object.getOwnPropertyDescriptor(proto, 'contentDocument');
  Object.defineProperty(proto, 'contentDocument', {
    configurable: true,
    get() {
      const found = own.get.call(this);
      if (found || !this.isConnected || !(this.getRootNode() instanceof w.ShadowRoot)) return found;
      const impl = Object.getOwnPropertySymbols(this).find(symbol => symbol.description === 'impl');
      this[impl]._attach();
      return own.get.call(this);
    },
  });
}
