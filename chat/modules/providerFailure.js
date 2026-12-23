/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** The provider's own words: the first `message` of its JSON error body, which the backend may have cut short, else the
 * text as it came. */
function providerMessage(detail) {
  const quoted = detail.match(/"message"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
  if (!quoted) return detail.trim();
  try {
    return JSON.parse(quoted).trim();
  } catch (_) {
    return detail.trim();
  }
}

/**
 * What the chat says when the AI provider refused a request made with the user's own key: an answer with no text and an
 * `error_code`, the provider's text in `error_detail`. Null for any other answer.
 * - `shown`: for the user, with the provider's reason.
 * - `kept`: for the conversation, which is sent to the model and saved in debug logs. It leaves the provider's text out,
 *   and so must every log line: a provider can repeat part of the key in it.
 * - `mayRecover`: the provider was down, so asking again can work.
 */
export function providerFailure(resp) {
  if (!resp?.error_code || resp.assistant) return null;
  const kept = resp.error_code === "byok_key_rejected"
    ? "Your AI provider refused your API key. Check it in TabMail's settings, under API Keys."
    : "Your AI provider couldn't answer this request.";
  const reason = typeof resp.error_detail === "string" ? providerMessage(resp.error_detail) : "";
  return {
    shown: reason ? `${kept} It said: ${reason}` : kept,
    kept,
    mayRecover: resp.error_code === "byok_provider_down",
  };
}
