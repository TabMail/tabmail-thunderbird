/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext, runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadFramesInShadowTrees } from './support/shadowFrames.js';

// The compose modules print from timers and page events, some as this file ends, and a line still on its way
// to Vitest then fails the whole run. No test here reads what they print.
for (const method of ['debug', 'info', 'log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation(() => {});

const windows = [];
function setup(html = '') {
  const dom = new JSDOM(`<body contenteditable="true">${html}</body>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  windows.push(w);
  loadFramesInShadowTrees(w);
  w.browser = { runtime: { getURL: path => `https://example.com/${path}`, sendMessage: vi.fn(), onMessage: { addListener: vi.fn(), removeListener: vi.fn() } }, storage: { local: { set: vi.fn() } } };
  w.Range.prototype.getBoundingClientRect = function () {
    const top = Math.floor(this.startOffset / 30) * 20 + 20;
    return { left: (this.startOffset % 30) * 8 + 8, right: (this.startOffset % 30) * 8 + 16, top, bottom: top + 20, height: 20, width: 8 };
  };
  w.Range.prototype.getClientRects = function () { return [this.getBoundingClientRect()]; };
  for (const name of ['libs/jsdiff.min.js', 'libs/diff-match-patch.js', 'modules/config.js', 'modules/logger.js', 'modules/state.js', 'modules/sentences.js', 'modules/tokens.js', 'modules/dom.js', 'modules/core.js', 'modules/diff.js', 'modules/previewModel.js', 'modules/richText.js', 'modules/preview.js', 'modules/autohideDiff.js', 'modules/events.js', 'modules/caret.js', 'modules/inlineEditor.js']) {
    const filename = resolve('compose', name);
    runInContext(readFileSync(filename, 'utf8'), dom.getInternalVMContext(), { filename });
  }
  installNativeModel(w);
  const tm = w.TabMail;
  tm.log = { debug() {}, trace() {}, info() {}, warn() {}, error() {} };
  tm.state.editorRef = w.document.body;
  tm.state.correctedText = '';
  const node = w.document.body.firstChild || w.document.body;
  const r = w.document.createRange(); r.setStart(node, 0); r.collapse(true);
  w.getSelection().addRange(r);
  return { w, tm, body: w.document.body };
}
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

// A stateful command model with distinct text/HTML semantics. Actual Gecko
// transactions and undo are additionally checked by test/manual probes.
function installNativeModel(w) {
  w.document.execCommand = vi.fn((command, ui, value) => {
    if (!['insertHTML', 'insertText'].includes(command)) return false;
    const range = w.getSelection().getRangeAt(0);
    range.deleteContents();
    range.insertNode(command === 'insertHTML' ? range.createContextualFragment(value) : w.document.createTextNode(value));
    w.document.body.dispatchEvent(new w.InputEvent('input', {bubbles:true, inputType:'insertText'}));
    return true;
  });
}

vi.mock('../agent/modules/config.js',()=>({SETTINGS:{},getBackendUrl:()=> 'https://example.com'}));
vi.mock('../agent/modules/idbStorage.js',()=>({}));
vi.mock('../agent/modules/utils.js',()=>({getUniqueMessageKey:vi.fn()}));
vi.mock('../compose/modules/autocompleteGenerator.js',()=>({generateCorrection:vi.fn()}));
vi.mock('../compose/modules/edit.js',()=>({runComposeEdit:vi.fn()}));
vi.mock('../compose/modules/draftRecipients.js',()=>({addWords:vi.fn(),nameAdded:vi.fn(),recipientsChanged:vi.fn(),close:vi.fn(),forget:vi.fn()}));
import {runComposeEdit} from '../compose/modules/edit.js';
import {tbHeaderParser,pillsFromHeader,headerFromPills,composeApiList} from './helpers/tbComposeRecipients.js';
async function wireBackground(w, requestedTab = 1, version = '145') {
  vi.resetModules();
  const listeners = new Set();
  const current = {to:['first@example.com'],cc:[],bcc:[],subject:'Synthetic',type:'new'};
  const otherCurrent={to:['other@example.com'],cc:['other-copy@example.com'],bcc:[],subject:'Other window',type:'new'};
  const stores=new Map([[1,current],[2,otherCurrent]]);
  const api={runtime:{onMessage:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},getURL:p=>p},
    compose:{getComposeDetails:vi.fn(async id=>{const state=stores.get(id);return {...structuredClone(state),...Object.fromEntries(['to','cc','bcc'].map(field=>[field,composeApiList(hp,headerFromPills(hp,state[field]))]))}}),setComposeDetails:vi.fn((id,patch)=>Object.assign(stores.get(id),structuredClone(patch))),onBeforeSend:{addListener:vi.fn()}},
    scripting:{compose:{unregisterScripts:vi.fn(async()=>{}),registerScripts:vi.fn(async()=>{})}},
    tabs:{sendMessage:vi.fn(async()=>{}),onRemoved:{addListener:vi.fn(),removeListener:vi.fn()}}};
  // Each window's store holds its address pills (their fullAddress) by field, and
  // compose.setComposeDetails records each native recipient write. Native fields are
  // header strings and the public compose API gives lists, each converted as
  // Thunderbird converts them, with Thunderbird's own parser of this version.
  const hp=tbHeaderParser(version);
  const makeWindow=id=>{
    const root=w.document.createElement('div');let rendered;
    // Native recipient writers materialize committed pills and clear row input.
    // Keep the DOM in sync with this window's independent recipient store.
    const refreshRows=()=>{
      const key=JSON.stringify(['to','cc','bcc'].map(field=>stores.get(id)[field]));
      if(key===rendered)return;
      rendered=key;root.replaceChildren();
      for(const field of ['to','cc','bcc']) {
        const row=w.document.createElement('div');row.className='address-row';row.dataset.recipienttype='addr_'+field;
        const input=w.document.createElement('input');input.className='address-row-input';row.append(input);
        for(const address of stores.get(id)[field]) {
          const pill=w.document.createElement('mail-address-pill');pill.fullAddress=address;pill.isEditing=false;row.append(pill);
        }
        root.append(row);
      }
    };
    refreshRows();
    return {closed:false,gCurrentIdentity:{},document:{activeElement:{focus:vi.fn()},querySelector:vi.fn(selector=>{refreshRows();return root.querySelector(selector)})},
      GetComposeDetails:()=>Object.fromEntries(['to','cc','bcc'].map(field=>[field,headerFromPills(hp,stores.get(id)[field])])),
      SetComposeDetails:patch=>{api.compose.setComposeDetails(id,Object.fromEntries(Object.entries(patch).map(([key,value])=>[key,pillsFromHeader(hp,value)])));refreshRows();}};
  };
  const nativeWindow=makeWindow(1),otherWindow=makeWindow(2);
  let sequence=0;
  // Use the shipped registration and declared methods, not an API injected
  // regardless of packaging. This is limited to this experiment's boundary.
  const registration=JSON.parse(readFileSync(resolve('manifest.json'),'utf8')).experiment_apis?.tmComposeRecipients;
  let experiment;
  if(registration?.parent?.scopes.includes('addon_parent') && registration.parent.paths.some(path=>path.join('.')==='tmComposeRecipients')) {
    const schema=JSON.parse(readFileSync(resolve(registration.schema),'utf8')).find(entry=>entry.namespace==='tmComposeRecipients');
    const filename=resolve(registration.parent.script);
    const Experiment=runInNewContext(readFileSync(filename,'utf8')+'\n;tmComposeRecipients;',{
      ChromeUtils:{importESModule:path=>path==='resource://gre/modules/ExtensionCommon.sys.mjs'?{ExtensionCommon:{ExtensionAPIPersistent:class{},EventManager:class{api(){return{addListener(){}};}}}}:path==='resource:///modules/MailServices.sys.mjs'?{MailServices:{headerParser:hp}}:path==='resource:///modules/ExtensionMessages.sys.mjs'?{parseEncodedAddrHeader:(header,emailOnly)=>composeApiList(hp,header,emailOnly)}:(()=>{throw Error('Unknown native module: '+path)})()},
      Services:{uuid:{generateUUID:()=>({toString:()=>String(++sequence)})}}
    },{filename});
    experiment=new Experiment();
    // Thunderbird asks the one experiment for its API once for each page that uses it.
    const page=()=>experiment.getAPI({extension:{tabManager:{get:id=>({type:'messageCompose',nativeTab:id===1?nativeWindow:otherWindow})}}}).tmComposeRecipients;
    const nativeAPI=page();api._otherPage=page;
    // Model the schema types used by this API; unknown types fail closed.
    const validate=(value,definition)=>{
      if(definition.optional && value==null)return;
      if(definition.$ref)definition=schema.types.find(type=>type.id===definition.$ref);
      switch(definition.type) {
        case 'integer': if(!Number.isInteger(value))throw TypeError('Expected integer');break;
        case 'string': if(typeof value!=='string')throw TypeError('Expected string');break;
        case 'array': if(!Array.isArray(value))throw TypeError('Expected array');value.forEach(item=>validate(item,definition.items));break;
        case 'object':
          if(!value||typeof value!=='object'||Array.isArray(value))throw TypeError('Expected object');
          for(const [key,property] of Object.entries(definition.properties))validate(value[key],property);
          break;
        default: throw TypeError('Unsupported experiment schema type');
      }
    };
    api.tmComposeRecipients=Object.fromEntries((schema?.functions||[]).map(method=>[method.name,vi.fn((...args)=>{
      method.parameters.forEach((parameter,index)=>validate(args[index],parameter));
      if(method.name==='commit') {
        const patchType=schema.types.find(type=>type.id===method.parameters[3].$ref);
        const defaults=Object.fromEntries(Object.entries(patchType.properties).filter(([,property])=>property.optional).map(([field])=>[field,null]));
        args[3]={...defaults,...args[3]};
      }
      return nativeAPI[method.name](...args);
    })]));
    for(const {name} of schema?.events||[])api.tmComposeRecipients[name]={addListener:vi.fn()};
  }
  api._nativeWindow=nativeWindow;api._experiment=experiment;
  globalThis.browser=globalThis.messenger=api;globalThis.window={};
  await import('../compose/background.js');
  w.browser.runtime.sendMessage=vi.fn(message=>[...listeners].map(f=>f(message,{tab:{id:requestedTab}})).find(v=>v!==undefined));
  return {api,current,otherCurrent};
}
afterEach(()=>{delete globalThis.browser;delete globalThis.messenger;delete globalThis.window;runComposeEdit.mockReset()});
it.each(['new','reply','forward'])('asks for a %s window\'s edit signed as the identity that window sends from (#472)',async type=>{
 const {w,tm}=setup('<p>A synthetic draft ready to save.</p>');
 const {current,otherCurrent}=await wireBackground(w);
 current.identityId='id2';otherCurrent.identityId='id1';
 current.type=type;if(type!=='new')current.relatedMessageId=5;
 tm.state.editChatHistory=[];
 runComposeEdit.mockResolvedValueOnce({body:'',error:'empty_edit_body',chatHistory:[]});
 tm.showInlineEditDropdown();
 await tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(runComposeEdit).toHaveBeenCalledTimes(1);
 expect(runComposeEdit).toHaveBeenCalledWith(expect.objectContaining({identityId:'id2',mode:type}));
});
it.each([
 ['another name asks the edit again once, signed as that one',['id1'],['id2','id1'],'Edit 2'],
 ['an identity with no name asks again as that one, never keeping the earlier name',['id4'],['id2','id4'],'Edit 2'],
 ['an identity of the same name keeps the edit',['id3'],['id2'],'Edit 1'],
 ['switched again during the repeat asks once more',['id1','id2'],['id2','id1','id2'],'Edit 3'],
])('From switched while the edit is written: %s (#473)',async(_,switches,asked,kept)=>{
 const {w,tm}=setup('<p>A synthetic draft ready to save.</p>');
 const {api,current}=await wireBackground(w);
 const names={id1:'First Person',id2:'Second Person',id3:'Second Person',id4:''};
 api.identities={get:vi.fn(async id=>({id,name:names[id],email:id+'@example.com'}))};
 current.identityId='id2';
 tm.state.editChatHistory=[];
 runComposeEdit.mockImplementation(async()=>{current.identityId=switches.shift()??current.identityId;return {body:'Edit '+runComposeEdit.mock.calls.length,chatHistory:[]};});
 tm.showInlineEditDropdown();
 await tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(runComposeEdit.mock.calls.map(([sent])=>sent.identityId)).toEqual(asked);
 // A repeat differs from the first request only in who writes.
 const [first,...later]=runComposeEdit.mock.calls.map(([sent])=>sent);
 for(const sent of later)expect(sent).toEqual({...first,identityId:sent.identityId});
 const sends=w.browser.runtime.sendMessage.mock;
 const results=await Promise.all(sends.results.map(result=>result.value));
 expect(results.filter(result=>result?.body).map(result=>result.body)).toEqual([kept]);
});
it('an edit is asked once while From stays the same, even when an identity lookup fails (#473)',async()=>{
 const {w,tm}=setup('<p>A synthetic draft ready to save.</p>');
 const {api,current}=await wireBackground(w);
 api.identities={get:vi.fn(async id=>({id,name:'Second Person',email:id+'@example.com'})).mockRejectedValueOnce(new Error('synthetic failure'))};
 current.identityId='id2';
 tm.state.editChatHistory=[];
 runComposeEdit.mockImplementation(async()=>({body:'Edit '+runComposeEdit.mock.calls.length,chatHistory:[]}));
 tm.showInlineEditDropdown();
 await tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(runComposeEdit).toHaveBeenCalledTimes(1);
});
it('words typed while an edit is asked again for a switched From survive (#473)',async()=>{
 const {w,tm,body}=setup('<p>Draft.</p>');
 const {api,current}=await wireBackground(w);
 api.identities={get:vi.fn(async id=>({id,name:id,email:id+'@example.com'}))};
 current.identityId='id2';
 tm.state.editChatHistory=[];
 runComposeEdit.mockImplementation(async()=>{
  current.identityId='id1';
  if(runComposeEdit.mock.calls.length===2)body.querySelector('p').textContent='Draft with newer words.';
  return {body:'An edit of the older draft.',chatHistory:[{userRequest:'Expand the draft'}]};
 });
 tm.showInlineEditDropdown();
 await tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(runComposeEdit).toHaveBeenCalledTimes(2);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Draft with newer words.');
 expect(tm.state.editChatHistory).toEqual([]);
});
it.each(['empty','whitespace'])('keeps %s recovery visible but outside serialized mail, then applies a retry',async outcome=>{
 const {w,tm,body}=setup('<p>A synthetic draft ready to save.</p>');
 const {api,current}=await wireBackground(w);
 tm.state.editChatHistory=[];
 runComposeEdit.mockResolvedValueOnce({body:outcome==='empty'?'':'   ',error:'empty_edit_body',chatHistory:[]});
 tm.showInlineEditDropdown();
 const wrapper=w.document.getElementById('tm-inline-edit');
 await tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper});
 expect(runComposeEdit).toHaveBeenCalledTimes(1);
 expect(wrapper.isConnected).toBe(true);
 const alert=wrapper.querySelector('[role="alert"]') || wrapper.shadowRoot.querySelector('.tm-inline-actions').shadowRoot.querySelector('[role="alert"]');
 expect(alert.textContent).toBe('No usable edit was returned. Please try again.');
 expect(alert.nextElementSibling.className).toBe('tm-compose-actions');
 const warningCSS=alert.getRootNode().querySelector('style').textContent;
 expect(warningCSS).toMatch(/\.tm-inline-error\s*\{[^}]*color:\s*var\(--tag-tm-archive\)/);
 expect(wrapper._tm_container.style.visibility).toBe('');
 expect(wrapper._tm_executing).toBe(false);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('A synthetic draft ready to save.');
 expect(tm.state.editChatHistory).toEqual([]);
 expect(current.to).toEqual(['first@example.com']);
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(w.document.execCommand).not.toHaveBeenCalled();
 expect(w.document.documentElement.outerHTML).not.toContain(alert.textContent);
 const history=[{userRequest:'Expand the draft'}];
 let answer;runComposeEdit.mockReturnValueOnce(new Promise(done=>{answer=done;}));
 const retry=tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper});
 await vi.waitFor(()=>expect(runComposeEdit).toHaveBeenCalledTimes(2));
 // The old message is gone while the new try runs.
 expect(wrapper.isConnected).toBe(true);expect(alert.isConnected).toBe(false);
 answer({body:'An expanded synthetic draft.',chatHistory:history});await retry;
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('An expanded synthetic draft.');
 expect(tm.state.editChatHistory).toEqual(history);
 expect(current.to).toEqual(['first@example.com']);
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(w.document.execCommand).toHaveBeenCalledTimes(1);
 expect(w.document.documentElement.outerHTML).not.toContain('No usable edit was returned');
});

