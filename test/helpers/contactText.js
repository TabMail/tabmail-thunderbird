/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contactText.js: browser.tmContact for tests: the add-on's real piece on Thunderbird's real contact code
// (test/fixtures/mozilla), of the oldest supported version and of a current one.

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ICAL from '../fixtures/mozilla/Ical.sys.mjs';
import { checkAgainst } from './calendarSchemaCheck.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const VERSIONS = { 140: 'VCardUtils-esr140.sys.mjs', 162: 'VCardUtils.sys.mjs' };

/** Thunderbird's module, as `importESModule` gives it. */
export function thunderbirdContactCode(version = 162) {
  const source = read(`../fixtures/mozilla/${VERSIONS[version]}`).replace(/^import ICAL .*$/m, '').replace(/^export /gm, '');
  return runInNewContext(`${source}\n({ VCardUtils, VCardProperties, VCardPropertyEntry });`, {
    ICAL, Components: { ID: (id) => id }, ChromeUtils: { defineESModuleGetters() {}, generateQI: () => () => {} }, console,
  });
}

const FUNCTIONS = JSON.parse(read('../../chat/experiments/tmContact/schema.json'))[0].functions;

/** `args` as Thunderbird hands them on: refused when they are not what schema.json declares, a field left out as null. */
function asDeclared(name, args) {
  const { parameters } = FUNCTIONS.find((declared) => declared.name === name);
  return parameters.map((parameter, index) => {
    checkAgainst(parameter, args[index], `${name}.${parameter.name}`);
    if (parameter.type !== 'object') return args[index];
    return Object.fromEntries(Object.keys(parameter.properties).map((key) => [key, structuredClone(args[index][key] ?? null)]));
  });
}

/** browser.tmContact on `contactCode`: arguments and results as Thunderbird passes them. */
export function tmContact(contactCode = thunderbirdContactCode()) {
  const modules = {
    'resource://gre/modules/ExtensionCommon.sys.mjs': { ExtensionCommon: { ExtensionAPI: class {} } },
    'resource:///modules/VCardUtils.sys.mjs': contactCode,
  };
  const Api = runInNewContext(`${read('../../chat/experiments/tmContact/tmContact.sys.mjs')}\ntmContact;`, {
    ChromeUtils: { importESModule: (url) => modules[url] },
  });
  const api = new Api().getAPI().tmContact;
  return {
    read: async (...args) => structuredClone(await api.read(...asDeclared('read', args))),
    change: async (...args) => api.change(...asDeclared('change', args)),
  };
}
