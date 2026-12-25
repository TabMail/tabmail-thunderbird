/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// bridgeWords.js: the calendar edit and delete tools for tests of what a
// change writes and what its card shows. Those tests name the occurrences in
// the calendar bridge's words (edit_scope, delete_scope), as they name them
// to the bridge itself; the tools take `which_ones`, and change a whole
// series only after the user's answer in the chat. How the tools decide that
// is tested in calendarSeriesQuestion.test.js.

import { occurrencesMeant } from '../../chat/modules/calendarSeries.js';

const WHICH_ONES = { this_only: 'one', this_and_following: 'from_a_date_on', all: 'every_one' };

/** The chat after the user answered the question about this series. */
export function answered(ctx, details) {
  ctx.persistedTurns = [{ role: 'user', _type: 'normal', user_message: 'Change the series' }];
  occurrencesMeant({ whichOnes: 'every_one', details });
  ctx.persistedTurns.push(
    { role: 'assistant', _type: 'normal', content: 'Just this one, or all of them, past ones too?' },
    { role: 'user', _type: 'normal', user_message: 'All of them' },
  );
}

/** `tool`'s `run`, taking the bridge's words. No scope: as the bridge reads that. A call that has `which_ones` goes to the tool as it is. */
export function inBridgeWords(tool, ctx) {
  return async (args = {}, options) => {
    if ('which_ones' in args) return tool.run(args, options);
    const { edit_scope, delete_scope, ...rest } = args;
    const scope = edit_scope || delete_scope || (rest.recurrence_id ? 'this_only' : 'all');
    if (scope === 'all') {
      const details = await globalThis.browser.tmCalendar.getCalendarEventDetails?.(String(rest.event_id));
      if (details?.isRecurring) answered(ctx, details);
    }
    return tool.run({ ...rest, which_ones: WHICH_ONES[scope] ?? scope }, options);
  };
}