it.each(['structural','native-false','native-throw'])('preserves the instruction after %s refusal and applies a later retry',async kind=>{
 const html=kind==='structural'?'<p>First sentence.</p><p>Second sentence.</p>':'<p>Draft.</p>';
 const {w,tm,body}=setup(html),{api,current}=await wireBackground(w);
 const original=tm.extractUserAndQuoteTexts(body).originalUserMessage;
 const instruction='Please revise this draft.';
 const proposed=kind==='structural'?'First sentence. Second sentence.':'Expanded draft.';
 const previous=[{userRequest:'Earlier successful edit'}];tm.state.editChatHistory=previous;
 if(kind==='native-false')w.document.execCommand.mockReturnValue(false);
 if(kind==='native-throw')w.document.execCommand.mockImplementation(()=>{throw Error('Synthetic native refusal')});
 runComposeEdit.mockResolvedValueOnce({body:proposed,chatHistory:[...previous,{userRequest:instruction}]});
 tm.showInlineEditDropdown();const wrapper=w.document.getElementById('tm-inline-edit');
 wrapper._tm_iinput.value=instruction;
 await tm._runInlineEditInstruction({instruction,wrapper});
 expect(runComposeEdit).toHaveBeenCalledWith(expect.objectContaining({body:original,request:instruction}));
 expect(w.document.execCommand).toHaveBeenCalledTimes(kind==='structural'?0:1);
 const retry=w.document.getElementById('tm-inline-edit');
 expect(retry?.isConnected).toBe(true);
 expect(retry._tm_iinput.value).toBe(instruction);
 expect(retry._tm_executing).not.toBe(true);
 const alert=retry.shadowRoot.querySelector('.tm-inline-actions').shadowRoot.querySelector('[role="alert"]');
 expect(alert.textContent).toContain('could not be applied');
 expect(body.innerHTML).toBe(html);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe(original);
 expect(tm.state.editChatHistory).toEqual(previous);
 expect(current.to).toEqual(['first@example.com']);
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(w.document.documentElement.outerHTML).not.toContain(alert.textContent);
 installNativeModel(w);
 const revised=kind==='structural'?'Revised sentence.\nSecond sentence.':'Expanded draft.';
 const history=[...previous,{userRequest:instruction}];
 runComposeEdit.mockResolvedValueOnce({body:revised,chatHistory:history});
 await tm._runInlineEditInstruction({instruction,wrapper:retry});
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 expect(w.document.execCommand).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe(revised);
 expect(tm.state.editChatHistory).toEqual(history);
 expect(runComposeEdit).toHaveBeenCalledTimes(2);
});

