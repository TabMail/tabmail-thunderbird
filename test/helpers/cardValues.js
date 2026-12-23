/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A calendar card's text with each value (cardValue in chat/modules/helpers.js) as the bubble shows it.
export const withCardValues = (text) => String(text).replace(/`card-text:([^`]*)`/g, (_, value) => value.replace(/%(25|60)/g, (_, code) => (code === '25' ? '%' : '`')));
