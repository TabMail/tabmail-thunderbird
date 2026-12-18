/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../agent/modules/idbStorage.js',()=>({set:vi.fn(async()=>{})}));
vi.mock('../agent/modules/llm.js',()=>({sendChat:vi.fn(async()=>({assistant:'We test the program.'}))}));
vi.mock('../agent/modules/promptGenerator.js',()=>({getUserCompositionPrompt:vi.fn(async()=>'Use a concise style.')}));
vi.mock('../agent/modules/utils.js',()=>({log:vi.fn()}));
vi.mock('../chat/modules/helpers.js',()=>({formatTimestampForAgent:()=> '2026-09-13'}));
import {generateCorrection} from '../compose/modules/autocompleteGenerator.js';
import {sendChat} from '../agent/modules/llm.js';
import {set} from '../agent/modules/idbStorage.js';
beforeEach(()=>vi.clearAllMocks());
it.each([true,false])('ignores obsolete accepted reference in mode %s',async isLocal=>{
 await generateCorrection({userMessage:'We test the pasdrogram.',previousAcceptedSentence:'We test the program.',cursorPosition:20,isLocal,sessionId:123});
 const [messages]=sendChat.mock.calls[0];
 expect(messages[0]).toMatchObject({content:isLocal?'system_prompt_autocomplete_local':'system_prompt_autocomplete',text_to_correct:'We test the pasdrogram.',cursor_position:20,user_composition_prompt:'Use a concise style.'});
 expect(set).toHaveBeenCalledTimes(1);
 const history=set.mock.calls[0][0]['activeHistory:123'][0];
 expect(history).not.toHaveProperty('previous_accepted_sentence');
 expect(history.text_to_correct).toBe('We test the pasdrogram.');
 // Neither wire requests nor persisted history may carry the retired reference.
 expect(messages[0]).not.toHaveProperty('previous_accepted_sentence');
});

it('drops a correction the privacy filter stopped, quietly, like any unusable correction', async () => {
 const { PRIVACY_REFUSED } = await import('../agent/modules/privacyLoop.js');
 const { log } = await import('../agent/modules/utils.js');
 sendChat.mockResolvedValueOnce({ err: 'The privacy filter stopped this request (correctionChanged).', [PRIVACY_REFUSED]: true });
 expect(await generateCorrection({ userMessage: 'We test the pasdrogram.', cursorPosition: 20, isLocal: true, sessionId: 123 })).toBeNull();
 expect(set).not.toHaveBeenCalled();
 expect(log.mock.calls.filter(([, level]) => level === 'error')).toEqual([]);
});

it("seeds the related summary's hidden values into the correction that sends its blurb and detailed summary", async () => {
 const CODE = { kind: 'CODE', value: '739104' };
 await generateCorrection({ userMessage: 'Thanks for the locker.', cursorPosition: 5, isLocal: true, sessionId: 123,
  summaryBlurb: 'Gym locker 739104 is yours', summaryDetailed: 'Locker 739104 opens at six.', summaryHidden: [CODE] });
 const [messages, options] = sendChat.mock.calls[0];
 expect(messages[0]).toMatchObject({ blurb: 'Gym locker 739104 is yours', detailed_summary: 'Locker 739104 opens at six.' });
 expect(options.privacySeeded).toEqual([CODE]);
 await generateCorrection({ userMessage: 'Thanks.', cursorPosition: 5, isLocal: true, sessionId: 123 });
 expect(sendChat.mock.calls[1][1].privacySeeded).toEqual([]);
});