it.each(['typing','composition'])('does not reopen old instructions over newer %s',async action=>{
 const {w,tm,body}=setup('<p>Draft.</p>');tm.attachAutocomplete(body);
 await wireBackground(w);let resolveEdit;
 runComposeEdit.mockImplementation(()=>new Promise(resolve=>resolveEdit=resolve));
 tm.showInlineEditDropdown();const wrapper=w.document.getElementById('tm-inline-edit');
 const pending=tm._runInlineEditInstruction({instruction:'An older instruction',wrapper});
 await vi.waitFor(()=>expect(runComposeEdit).toHaveBeenCalledTimes(1));
 if(action==='typing')body.querySelector('p').textContent='Newer draft.';
 else body.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true}));
 resolveEdit({body:'An older result.',chatHistory:[{userRequest:'An older instruction'}]});
 await pending;
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 expect(w.document.execCommand).not.toHaveBeenCalled();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe(action==='typing'?'Newer draft.':'Draft.');
 expect(tm.state.editChatHistory||[]).toEqual([]);
});

// Exercise the registered background handler and the actual inline consumer:
// receiving a proposal is not authorization to write native recipients.
it.each(['accepted','recipient-only','dismissed','sent','body-refused','body-changed','recipients-changed','empty'])('commits recipient proposals only for accepted current edits: %s',async outcome=>{
 const {w,tm,body}=setup('<p>Draft.</p>');
 const {api,current}=await wireBackground(w);
 const history=[{userRequest:'Earlier'}];tm.state.editChatHistory=history;
 let resolveResult;
 runComposeEdit.mockImplementation(()=>new Promise(resolve=>{resolveResult=resolve}));
 tm.showInlineEditDropdown();const wrapper=w.document.getElementById('tm-inline-edit');
 const pending=tm._runInlineEditInstruction({instruction:'Add a recipient',wrapper});
 await vi.waitFor(()=>expect(resolveResult).toBeTypeOf('function'));
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 if(outcome==='dismissed')tm.cancelInlineEditDropdown();
 if(outcome==='sent'){
  // The user sends while the edit still runs: the email goes out as it stands, and the answer changes nothing.
  Object.assign(w.browser.storage,{local:{get:async defaults=>defaults,set:vi.fn()},onChanged:{addListener(){},removeListener(){}}});
  const asked=w.browser.runtime.onMessage.addListener;asked.mockClear();
  w.eval(readFileSync(resolve('compose/compose-autocomplete.js'),'utf8'));
  expect(asked).toHaveBeenCalled();
  for(const [listener] of asked.mock.calls)await listener({command:'cleanupBeforeSend'},{});
  expect(wrapper.isConnected).toBe(false);
 }
 if(outcome==='body-refused')w.document.execCommand.mockReturnValue(false);
 if(outcome==='body-changed')body.firstChild.textContent='Newer draft.';
 if(outcome==='recipients-changed')current.to=['newer@example.com'];
 resolveResult({body:outcome==='empty'?'':outcome==='recipient-only'?'Draft.':'Expanded draft.',
   toDelta:{adds:[{name:'Example',email:'added@example.com'}],removes:[]},chatHistory:[...history,{userRequest:'Add a recipient'}]});
 await pending;
 const accepted=['accepted','recipient-only','recipients-changed'].includes(outcome);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe(outcome==='body-changed'?'Newer draft.':accepted&&outcome!=='recipient-only'?'Expanded draft.':'Draft.');
 expect(current.to).toEqual(outcome==='recipients-changed'?['newer@example.com']:accepted?['first@example.com','Example <added@example.com>']:['first@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(accepted&&outcome!=='recipients-changed'?1:0);
 expect(tm.state.editChatHistory).toHaveLength(accepted?2:1);
});

it('rejects replay and a superseded commit while native details are pending',async()=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'added@example.com'}],removes:['*']}});
 const run=()=>w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Change recipients'});
 const first=await run();
 let release;
 const nativeCommit=api.tmComposeRecipients.commit.getMockImplementation();
 api.tmComposeRecipients.commit.mockImplementationOnce((...args)=>new Promise(r=>{release=()=>nativeCommit(...args).then(r)}));
 const commit={type:'commitInlineComposeRecipients',recipientEdit:first.recipientEdit};
 const pending=w.browser.runtime.sendMessage(commit);
 await run();release();
 await pending;expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 const last=await run();const lastCommit={type:'commitInlineComposeRecipients',recipientEdit:last.recipientEdit};
 await w.browser.runtime.sendMessage(lastCommit);await w.browser.runtime.sendMessage(lastCommit);
 expect(current.to).toEqual(['added@example.com']);expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});

it.each(['to','cc','bcc'])('preserves delta semantics and rejects newer %s recipients',async field=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 current[field]=['"Example" <keep@example.com>','remove@example.com'];
 const delta={adds:[{email:'KEEP@example.com'},{name:'New',email:'new@example.com'},{email:'*'}],removes:['REMOVE@example.com']};
 runComposeEdit.mockResolvedValue({body:'Draft.',[field+'Delta']:delta});
 const run=()=>w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 const proposal=await run();await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:proposal.recipientEdit});
 expect(current[field]).toEqual(['Example <keep@example.com>','New <new@example.com>']);
 const stale=await run();current[field]=['manual@example.com'];
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:stale.recipientEdit});
 expect(current[field]).toEqual(['manual@example.com']);expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});
it.each(['read','write'])('native recipient %s failure does not corrupt body/history or retry the write',async failure=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 const baseline=structuredClone(current);
 runComposeEdit.mockResolvedValue({body:'Expanded.',chatHistory:[{userRequest:'Expand'}],toDelta:{adds:[{email:'new@example.com'}],removes:[]}});
 if(failure==='read')api._nativeWindow.GetComposeDetails=()=>{throw Error('Synthetic read failure')};
 else api.compose.setComposeDetails.mockImplementationOnce(()=>{throw Error('Synthetic write failure')});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Expand',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded.');expect(tm.state.editChatHistory).toEqual([{userRequest:'Expand'}]);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(failure==='read'?0:1);
 expect(api.tmComposeRecipients.commit).toHaveBeenCalledTimes(1);
 expect(current).toEqual(baseline);
});
it('forgets recipient operations on extension shutdown',async()=>{
 const {w}=setup('Draft.');const {api}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'new@example.com'}],removes:[]}});
 const proposal=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 api._experiment.onShutdown();
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:proposal.recipientEdit});
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
});

it.each(Array.from({length:12},(_,i)=>i+1))('keeps the newest recipient action under seeded delayed results (%s)',async seed=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 let state=Math.imul(seed,0x9e3779b9)>>>0;const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296};
 const pendingResults=[];
 runComposeEdit.mockImplementation(()=>new Promise(resolve=>pendingResults.push(resolve)));
 const start=()=>{tm.showInlineEditDropdown();return tm._runInlineEditInstruction({instruction:'Update',wrapper:w.document.getElementById('tm-inline-edit')})};
 const first=start();await vi.waitFor(()=>expect(pendingResults).toHaveLength(1));tm.cancelInlineEditDropdown();
 const second=start();await vi.waitFor(()=>expect(pendingResults).toHaveLength(2));
 const manual=random()<0.5;if(manual)current.to=['manual@example.com'];
 const order=random()<0.5?[0,1]:[1,0];
 for(const n of order){for(let j=0,count=Math.floor(random()*4);j<count;j++)await Promise.resolve();pendingResults[n]({body:'Draft.',toDelta:{adds:[{email:`proposal${n}@example.com`}],removes:['*']}});await Promise.resolve();}
 await Promise.all([first,second]);
 expect(current.to).toEqual(manual?['manual@example.com']:['proposal1@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(manual?0:1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Draft.');
});

it.each(['manual','newer-request','closed'])('rejects an obsolete proposal at the actual native commit boundary: %s',async change=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'proposal@example.com'}],removes:['*']}});
 const run=()=>w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 const proposal=await run();
 const originalCommit=api.tmComposeRecipients.commit.getMockImplementation();let release;
 api.tmComposeRecipients.commit.mockImplementationOnce((...args)=>new Promise((resolve,reject)=>{release=()=>originalCommit(...args).then(resolve,reject)}));
 const pending=w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:proposal.recipientEdit});
 if(change==='manual')current.to=['manual@example.com'];
 if(change==='newer-request')await run();
 if(change==='closed')api._nativeWindow.closed=true;
 release();
 if(change==='closed')await expect(pending).rejects.toThrow('Invalid compose tab');else await pending;
 expect(current.to).toEqual(change==='manual'?['manual@example.com']:['first@example.com']);expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
});
it('does not allow another compose window to consume a proposal',async()=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'new@example.com'}],removes:[]}});
 const result=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 const p=result.recipientEdit;
 expect(await api.tmComposeRecipients.commit(2,p.id,p.baseline,{to:{adds:[{name:'',email:'wrong@example.com'}],removes:[]}})).toBe(false);
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:p});
 expect(current.to).toEqual(['first@example.com','new@example.com']);
});
it('applies an edit although another page starts to use the API meanwhile',async()=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',ccDelta:{adds:[{email:'proposal@example.com'}],removes:[]}});
 const {recipientEdit}=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 await api._otherPage().read(2);
 expect(await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit})).toEqual({applied:true});
 expect(current.cc).toEqual(['proposal@example.com']);
});
it('an edit hands over its words, and once applied whom the draft had before',async()=>{
 const {w}=setup('Draft.');await wireBackground(w);
 const {addWords,nameAdded}=await import('../compose/modules/draftRecipients.js');addWords.mockClear();nameAdded.mockClear();
 runComposeEdit.mockResolvedValue({body:'Draft.',ccDelta:{adds:[{email:'proposal@example.com'}],removes:[]}});
 const {recipientEdit}=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 expect(addWords.mock.calls).toEqual([[1,['Update']]]);expect(nameAdded).not.toHaveBeenCalled();
 expect(await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit})).toEqual({applied:true});
 expect(nameAdded.mock.calls).toEqual([[1,{to:[{name:'',email:'first@example.com'}],cc:[],bcc:[]}]]);
 // A proposal that is refused names nobody.
 expect(await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit})).toEqual({applied:false});
 expect(nameAdded).toHaveBeenCalledTimes(1);
});
it('the chat hands over the words that led to a draft before its recipients are named',async()=>{
 const {w}=setup('Draft.');await wireBackground(w);
 const {addWords,nameAdded}=await import('../compose/modules/draftRecipients.js');addWords.mockClear();nameAdded.mockClear();
 await w.browser.runtime.sendMessage({type:'nameAddedRecipients',tabId:9,before:null,words:['write to Ann']});
 expect(addWords.mock.calls).toEqual([[9,['write to Ann']]]);expect(nameAdded.mock.calls).toEqual([[9,null]]);
 expect(addWords.mock.invocationCallOrder[0]).toBeLessThan(nameAdded.mock.invocationCallOrder[0]);
});
it('finishes the native check/write before a queued later user action',async()=>{
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'proposal@example.com'}],removes:['*']}});
 const result=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 const readNative=api._nativeWindow.GetComposeDetails;
 api._nativeWindow.GetComposeDetails=()=>{const snapshot=readNative();queueMicrotask(()=>{current.to=['manual@example.com']});return snapshot};
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:result.recipientEdit});
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(current.to).toEqual(['manual@example.com']);
});

it.each(['to', 'cc', 'bcc'].flatMap(field => ['input', 'pill'].map(kind => [field, kind])))('preserves unfinished manual %s %s edits', async (field, kind) => {
 const {w}=setup('Draft.');const {api,current}=await wireBackground(w);
 runComposeEdit.mockResolvedValue({body:'Draft.',toDelta:{adds:[{email:'proposal@example.com'}],removes:['*']}});
 const result=await w.browser.runtime.sendMessage({type:'runInlineComposeEdit',body:'Draft.',request:'Update'});
 const input={value:kind==='input'?'unfinished@':''};const pill={isEditing:kind==='pill'};
 api._nativeWindow.document.querySelector.mockImplementation(selector=>selector===`.address-row[data-recipienttype="addr_${field}"]`?{
  querySelector:selector=>selector==='.address-row-input'?input:null,
  querySelectorAll:selector=>selector==='mail-address-pill'?[pill]:[]
 }:null);
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:result.recipientEdit});
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();expect(current.to).toEqual(['first@example.com']);
 expect(input.value).toBe(kind==='input'?'unfinished@':'');expect(pill.isEditing).toBe(kind==='pill');
 // A refused proposal is consumed, not deferred until the user's input is gone.
 input.value='';pill.isEditing=false;
 await w.browser.runtime.sendMessage({type:'commitInlineComposeRecipients',recipientEdit:result.recipientEdit});
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
});

it('keeps newer accepted body, history, baseline and recipients when an older recipient commit completes late', async()=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 runComposeEdit.mockImplementation(async args=>({body:args.request==='First'?'First draft.':'Newest draft.',chatHistory:[...args.chatHistory,{userRequest:args.request}],toDelta:{adds:[{email:args.request==='First'?'first-proposal@example.com':'newest@example.com'}],removes:['*']}}));
 let release;const native=api.tmComposeRecipients.commit.getMockImplementation();
 api.tmComposeRecipients.commit.mockImplementationOnce((...args)=>new Promise((resolve,reject)=>{release=()=>native(...args).then(resolve,reject)}));
 const start=instruction=>{tm.showInlineEditDropdown();return tm._runInlineEditInstruction({instruction,wrapper:w.document.getElementById('tm-inline-edit')})};
 const first=start('First');await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('First draft.');expect(current.to).toEqual(['first@example.com']);
 await start('Second');expect(current.to).toEqual(['newest@example.com']);
 release();await first;
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Newest draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'First'},{userRequest:'Second'}]);
 expect(tm.state.originalText).toBe('Newest draft.');
 expect(current.to).toEqual(['newest@example.com']);expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});

it.each(['first@example.com','First Person <first@example.com>'])('accepts native header strings with public array baselines: %s',async address=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 current.to=[address];current.cc=['Copy Person <copy@example.com>'];current.bcc=['blind@example.com'];
 runComposeEdit.mockResolvedValue({body:'Expanded draft.',chatHistory:[{userRequest:'Update'}],toDelta:{adds:[{email:'added@example.com'}],removes:[]}});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Update',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Update'}]);
 expect(current.to).toEqual([address,'added@example.com']);
 expect(current.cc).toEqual(['Copy Person <copy@example.com>']);expect(current.bcc).toEqual(['blind@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});

async function actualDeltaProducer(fields) {
 const {processEditJson}=await vi.importActual('../agent/modules/llm.js');
 return processEditJson(JSON.stringify({response:'Done.',add_to:[],remove_to:[],add_cc:[],remove_cc:[],add_bcc:[],remove_bcc:[],subject:'',body:'Expanded draft.',text_message:'Done.',change_command:'',...fields}));
}
const add=(...emails)=>emails.map(email=>({name:'',email}));
it.each(['to','cc','bcc'])('removes mixed-case committed %s mailboxes from real parsed deltas',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 current[field]=['KEEP@example.com','REMOVE@Example.COM'];
 const parsed=await actualDeltaProducer({['remove_'+field]:['remove@example.com']});
 expect(parsed[field+'Delta']).toEqual({adds:[],removes:['remove@example.com']});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Remove address'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Remove address',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current[field]).toEqual(['KEEP@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Remove address'}]);
});
it.each(['to','cc','bcc'])('deduplicates newly added %s addresses from the real parser',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 const before=[...current[field]];
 const parsed=await actualDeltaProducer({['add_'+field]:add('added@example.com','ADDED@example.com')});
 expect(parsed[field+'Delta'].adds).toHaveLength(2);
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add address'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Add address',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current[field]).toEqual([...before,'added@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add address'}]);
});
it.each(['reply','forward'].flatMap(mode=>['html','plain'].map(format=>[mode,format])))('commits accepted recipients in %s %s mode',async(mode,format)=>{
 const {w,tm,body}=setup(format==='html'?'<p>Draft.</p>':'Draft.');const {api,current}=await wireBackground(w);
 current.type=mode;current.relatedMessageId=123;current.isPlainText=format==='plain';
 const parsed=await actualDeltaProducer({add_to:add('added@example.com')});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add address'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Add address',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(runComposeEdit).toHaveBeenCalledWith(expect.objectContaining({mode,relatedEmailId:'123'}));
 expect(current.to).toEqual(['first@example.com','added@example.com']);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add address'}]);
});

it.each(['to','cc','bcc'].flatMap(field=>['clear-all','remove-last','replace'].map(kind=>[field,kind])))('commits empty recipient rows and preserves unrelated fields: %s %s',async(field,kind)=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 current.to=['to@example.com'];current.cc=['cc@example.com'];current.bcc=['bcc@example.com'];
 const before=structuredClone(current);
 const fields={['remove_'+field]:[kind==='remove-last'?field+'@example.com':'*'],...(kind==='replace'&&{['add_'+field]:add('replacement@example.com')})};
 const result=await actualDeltaProducer(fields);
 expect(result[field+'Delta'].removes).toEqual([kind==='remove-last'?field+'@example.com':'*']);
 expect(result[field+'Delta'].adds.length).toBe(kind==='replace'?1:0);
 runComposeEdit.mockResolvedValue({...result,chatHistory:[{userRequest:'Update'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Update',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current).toEqual({...before,[field]:kind==='replace'?['replacement@example.com']:[]});
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.originalText).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Update'}]);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});
it.each(['keyboard','click'])('routes a valid recipient edit to its own second compose window through %s',async action=>{
 const {w,tm,body}=setup('<p>Second draft.</p>');const {api,current,otherCurrent}=await wireBackground(w,2);
 const beforeFirst=structuredClone(current),beforeSecond=structuredClone(otherCurrent);
 const result=await actualDeltaProducer({add_to:add('added@example.com'),body:'Expanded second draft.'});
 runComposeEdit.mockResolvedValue({...result,chatHistory:[{userRequest:'Add recipient'}]});
 tm.showInlineEditDropdown();const wrapper=w.document.getElementById('tm-inline-edit');
 wrapper._tm_iinput.value='Add recipient';
 if(action==='keyboard') wrapper._tm_iinput.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
 else wrapper.shadowRoot.querySelector('.tm-inline-actions').shadowRoot.querySelector('button[aria-label="Edit draft"]').click();
 await vi.waitFor(()=>expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded second draft.'));
 // Flush completion without a positive-outcome wait that could hide the failed state.
 await vi.waitFor(()=>expect(api.tmComposeRecipients.commit).toHaveBeenCalledTimes(1));
 await Promise.resolve();
 expect(otherCurrent).toEqual({...beforeSecond,to:['other@example.com','added@example.com']});
 expect(current).toEqual(beforeFirst);
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add recipient'}]);
 expect(tm.state.originalText).toBe('Expanded second draft.');
});

it.each(['to','cc','bcc'])('a remove and readd applies the requested recipient name in %s',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 current[field]=['Old Name <same@example.com>','keep@example.com'];
 const before=structuredClone(current);
 const parsed=await actualDeltaProducer({['remove_'+field]:['same@example.com'],['add_'+field]:[{name:'New Name',email:'same@example.com'}]});
 expect(parsed[field+'Delta']).toEqual({removes:['same@example.com'],adds:[{name:'New Name',email:'same@example.com'}]});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Update recipient'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Update recipient',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current).toEqual({...before,[field]:['keep@example.com','New Name <same@example.com>']});
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Update recipient'}]);
});


it.each(['to','cc','bcc'])('updates committed native rows while preserving unrelated recipients: %s',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current}=await wireBackground(w);
 current.to=['to@example.com'];current.cc=['cc@example.com'];current.bcc=['bcc@example.com'];
 const before=structuredClone(current);
 const row=f=>api._nativeWindow.document.querySelector(`.address-row[data-recipienttype="addr_${f}"]`);
 for(const f of ['to','cc','bcc']) {
  expect(row(f).querySelector('.address-row-input').value).toBe('');
  const pills=Array.from(row(f).querySelectorAll('mail-address-pill'));
  expect(pills.map(pill=>pill.fullAddress)).toEqual(before[f]);expect(pills.every(pill=>!pill.isEditing)).toBe(true);
 }
 const parsed=await actualDeltaProducer({['add_'+field]:add('added@example.com')});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add recipient'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Add recipient',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current).toEqual({...before,[field]:[...before[field],'added@example.com']});
 for(const f of ['to','cc','bcc'])expect(Array.from(row(f).querySelectorAll('mail-address-pill'),pill=>pill.fullAddress)).toEqual(current[f]);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add recipient'}]);
});

it.each(['to','cc','bcc'])('deduplicates an addition against committed mixed-case %s',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current,otherCurrent}=await wireBackground(w);
 api._nativeWindow.SetComposeDetails({[field]:'Existing Person <EXISTING@Example.COM>'});
 expect(current[field]).toEqual(['Existing Person <EXISTING@Example.COM>']);
 api.compose.setComposeDetails.mockClear();
 const before=structuredClone(current),otherBefore=structuredClone(otherCurrent);
 const parsed=await actualDeltaProducer({['add_'+field]:add('existing@example.com','new@example.com')});
 expect(parsed[field+'Delta'].adds.map(x=>x.email)).toEqual(['existing@example.com','new@example.com']);
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add addresses'}]});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:'Add addresses',wrapper:w.document.getElementById('tm-inline-edit')});
 expect(current).toEqual({...before,[field]:['Existing Person <EXISTING@Example.COM>','new@example.com']});
 expect(otherCurrent).toEqual(otherBefore);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add addresses'}]);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
 const row=api._nativeWindow.document.querySelector(`.address-row[data-recipienttype="addr_${field}"]`);
 expect([...row.querySelectorAll('mail-address-pill')].map(p=>p.fullAddress)).toEqual(['Existing Person <EXISTING@Example.COM>','new@example.com']);
});

it.each([false,true])('commits simultaneous recipient rows (include Bcc: %s)',async includeBcc=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current,otherCurrent}=await wireBackground(w);
 api._nativeWindow.SetComposeDetails({to:'old-to@example.com',cc:'old-copy@example.com',bcc:'old-blind@example.com'});
 expect([current.to,current.cc,current.bcc]).toEqual([['old-to@example.com'],['old-copy@example.com'],['old-blind@example.com']]);
 api.compose.setComposeDetails.mockClear();
 const before=structuredClone(current),otherBefore=structuredClone(otherCurrent);
 const parsed=await actualDeltaProducer({remove_to:['*'],add_to:[{name:'New To',email:'new-to@example.com'}],remove_cc:['*'],...(includeBcc&&{add_bcc:[{name:'New Blind',email:'new-blind@example.com'}]})});
 expect(['to','cc'].every(field=>parsed[field+'Delta']!==undefined)).toBe(true);
 expect(parsed.bccDelta!==undefined).toBe(includeBcc);
 let release;runComposeEdit.mockImplementation(()=>new Promise(resolve=>release=resolve));
 tm.showInlineEditDropdown();const pending=tm._runInlineEditInstruction({instruction:'Update all rows',wrapper:w.document.getElementById('tm-inline-edit')});
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 expect(current).toEqual(before);expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 release({...parsed,chatHistory:[{userRequest:'Update all rows'}]});await pending;
 const expected={...before,to:['New To <new-to@example.com>'],cc:[],bcc:includeBcc?['old-blind@example.com','New Blind <new-blind@example.com>']:before.bcc};
 expect(current).toEqual(expected);expect(otherCurrent).toEqual(otherBefore);
 for(const field of ['to','cc','bcc']){
  const row=api._nativeWindow.document.querySelector(`.address-row[data-recipienttype="addr_${field}"]`);
  expect([...row.querySelectorAll('mail-address-pill')].map(p=>p.fullAddress)).toEqual(expected[field]);
 }
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Update all rows'}]);
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(1);
});

it.each(['to','cc','bcc'].flatMap(deltaField=>['to','cc','bcc'].filter(field=>field!==deltaField).map(manualField=>[deltaField,manualField])))('%s proposal respects a newer committed %s edit',async(deltaField,manualField)=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current,otherCurrent}=await wireBackground(w);
 const before=structuredClone(current),otherBefore=structuredClone(otherCurrent);
 const parsed=await actualDeltaProducer({['add_'+deltaField]:add('proposed@example.com')});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add a recipient'}]});
 let release;const nativeCommit=api.tmComposeRecipients.commit.getMockImplementation();
 api.tmComposeRecipients.commit.mockImplementationOnce((...args)=>new Promise((resolve,reject)=>{release=()=>nativeCommit(...args).then(resolve,reject)}));
 tm.showInlineEditDropdown();const pending=tm._runInlineEditInstruction({instruction:'Add a recipient',wrapper:w.document.getElementById('tm-inline-edit')});
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 expect(current).toEqual(before);expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add a recipient'}]);
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 api._nativeWindow.SetComposeDetails({[manualField]:'newer-user@example.com'});
 const manual={...before,[manualField]:['newer-user@example.com']};expect(current).toEqual(manual);
 api.compose.setComposeDetails.mockClear();
 release();await pending;
 expect(current).toEqual(manual);expect(otherCurrent).toEqual(otherBefore);
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add a recipient'}]);
});

it.each(['to','cc','bcc'])('preserves a newer manual %s recipient order',async field=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current,otherCurrent}=await wireBackground(w);
 api._nativeWindow.SetComposeDetails({[field]:'alpha@example.com,beta@example.com'});
 expect(current[field]).toEqual(['alpha@example.com','beta@example.com']);
 api.compose.setComposeDetails.mockClear();const before=structuredClone(current),otherBefore=structuredClone(otherCurrent);
 const parsed=await actualDeltaProducer({['add_'+field]:add('proposed@example.com')});
 runComposeEdit.mockResolvedValue({...parsed,chatHistory:[{userRequest:'Add a recipient'}]});
 let release;const nativeCommit=api.tmComposeRecipients.commit.getMockImplementation();
 api.tmComposeRecipients.commit.mockImplementationOnce((...args)=>new Promise((resolve,reject)=>{release=()=>nativeCommit(...args).then(resolve,reject)}));
 tm.showInlineEditDropdown();const pending=tm._runInlineEditInstruction({instruction:'Add a recipient',wrapper:w.document.getElementById('tm-inline-edit')});
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 expect(current).toEqual(before);expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add a recipient'}]);
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 api._nativeWindow.SetComposeDetails({[field]:'beta@example.com,alpha@example.com'});
 const manual={...before,[field]:['beta@example.com','alpha@example.com']};expect(current).toEqual(manual);
 api.compose.setComposeDetails.mockClear();
 release();await pending;
 expect(current).toEqual(manual);expect(otherCurrent).toEqual(otherBefore);
 expect(api.compose.setComposeDetails).not.toHaveBeenCalled();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
 expect(tm.state.editChatHistory).toEqual([{userRequest:'Add a recipient'}]);
});

// What Thunderbird reads from a field's pills: the compose API's list (names and addresses),
// the addresses Send writes from the pills, and each pill's own address.
const fieldRead=(hp,pills)=>composeApiList(hp,headerFromPills(hp,pills));
const sentAddresses=(hp,pills)=>hp.parseEncodedHeaderW(headerFromPills(hp,pills)).map(mailbox=>mailbox.email);
const pillAddresses=(hp,pills)=>pills.map(pill=>hp.makeFromDisplayAddress(pill)[0].email);
const versionsAndFields=['145','161'].flatMap(version=>['to','cc','bcc'].map(field=>[version,field]));
async function acceptRecipientEdit(tm,w,field,request,delta) {
 runComposeEdit.mockResolvedValueOnce({body:'Expanded draft.',chatHistory:[{userRequest:request}],[field+'Delta']:delta});
 tm.showInlineEditDropdown();await tm._runInlineEditInstruction({instruction:request,wrapper:w.document.getElementById('tm-inline-edit')});
}

// Names Thunderbird keeps as one pill when it fills a field: a comma, quote marks, or an
// address in angle brackets. Each write-back keeps every recipient's address and
// Thunderbird's reading of its name, and adds each new mailbox as Thunderbird reads it.
const keptNames=['Doe, John','say "hi", ok','x <name@example.org>','"x" <name@example.org> "y"',"O'Brien (Sales)"];
it.each(versionsAndFields)('keeps every recipient and adds each new one across two write-backs (Thunderbird %s, %s)',async(version,field)=>{
 const {w,tm,body}=setup('<p>Draft.</p>');const {api,current,otherCurrent}=await wireBackground(w,1,version);
 const hp=tbHeaderParser(version);
 api._nativeWindow.SetComposeDetails({[field]:keptNames.map((name,i)=>hp.makeMimeAddress(name,`kept${i}@example.com`)).join(',')});
 expect(pillAddresses(hp,current[field])).toEqual(keptNames.map((_,i)=>`kept${i}@example.com`));
 expect(hp.parseEncodedHeaderW(headerFromPills(hp,current[field])).map(mailbox=>mailbox.name))
  .toEqual(['Doe, John','say "hi", ok','x <name@example.org>','x <name@example.org>',"O'Brien (Sales)"]);
 const keptRead=fieldRead(hp,current[field]);
 api.compose.setComposeDetails.mockClear();
 const before=structuredClone(current),otherBefore=structuredClone(otherCurrent);
 await acceptRecipientEdit(tm,w,field,'First',{adds:[{name:'"Boss"',email:'added0@example.com'}],removes:[]});
 expect(fieldRead(hp,current[field])).toEqual([...keptRead,'Boss <added0@example.com>']);
 await acceptRecipientEdit(tm,w,field,'Second',{adds:[{name:'"a, b@example.org"',email:'added1@example.com'}],removes:[]});
 expect(api.compose.setComposeDetails).toHaveBeenCalledTimes(2);
 expect(fieldRead(hp,current[field])).toEqual([...keptRead,'Boss <added0@example.com>','"a, b@example.org" <added1@example.com>']);
 expect(pillAddresses(hp,current[field])).toEqual(sentAddresses(hp,current[field]));
 expect({...current,[field]:before[field]}).toEqual(before);
 expect(otherCurrent).toEqual(otherBefore);
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('Expanded draft.');
});

// A name the model gives may hold text that Thunderbird reads as addresses. For these name
// shapes, after the write-back every address Send writes is the address of a pill, and the
// added address is one of them.
const addedNameShapes=['"g": other@example.org; "b"','"x" <other@example.org> "y"','"a, b@example.org"','say "hi", ok'];
it.each(versionsAndFields.flatMap(([version,field])=>addedNameShapes.map(name=>[version,field,name])))('every address Send writes is a pill after an added name (Thunderbird %s, %s): %s',async(version,field,name)=>{
 const {w,tm}=setup('<p>Draft.</p>');const {current}=await wireBackground(w,1,version);
 const hp=tbHeaderParser(version);
 await acceptRecipientEdit(tm,w,field,'Add',{adds:[{name,email:'real@example.com'}],removes:[]});
 expect(sentAddresses(hp,current[field])).toContain('real@example.com');
 expect(pillAddresses(hp,current[field])).toEqual(sentAddresses(hp,current[field]));
});

// Text the user typed that is not an address stays a pill of its own (Thunderbird marks it
// invalid). A change to its field keeps it, whether the change adds or removes, and it is
// not merged into a named recipient that follows it.
it.each(versionsAndFields)('keeps a pill with no address when its field changes (Thunderbird %s, %s)',async(version,field)=>{
 const {w,tm}=setup('<p>Draft.</p>');const {current}=await wireBackground(w,1,version);
 const hp=tbHeaderParser(version);
 current[field]=[...hp.makeFromDisplayAddress('John').map(address=>address.toString()),'a@example.com'];
 expect(fieldRead(hp,current[field])).toEqual(['John','a@example.com']);
 await acceptRecipientEdit(tm,w,field,'Add',{adds:[{name:'New',email:'b@example.com'}],removes:[]});
 expect(fieldRead(hp,current[field])).toEqual(['John','a@example.com','New <b@example.com>']);
 await acceptRecipientEdit(tm,w,field,'Remove',{adds:[],removes:['a@example.com']});
 expect(fieldRead(hp,current[field])).toEqual(['John','New <b@example.com>']);
});

// The experiment checks each added address at its own boundary: an empty or blank one is
// skipped, and one with spaces around it is trimmed before it is matched or written.
it.each(['to','cc','bcc'])('skips a blank added %s address and trims one with spaces',async field=>{
 const {w,tm}=setup('<p>Draft.</p>');const {current}=await wireBackground(w);
 const hp=tbHeaderParser('145');
 current[field]=['up@example.com'];
 await acceptRecipientEdit(tm,w,field,'Add',{adds:[{name:'X',email:'  '},{name:'',email:''},{name:'',email:' Up@Example.com '},{name:'',email:' new@example.com '}],removes:[]});
 expect(fieldRead(hp,current[field])).toEqual(['up@example.com','new@example.com']);
});

it('opens the pricing page in the default browser from the "upgrade to Pro" link of a slowed edit (#585)',async()=>{
 const {w,tm,body}=setup('<p>A synthetic draft.</p>');
 const {api}=await wireBackground(w);
 // A compose script has no tabs or windows API, as in Thunderbird: only the background can open the page.
 expect(w.browser.tabs).toBeUndefined();
 expect(w.browser.windows).toBeUndefined();
 api.windows={openDefaultBrowser:vi.fn(async()=>{})};
 api.tabs.create=vi.fn(async()=>{});
 api.tabs.sendMessage.mockImplementation(async(_id,message)=>{for(const [listener] of w.browser.runtime.onMessage.addListener.mock.calls)listener(message)});
 let finish;
 runComposeEdit.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}));
 tm.showInlineEditDropdown();
 const wrapper=w.document.getElementById('tm-inline-edit');
 const edit=tm._runInlineEditInstruction({instruction:'Expand the draft',wrapper,spinner:wrapper.shadowRoot.querySelector('.tm-inline-overlay')});
 await vi.waitFor(()=>expect(runComposeEdit).toHaveBeenCalledTimes(1));
 globalThis.window._tabmailThrottleCallback('start');
 const link=await vi.waitFor(()=>{const found=wrapper.shadowRoot.querySelector('.throttle-link');expect(found).not.toBeNull();return found});
 expect(api.windows.openDefaultBrowser).not.toHaveBeenCalled();
 const click=new w.MouseEvent('click',{bubbles:true,cancelable:true});
 link.dispatchEvent(click);
 await vi.waitFor(()=>expect(api.windows.openDefaultBrowser).toHaveBeenCalledTimes(1));
 expect(api.windows.openDefaultBrowser).toHaveBeenCalledWith('https://tabmail.ai/pricing.html');
 expect(api.tabs.create).not.toHaveBeenCalled();
 // The link itself never navigates the compose window, and the edit goes on.
 expect(click.defaultPrevented).toBe(true);
 expect(wrapper.isConnected).toBe(true);
 finish({body:'An expanded synthetic draft.',chatHistory:[]});
 await edit;
 expect(w.document.getElementById('tm-inline-edit')).toBeNull();
 expect(tm.extractUserAndQuoteTexts(body).originalUserMessage).toBe('An expanded synthetic draft.');
 // The message can name no other page.
 await w.browser.runtime.sendMessage({type:'openPricingPage',url:'https://example.com/other'});
 expect(api.windows.openDefaultBrowser.mock.calls).toEqual([['https://tabmail.ai/pricing.html'],['https://tabmail.ai/pricing.html']]);
});
